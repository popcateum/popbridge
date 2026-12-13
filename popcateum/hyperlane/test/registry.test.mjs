import assert from 'node:assert/strict';
import {
  mkdtemp,
  mkdir,
  symlink,
  readFile,
  readdir,
  rm,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { getAddress } from 'ethers';
import { parse } from 'yaml';
import {
  checkCollision,
  matchChain,
  routeMetadata,
  saveNew,
  validateFiles,
  yaml,
} from '../registry.mjs';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const draft = await read('../registry/metadata.yaml');
const pop = parse(draft);
const {
  chains: [local, ethereum],
} = JSON.parse(await read('../node.example.json'));
const eth = { name: 'ethereum', chainId: 1, domainId: 1, protocol: 'ethereum' };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'popbridge-stage-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Popcateum chain draft has no operator inputs, preassigned domain or Ethereum conflicts', async () => {
  assert.equal(draft.replace(/^#.*\n/, ''), yaml(pop));
  assert.equal(pop.chainId, 1213);
  assert.equal(pop.domainId, 1213);
  assert.deepEqual(pop.rpcUrls, [{ http: 'https://dataseed.popcateum.org' }]);
  assert.deepEqual(Object.keys(pop).sort(), [
    'blocks',
    'chainId',
    'displayName',
    'domainId',
    'name',
    'nativeToken',
    'protocol',
    'rpcUrls',
    'technicalStack',
  ]);
  matchChain(local, pop);
  matchChain(ethereum, eth, ethereum);
  checkCollision(pop, { ethereum: eth, popcateum: pop });
  assert.throws(
    () =>
      checkCollision(pop, { ethereum: eth, other: { ...eth, domainId: 1213 } }),
    /assigned/,
  );
  assert.throws(
    () =>
      checkCollision(pop, {
        ethereum: eth,
        other: { ...eth, chainId: '1213' },
      }),
    /assigned/,
  );
  assert.throws(
    () =>
      checkCollision(pop, { ethereum: eth, popcateum: { ...pop, chainId: 4 } }),
    /mismatch/,
  );
  assert.throws(
    () =>
      matchChain(
        { ...ethereum, mailbox: ethereum.validatorAnnounce },
        eth,
        ethereum,
      ),
    /mailbox differs/,
  );
  assert.throws(
    () => matchChain({ ...ethereum, domainId: 5 }, eth),
    /mismatch/,
  );
});

test('native asset names and decimals must match the published registry and the manifest', async () => {
  const routes = JSON.parse(await read('../registry/routes.example.json'));
  const tokens = {
    popcateum: pop.nativeToken,
    ethereum: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  };
  routeMetadata(routes, tokens);
  assert.throws(
    () => routeMetadata([{ ...routes[0], decimals: 6 }], tokens),
    /Native token/,
  );
  assert.throws(
    () => routeMetadata([{ ...routes[1], origin: 'fake' }], tokens),
    /Unregistered/,
  );
  const data = {
    tokens: [
      {
        standard: 'EvmHypSynthetic',
        addressOrDenom: ethereum.mailbox,
        decimals: 18,
      },
    ],
  };
  const serialized = yaml(data);
  assert.deepEqual(parse(serialized), data);
  assert(serialized.indexOf('addressOrDenom') < serialized.indexOf('standard'));
});

test('read-only preview, idempotent write and exact promotion of the chain-only draft', async (t) => {
  const dir = await fixture(t);
  const path = 'chains/popcateum/metadata.yaml';
  const base = new Map([[path, draft]]);
  assert.deepEqual(await saveNew(dir, base, false), [path]);
  assert.deepEqual(await readdir(dir), []);
  assert.deepEqual(await saveNew(dir, base, true), [path]);
  assert.deepEqual(await saveNew(dir, base, true), []);
  const updated = new Map([
    [path, yaml({ ...pop, index: { from: 30 } })],
    ['chains/popcateum/addresses.yaml', yaml({ mailbox: ethereum.mailbox })],
  ]);
  assert.equal((await saveNew(dir, updated, false)).length, 2);
  assert.equal(await readFile(join(dir, path), 'utf8'), draft);
  await saveNew(dir, updated, true);
  assert.equal(await readFile(join(dir, path), 'utf8'), updated.get(path));
  await assert.rejects(saveNew(dir, base, true), /Refusing/);
});

test('staging rejects filesystem traversal, symlinks and conflicts before writing', async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, 'chains'));
  await symlink(dir, join(dir, 'sub'));
  await writeFile(join(dir, 'chains/existing'), 'operator change');
  for (const path of [
    '../unsafe.yaml',
    '/absolute.yaml',
    'sub/escaped.yaml',
    'chains/existing',
  ]) {
    await assert.rejects(
      saveNew(
        dir,
        new Map([
          ['hello', 'file'],
          [path, 'x'],
        ]),
        true,
      ),
      /Unsafe|Invalid|Refusing/,
    );
  }
  assert.deepEqual((await readdir(dir)).sort(), ['chains', 'sub']);
  assert.equal(
    await readFile(join(dir, 'chains/existing'), 'utf8'),
    'operator change',
  );
});

