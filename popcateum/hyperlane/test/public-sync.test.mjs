import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  Wallet,
  Signature,
  id,
  getBytes,
  solidityPackedKeccak256,
} from 'ethers';
import { checkpointData } from '../../lib/proofs.mjs';
import { checkpointDir, pad } from '../config.mjs';
import { verify } from '../checkpoints.mjs';
import { openPublisher } from '../public-checkpoints.mjs';
import { s3Store } from '../public-s3.mjs';
import { memoryStore } from './public-demo.mjs';

const location = 's3://example-bucket/ap-northeast-2/pop/operator-1';
const latest = 'checkpoint_latest_index.json';
const flag = 'reorg_flag.json';
const announcement = 'announcement.json';

async function setup(t) {
  const state = await mkdtemp(join(tmpdir(), 'popbridge-public-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const wallet = Wallet.createRandom();
  const chain = {
    name: 'poptest',
    domainId: 1213,
    mailbox: Wallet.createRandom().address,
    merkleTreeHook: Wallet.createRandom().address,
    validators: [wallet.address],
    validator: { publicAddress: wallet.address, publicLocation: location },
  };
  const path = checkpointDir(chain, wallet.address);
  const dir = join(state, path);
  await mkdir(dir, { recursive: true });
  const local = (file, value) =>
    writeFile(join(dir, file), JSON.stringify(value));

  async function record(uri) {
    const domain = solidityPackedKeccak256(
      ['uint32', 'bytes32', 'string'],
      [chain.domainId, pad(chain.mailbox), 'HYPERLANE_ANNOUNCEMENT'],
    );
    const sig = await wallet.signMessage(
      getBytes(solidityPackedKeccak256(['bytes32', 'string'], [domain, uri])),
    );
    const { r, s, v } = Signature.from(sig);
    return {
      value: {
        validator: wallet.address.toLowerCase(),
        mailbox_address: pad(chain.mailbox),
        mailbox_domain: chain.domainId,
        storage_location: uri,
      },
      signature: { r, s, v },
      serialized_signature: sig,
    };
  }

  const store = memoryStore();
  await local(announcement, await record('file://' + path));
  await store.put(announcement, await record(location));
  const cfg = { state, chains: new Map([[chain.name, chain]]) };
  const open = (options) =>
    openPublisher(cfg, { chain: chain.name, ...options }, store);

  async function sign(index) {
    const root = id('root' + index);
    const messageId = id('message' + index);
    const signature = await wallet.signMessage(
      checkpointData({
        origin: chain.domainId,
        hook: pad(chain.merkleTreeHook),
        root,
        index,
        messageId,
      }),
    );
    const entry = verify(chain, wallet.address, index, {
      root,
      messageId,
      signature,
    });
    await local(index + '_with_id.json', {
      ...entry,
      secret: 'not-for-export',
    });
    await local('index.json', index);
    return entry;
  }
  return { chain, local, store, open, sign };
}

test('mirror only verified fields, publish contiguous index last and resume without signer key', async (t) => {
  const { store, open, sign, local } = await setup(t);
  const sync = await open();
  assert.equal((await sync()).latestIndex, null);
  const cp = await sign(0);
  await local('reorg_rpc_responses.json', { secret: 'do-not-export' });
  await sign(1);
  assert.equal((await sync()).latestIndex, 1);
  assert.deepEqual(
    [...store.objects.keys()],
    [
      announcement,
      'checkpoint_0_with_id.json',
      'checkpoint_1_with_id.json',
      latest,
    ],
  );
  assert.deepEqual((await store.get('checkpoint_0_with_id.json')).value, cp);
  const before = await store.get(latest);
  const resume = await open();
  await resume();
  assert.equal(await store.get(latest), before);
  await sign(2);
  await resume();
  assert.equal((await store.get(latest)).value, 2);
  await local('index.json', 1);
  await assert.rejects(resume, /regressed/);
});

test('reject spoofed storage, missing opt-in, other signer and inconsistent remote checkpoint', async (t) => {
  const { chain, open, store, sign } = await setup(t);
  await assert.rejects(open({ announce: true }), /--once/);
  const record = store.objects.get(announcement);
  store.objects.delete(announcement);
  await assert.rejects(open(), /initialize/);
  store.objects.set(announcement, record);
  chain.validator.publicLocation += '-other';
  await assert.rejects(open(), /Wrong validator/);
  chain.validator.publicLocation = location;
  await sign(0);
  await store.put('checkpoint_0_with_id.json', {});
  const sync = await open();
  await assert.rejects(sync, /Conflicting/);
  assert(!store.objects.has(latest));
  await store.put(latest, 0);
  await assert.rejects(open(), /mismatch/);
  chain.validator.publicAddress = Wallet.createRandom().address;
  await assert.rejects(open(), /Unregistered/);
});

test('reject gaps, invalid signatures and local or public reorg flags', async (t) => {
  const { store, open, sign, local } = await setup(t);
  const sync = await open();
  await sign(1);
  await assert.rejects(sync, /Missing signed/);
  const cp = await sign(0);
  cp.value.message_id = id('tampered');
  await local('0_with_id.json', cp);
  await assert.rejects(sync, /signer/);
  assert(!store.objects.has(latest));
  await local(flag, { privateRpc: 'sensitive' });
  await assert.rejects(sync, /reorg flag/);
  assert.deepEqual((await store.get(flag)).value, { reorg: true });
  await assert.rejects(open(), /Public reorg flag/);
});

test('S3 locations use region outside the key and require anonymous access', async (t) => {
  for (const uri of [
    undefined,
    'file://test',
    's3://user@bucket/us-west-2',
    location + '/../x',
    location + '?secret=yes',
    location + '/',
  ])
    assert.throws(() => s3Store(uri));
  const store = s3Store(location);
  const get = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(
      url,
      'https://s3.ap-northeast-2.amazonaws.com/example-bucket/pop/operator-1/' +
        latest,
    );
    assert.equal(opts.redirect, 'error');
    return new Response('1', {
      headers: { 'content-length': '1', etag: '"abc"' },
    });
  });
  assert.deepEqual(await store.get(latest), { value: 1, etag: '"abc"' });
  get.mock.mockImplementation(async () => new Response(null, { status: 403 }));
  await assert.rejects(store.get(flag), /403/);
  get.mock.mockImplementation(async () => new Response(null, { status: 404 }));
  assert.equal(await store.get(flag), undefined);
});

