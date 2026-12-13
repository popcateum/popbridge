import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet, id, ZeroAddress } from 'ethers';
import { plans, loadConfig, checkpointDir, pad } from '../config.mjs';
import { feedsFor, getCheckpoint } from '../checkpoints.mjs';
import { checkpointData } from '../../lib/proofs.mjs';

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'popbridge-config-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const path = join(dir, 'operator.json');
  const addr = () => Wallet.createRandom().address;
  const wallet = Wallet.createRandom();
  const gas = Wallet.createRandom();
  const raw = {
    version: 1,
    state: 'state',
    chains: ['popcateum', 'ethereum'].map((name, i) => ({
      name,
      chainId: i + 1,
      domainId: i + 1,
      genesisHash: id(name),
      rpcEnv: i ? 'ETH_RPC' : 'POP_RPC',
      mailbox: addr(),
      merkleTreeHook: addr(),
      validatorAnnounce: addr(),
      interchainGasPaymaster: addr(),
      validators: [wallet.address, addr(), addr()],
      threshold: 2,
      validator: { keyEnv: 'VALIDATE', metricsPort: 9200 + i },
      blockTime: 12,
      reorgPeriod: 10,
      startBlock: 23,
    })),
    relayer: {
      keyEnvs: { popcateum: 'GAS', ethereum: 'GAS' },
      metricsPort: 9300,
      mode: 'sponsored',
      sponsoredMessages: 'all-on-listed-routes',
      gasLimit: 350000,
    },
    routes: [
      {
        origin: 'popcateum',
        sender: addr(),
        destination: 'ethereum',
        recipient: addr(),
      },
    ],
  };
  async function load(data = raw) {
    await writeFile(path, JSON.stringify(data));
    return loadConfig(path);
  }
  const config = await load();
  const env = {
    VALIDATE: wallet.privateKey,
    GAS: gas.privateKey,
    POP_RPC: 'http://localhost:1',
    ETH_RPC: 'http://localhost:2',
  };
  return { config, raw, load, wallet, env };
}

test('one upstream process per origin, one relayer, no RPC/key material on disk', async (t) => {
  const { config, env } = await setup(t);
  const all = plans(config, 'node', undefined, env);
  assert.deepEqual(
    all.map((a) => a.kind),
    ['validator', 'validator', 'relayer'],
  );
  const [pop, eth, relay] = all;
  assert.equal(pop.settings.originChainName, 'popcateum');
  assert.equal(eth.settings.originChainName, 'ethereum');
  assert.notEqual(pop.settings.db, eth.settings.db);
  assert.notEqual(
    pop.settings.checkpointSyncer.path,
    eth.settings.checkpointSyncer.path,
  );
  assert.deepEqual(
    Object.values(pop.secrets).sort(),
    [env.VALIDATE, env.POP_RPC].sort(),
  );
  assert(!Object.values(relay.secrets).includes(env.VALIDATE));
  const settings = JSON.stringify(all.map((a) => a.settings));
  for (const value of Object.values(env)) assert(!settings.includes(value));
  assert.equal(relay.settings.relayChains, 'popcateum,ethereum');
  const [route] = config.routes;
  assert.deepEqual(relay.settings.whitelist, [
    {
      originDomain: 1,
      destinationDomain: 2,
      senderAddress: pad(route.sender),
      recipientAddress: pad(route.recipient),
    },
  ]);
  assert.equal(relay.settings.gasPaymentEnforcement[0].type, 'none');
  assert.equal(relay.settings.transactionGasLimit, '350000');
  assert.equal(relay.settings.relayApiEnabled, false);
  assert.deepEqual(
    plans(config, 'validator', 'popcateum', {
      POP_RPC: env.POP_RPC,
      VALIDATE: env.VALIDATE,
    }),
    [pop],
  );
});