test('target checkout schemas are checked for metadata and Warp core', async (t) => {
  const dir = await fixture(t);
  for (const [folder, key] of [
    ['chains', 'domainId'],
    ['deployments/warp_routes', 'tokens'],
  ]) {
    await mkdir(join(dir, folder), { recursive: true });
    await writeFile(
      join(dir, folder, 'schema.json'),
      JSON.stringify({ type: 'object', required: [key] }),
    );
  }
  const files = new Map([
    ['chains/popcateum/metadata.yaml', draft],
    [
      'deployments/warp_routes/POP/ethereum-popcateum-config.yaml',
      yaml({ tokens: [] }),
    ],
  ]);
  await validateFiles(dir, files);
  for (const path of files.keys()) {
    const invalid = new Map(files);
    invalid.set(path, '{}');
    await assert.rejects(validateFiles(dir, invalid), /required property/);
  }
});

test('offline plan binds each receiving ISM to the origin validators and only exports public data', async (t) => {
  const { planFiles, writePlan } = await import('../plan.mjs');
  const example = JSON.parse(await read('../node.example.json'));
  const source = structuredClone(example);
  const addr = (i) => getAddress('0x' + i.toString(16).padStart(40, '0'));
  for (const [i, chain] of source.chains.entries()) {
    chain.owner = addr(10 + i);
    chain.validators = [1, 2, 3].map((n) => addr(20 * i + n));
    chain.privateOperatorNote = 'do-not-share';
  }
  const files = planFiles(source, example);
  assert.equal(files.size, 3);
  const [pop, eth] = source.chains;
  const core = parse(files.get('popcateum-core.yaml'));
  assert.equal(core.owner, pop.owner);
  assert.deepEqual(core.defaultIsm.domains.ethereum.validators, eth.validators);
  assert.equal(core.requiredHook.protocolFee, '0');
  for (const symbol of ['POP', 'ETH']) {
    const route = parse(
      files.get(
        'deployments/warp_routes/' + symbol + '/ethereum-popcateum-deploy.yaml',
      ),
    );
    assert.equal(route.ethereum.mailbox, eth.mailbox);
    assert.equal(route.popcateum.mailbox, undefined);
    assert.equal(
      route.popcateum.type,
      symbol === 'POP' ? 'native' : 'synthetic',
    );
    assert.deepEqual(
      route.ethereum.interchainSecurityModule.validators,
      pop.validators,
    );
    assert.deepEqual(
      route.popcateum.interchainSecurityModule.validators,
      eth.validators,
    );
  }
  assert(
    ![...files.values()].join('').match(/do-not-share|_RPC|REPLACE_|_KEY/),
  );
  const dir = await fixture(t);
  const input = join(dir, 'operators.json');
  await writeFile(input, JSON.stringify(source));
  await writePlan(input, join(dir, 'draft'));
  await assert.rejects(writePlan(input, join(dir, 'draft')), /EEXIST/);
  assert.throws(() => planFiles(example, example), /address/);
  pop.threshold = 4;
  assert.throws(() => planFiles(source, example), /threshold/);
  pop.threshold = 2;
  pop.validators[2] = pop.validators[1];
  assert.throws(() => planFiles(source, example), /Duplicate validator/);
});