test('AWS CLI receives the object key, CAS header and profile only, never validator secrets', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'popbridge-fake-aws-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, 'aws'),
    `#!/usr/bin/env node
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const arg = flag => args[args.indexOf(flag) + 1];
    assert.equal(process.env.POPBRIDGE_TEST_PRIVATE_KEY, undefined);
    assert.equal(process.env.POPBRIDGE_TEST_RPC, undefined);
    assert.equal(process.env.AWS_PROFILE, 'public-checkpoints');
    assert.deepEqual(args.slice(0,2),['s3api','put-object']);
    assert.equal(arg('--region'),'ap-northeast-2');
    assert.equal(arg('--bucket'),'example-bucket');
    assert.equal(arg('--key'),'pop/operator-1/checkpoint_latest_index.json');
    const i = JSON.parse(fs.readFileSync(arg('--body'),'utf8'));
    if(i === 0) assert.equal(arg('--if-none-match'),'*');
    else assert.equal(arg('--if-match'),'"first"');
    console.log(JSON.stringify({ETag: i === 0 ? '"first"' : '"second"'}));
  `,
    { mode: 0o700 },
  );
  const env = {
    PATH: dir + ':' + process.env.PATH,
    AWS_PROFILE: 'public-checkpoints',
    POPBRIDGE_TEST_PRIVATE_KEY: 'do-not-share',
    POPBRIDGE_TEST_RPC: 'private',
  };
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
  }
  const store = s3Store(location);
  const first = await store.put(latest, 0);
  assert.equal(first, '"first"');
  assert.equal(await store.put(latest, 1, first), '"second"');
});