test('reject implicit sponsorship, missing keys, role confusion and unsafe deployments', async (t) => {
  const { config, raw, load, env } = await setup(t);
  const plan = () => plans(config, 'node', undefined, env);
  delete config.relayer.sponsoredMessages;
  assert.throws(plan, /sponsoredMessages/);
  config.relayer.sponsoredMessages = [];
  assert.throws(plan, /sponsoredMessages/);
  config.relayer.sponsoredMessages = [id('approved')];
  assert.deepEqual(plan().at(-1).settings.whitelist[0].messageId, [
    id('approved'),
  ]);
  delete config.relayer.sponsoredMessages;
  config.relayer.mode = 'igp';
  assert.deepEqual(plan().at(-1).settings.gasPaymentEnforcement, [
    { type: 'onChainFeeQuoting', gasFraction: '1/1' },
  ]);
  delete config.relayer.mode;
  assert.throws(plan, /explicit gas mode/);
  config.relayer.mode = 'sponsored';
  config.relayer.sponsoredMessages = 'all-on-listed-routes';
  assert.throws(
    () => plans(config, 'relayer', undefined, { ...env, GAS: env.VALIDATE }),
    /Separate/,
  );
  assert.throws(
    () => plans(config, 'validator', undefined, { ...env, VALIDATE: env.GAS }),
    /not registered/,
  );
  assert.throws(() => plans(config, 'node', undefined, {}), /Missing/);
  assert.throws(() => plans(config, 'relayer', 'ethereum', env), /--chain/);
  config.relayer.metricsPort = 9200;
  assert.throws(plan, /Duplicate metrics/);
  await assert.rejects(load({ ...raw, routes: [] }), /No routes/);
  for (const change of [
    { domainId: 2 },
    { threshold: 4 },
    { reorgPeriod: 0 },
    { mailbox: ZeroAddress },
    { name: 'one_two' },
  ]) {
    await assert.rejects(
      load({
        ...raw,
        chains: [{ ...raw.chains[0], ...change }, raw.chains[1]],
      }),
    );
  }
  raw.chains[1].genesisHash = id('other deployment');
  assert.notEqual((await load()).networkId, config.networkId);
});

test('Rust checkpoint replication verifies the domain, digest, signer and order before publishing', async (t) => {
  const { config, env, wallet } = await setup(t);
  const pop = config.chains.get('popcateum'),
    eth = config.chains.get('ethereum');
  const path = checkpointDir(pop, wallet.address);
  const feeds = feedsFor(config, plans(config, 'relayer', undefined, env));
  const feed = feeds.get(path);
  const data = {
    origin: pop.domainId,
    hook: pad(pop.merkleTreeHook),
    root: id('root'),
    messageId: id('id'),
    index: 0,
  };
  const item = {
    root: data.root,
    messageId: data.messageId,
    signature: await wallet.signMessage(checkpointData(data)),
  };
  assert.throws(() => feed.append(0, { ...item, root: id('bogus') }), /signer/);
  assert.throws(
    () => feed.append(0, { ...item, messageId: id('other') }),
    /signer/,
  );
  assert.throws(() => feed.append(1, item), /gap/);
  assert.throws(
    () => feeds.get(checkpointDir(eth, wallet.address)).append(0, item),
    /signer/,
  );
  assert.throws(
    () => feeds.get(checkpointDir(pop, pop.validators[1])).append(0, item),
    /signer/,
  );
  assert.equal(feed.get(0), undefined);
  feed.append(0, item);
  feed.append(0, item);
  assert.equal(feed.next(), 1);
  assert.deepEqual(getCheckpoint(config.state, pop, wallet.address, 0), item);
  const restored = feedsFor(config, []).get(path);
  assert.equal(restored.next(), 1);
  assert.deepEqual(restored.get(0), item);
  const filename = join(config.state, path, '0_with_id.json');
  const malformed = JSON.parse(await readFile(filename, 'utf8'));
  malformed.serialized_signature = '0x00';
  await writeFile(filename, JSON.stringify(malformed));
  assert.throws(() => restored.get(0), /Inconsistent/);
  await writeFile(join(config.state, path, 'reorg_flag.json'), '{}');
  assert.throws(() => restored.get(0), /reorg/);
});

test('a peer cannot overwrite a Rust validator output directory', async (t) => {
  const { config, env, wallet } = await setup(t);
  const feeds = feedsFor(config, plans(config, 'validator', 'popcateum', env));
  const path = checkpointDir(config.chains.get('popcateum'), wallet.address);
  assert.throws(() => feeds.get(path).append(0, {}), /overwrite local/);
});

test('explicitly absent IGP permits sponsorship and never enables gas indexing', async (t) => {
  const { raw, load, env } = await setup(t);
  raw.chains[0].interchainGasPaymaster = null;
  const config = await load();
  const relay = plans(config, 'relayer', undefined, env)[0];
  assert.equal(
    relay.settings.chains.popcateum.interchainGasPaymaster,
    ZeroAddress,
  );
  assert.equal(relay.settings.igpIndexingEnabled, false);
  raw.relayer.mode = 'igp';
  await assert.rejects(load(), /IGP billing/);
  delete raw.chains[0].interchainGasPaymaster;
  await assert.rejects(load(), /Expected nonzero/);
});
