import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { id, keccak256, toQuantity } from 'ethers';
import { rpcSettings, withRpc, rpcStatus } from '../rpc-pool.mjs';
import { openUsage, monthOf, units10 } from '../rpc-usage.mjs';

const genesisHash = id('localnet');
const fixtures = JSON.parse(
  await readFile(new URL('../node.example.json', import.meta.url)),
);

async function listen(t, fn) {
  const s = createServer(async (req, res) => {
    let text = '';
    for await (const part of req) text += part;
    const q = JSON.parse(text);
    const { status = 200, headers = {}, ...reply } = await fn(q);
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: q.id, ...reply }));
  });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  t.after(() => {
    s.closeAllConnections();
    s.close();
  });
  return 'http://127.0.0.1:' + s.address().port;
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'popbridge-rpc-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const rpcPool = rpcSettings(structuredClone(fixtures.chains[1]));
  const chain = {
    name: 'example',
    genesisHash,
    chainId: 99,
    startBlock: 1,
    merkleTreeHook: '0x' + '11'.repeat(20),
    rpcPool,
  };
  const config = { rpcUsageDir: dir, chains: new Map([[chain.name, chain]]) };
  const seen = [[], []],
    overrides = [],
    env = {};
  for (const [i, p] of rpcPool.providers.entries()) {
    const url = await listen(t, async (q) => {
      seen[i].push(q);
      const reply = await overrides[i]?.(q);
      if (reply) return reply;
      switch (q.method) {
        case 'eth_chainId':
          return { result: '0x63' };
        case 'eth_getBlockByNumber':
          return { result: { hash: genesisHash } };
        case 'eth_blockNumber':
          return { result: toQuantity(5000) };
        case 'eth_getLogs':
          return { result: [] };
        case 'eth_call':
          return { result: i ? '0x02' : '0x01' };
        case 'eth_sendRawTransaction':
          return { result: keccak256(q.params[0]) };
        default:
          return { result: '0x0' };
      }
    });
    env[p.urlEnv] = url + '/secret-never-log-' + i;
  }
  function run(fn, strict = false) {
    return withRpc(
      config,
      [chain.name],
      async () => {
        seen.forEach((a) => (a.length = 0));
        return fn(chain.rpcRuntime);
      },
      { env, strict },
    );
  }
  return { dir, chain, config, seen, overrides, env, run };
}
async function rpc(url, method, params = []) {
  const response = await fetch(url, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 918, method, params }),
  });
  const body = await response.json();
  assert.equal(body.id, 918);
  return body;
}

test('two distinct voters, loopback isolation, no URL disclosure or silent downgrade', async (t) => {
  const { chain, env, run } = await setup(t);
  const entry = { rpcPool: chain.rpcPool };
  assert.throws(
    () => rpcSettings({ ...entry, rpcEnv: 'FALLBACK' }),
    /two independent/,
  );
  const one = structuredClone(entry);
  one.rpcPool.providers.pop();
  assert.throws(() => rpcSettings(one), /two independent/);
  for (const setting of [
    { rps: 0 },
    { maxBlocks: 0 },
    { urlEnv: 'ETH_BLOCKPI_RPC' },
    { id: 'blockpi' },
    { urlEnv: 'https://private.example' },
    { tariff: 'bad' },
  ]) {
    const copy = structuredClone(entry);
    Object.assign(copy.rpcPool.providers[0], setting);
    assert.throws(() => rpcSettings(copy));
  }
  await run(async ({ url, votes }) => {
    assert.equal(new URL(url).hostname, '127.0.0.1');
    assert.equal(
      (await fetch(new URL(url).origin, { method: 'POST' })).status,
      403,
    );
    assert.equal(
      (
        await fetch(url, {
          method: 'POST',
          headers: { origin: 'https://example.org' },
        })
      ).status,
      403,
    );
    assert.equal((await rpc(url, 'eth_sendTransaction')).error.code, -32601);
    for (const [i, v] of votes.entries()) {
      assert.equal(
        (await rpc(v, 'eth_call', [{}, '0x1'])).result,
        i ? '0x02' : '0x01',
      );
    }
  });
  assert(!chain.rpcRuntime);
  env.ETH_BLOCKPI_RPC = env.ETH_CHAINNODES_RPC + '/second';
  await assert.rejects(
    run(() => {}),
    /different hosts/,
  );
  delete env.ETH_BLOCKPI_RPC;
  await assert.rejects(
    run(() => {}),
    /Missing RPC/,
  );
});

test('reject wrong genesis even with a healthy peer', async (t) => {
  const { overrides, run } = await setup(t);
  overrides[1] = (q) =>
    q.method === 'eth_getBlockByNumber'
      ? { result: { hash: id('wrong') } }
      : undefined;
  await assert.rejects(
    run(() => assert.fail()),
    /Wrong RPC network/,
  );
});

test('history routing, independent votes, 429 failover and shared cooldown', async (t) => {
  const { run, seen, overrides, config } = await setup(t);
  await run(async ({ url, votes }) => {
    assert.equal((await rpc(url, 'eth_call', [{}, 'latest'])).result, '0x01');
    assert.equal((await rpc(url, 'eth_call', [{}, '0x10'])).result, '0x02');
    assert.equal(
      (await rpc(url, 'eth_call', [{}, toQuantity(4999)])).result,
      '0x01',
    );
    overrides[0] = () => ({
      status: 429,
      headers: { 'Retry-After': '15' },
      error: { code: 429, message: 'secret-never-log-0' },
    });
    assert.equal((await rpc(url, 'eth_call', [{}, 'latest'])).result, '0x02');
    const before = seen[1].length;
    const missing = await rpc(votes[0], 'eth_call', [{}, 'latest']);
    assert.match(missing.error.message, /unavailable/);
    assert.equal(seen[1].length, before);
    assert.equal((await rpc(url, 'eth_chainId')).result, '0x63');
    assert.equal(seen[0].length, 3);
    const report = await rpcStatus(config);
    assert.equal(report.providers[0].failed, 1);
    assert.equal(report.providers[1].historical, 1);
    assert.equal(report.providers[1].switches, 2);
    assert(!JSON.stringify(report).includes('secret-never-log'));
  });
  await assert.rejects(
    run(() => {}, true),
    /RPC check failed/,
  );
});

test('reverts are not replayed, malformed responses switch, signed bytes are preserved', async (t) => {
  const { run, overrides, seen } = await setup(t);
  await run(async ({ url }) => {
    overrides[0] = () => ({
      error: {
        code: 3,
        message: 'execution reverted secret-never-log-0',
        data: '0x1234',
      },
    });
    assert.deepEqual((await rpc(url, 'eth_call', [{}, 'latest'])).error, {
      code: 3,
      data: '0x1234',
      message: 'execution reverted',
    });
    assert(!seen[1].length);
    overrides[0] = () => ({ id: 919, result: '0x00' });
    const raw = '0x123456';
    assert.equal(
      (await rpc(url, 'eth_sendRawTransaction', [raw])).result,
      keccak256(raw),
    );
    assert.deepEqual(seen[1][0].params, [raw]);
    assert.equal(seen[0][1].params[0], raw);
  });
});

test('getLogs splits rejected ranges, retains filters, preserves order and learns per upstream', async (t) => {
  const { run, overrides, seen, config } = await setup(t);
  const filter = {
    fromBlock: '0x1',
    toBlock: '0x9',
    address: '0x' + '0a'.repeat(20),
    topics: [id('topic')],
  };
  overrides[1] = (q) => {
    if (q.method !== 'eth_getLogs') return;
    const { fromBlock, toBlock } = q.params[0];
    const count = Number(toBlock) - Number(fromBlock) + 1;
    if (count > 3)
      return {
        status: 400,
        error: { code: 35, message: 'block range over limit' },
      };
    return {
      result: Array.from({ length: count }, (_, i) => ({
        blockNumber: toQuantity(Number(fromBlock) + i),
      })),
    };
  };
  await run(async ({ url, votes }) => {
    const result = await rpc(votes[0], 'eth_getLogs', [filter]);
    assert.deepEqual(
      result.result.map((l) => Number(l.blockNumber)),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    assert.equal(seen[0].length, 0);
    assert.deepEqual(
      seen[1].map((q) => q.params[0].toBlock),
      ['0x9', '0x5', '0x3', '0x6', '0x9'],
    );
    for (const q of seen[1])
      assert.deepEqual(q.params[0].topics, filter.topics);
    await rpc(url, 'eth_getLogs', [filter]);
    assert.equal(seen[1].length, 8);
    const report = await rpcStatus(config);
    assert.equal(report.providers[1].splits, 2);
    assert.equal(report.providers[1].historical, 8);
  });
});

test('malformed partial logs never leak, singleton failures cannot truncate ranges', async (t) => {
  const { chain, overrides, run } = await setup(t);
  for (const p of chain.rpcPool.providers) p.maxBlocks = 1;
  const filter = { fromBlock: '0x1', toBlock: '0x2' };
  overrides[1] = (q) =>
    q.method === 'eth_getLogs'
      ? { result: [{ blockNumber: '0x1' }, { blockNumber: '0x7' }] }
      : undefined;
  overrides[0] = (q) =>
    q.method === 'eth_getLogs'
      ? { result: [{ blockNumber: q.params[0].fromBlock }] }
      : undefined;
  await run(async ({ url }) => {
    const clean = await rpc(url, 'eth_getLogs', [filter]);
    assert.deepEqual(
      clean.result.map((v) => v.blockNumber),
      ['0x1', '0x2'],
    );
    overrides[0] = overrides[1] = () => ({
      error: { code: -32005, message: 'range' },
    });
    const error = await rpc(url, 'eth_getLogs', [filter]);
    assert(error.error && !error.result);
  });
});

test('SQLite limits span clients, charge archive bytes, and deduplicate usage alerts across restarts', async (t) => {
  const { dir, chain, config } = await setup(t);
  const p = chain.rpcPool.providers[1];
  Object.assign(p, {
    rps: 2,
    ruPerSecond: 260,
    included: 26,
    alertPercent: [100],
    alertUsd: 0.000001,
  });
  const alerts = [],
    notices = [];
  const hook = await listen(t, (q) => {
    notices.push(q);
    return { result: true };
  });
  const open = () => openUsage(dir, hook, (x) => alerts.push(JSON.parse(x)));
  const meter = await open(),
    second = await open();
  const signal = new AbortController().signal;
  const send = async (m, method, bytes = 0) =>
    (await m.begin(chain.name, p, method, false, false, signal))(
      bytes,
      false,
      false,
    );
  assert.equal(units10(p, 'eth_getLogs', 200001), 1300);
  const then = Date.now();
  await send(meter, 'eth_sendRawTransaction');
  await send(second, 'eth_call');
  assert(Date.now() - then >= 995, 'RU window must delay the second request');
  const mark = Date.now();
  await send(second, 'eth_call');
  await send(meter, 'eth_call');
  assert(Date.now() - mark >= 950, 'RPS window must delay the third request');
  await Promise.all([meter.close(), second.close()]);
  const next = await open();
  await send(next, 'eth_call');
  await next.close();
  const report = await rpcStatus(config);
  const bill = report.providers[1];
  assert.equal(bill.requests, 5);
  assert.equal(bill.units, 364);
  assert.equal(bill.estimatedUsd, 0.000068);
  assert.equal(notices.length, 2);
  assert.equal(alerts.length, 2);
  assert.deepEqual(
    notices.sort((a, b) => a.kind.localeCompare(b.kind)),
    alerts,
  );
  assert.equal(report.month, monthOf());
  assert.equal((await rpcStatus(config, '2001-01')).providers[1].requests, 0);
  await assert.rejects(rpcStatus(config, 'invalid'), /UTC month/);
});

test('diagnostics work with only two RPC URLs before operator keys and routes exist', async (t) => {
  const { dir, env, chain, overrides } = await setup(t);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { writeFile } = await import('node:fs/promises');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
  const run = promisify(execFile);
  const file = join(dir, 'node.json');
  const cfg = structuredClone(fixtures);
  const eth = cfg.chains[1];
  Object.assign(eth, { startBlock: 1, chainId: chain.chainId, genesisHash });
  await writeFile(file, JSON.stringify(cfg));
  let disagree = false;
  for (const i of [0, 1])
    overrides[i] = (q) => {
      if (q.method === 'eth_getBlockByNumber')
        return { result: { number: q.params[0], hash: genesisHash } };
      if (q.method === 'eth_call')
        return { result: id(disagree && i ? 'bad' : 'good') };
    };
  const args = [cli, 'rpc-check', '--config', file, '--chain', 'ethereum'];
  const { stdout } = await run(process.execPath, args, { env });
  assert(stdout.includes('Verified independent RPCs'));
  const report = await run(
    process.execPath,
    [cli, 'rpc-status', '--config', file],
    { env: {} },
  );
  assert(JSON.parse(report.stdout).providers.every((p) => p.requests >= 7));
  disagree = true;
  await assert.rejects(
    run(process.execPath, args, { env }),
    /Merkle count mismatch/,
  );
});

test('one endpoint can start offline without contributing a second signature vote', async (t) => {
  const { run, overrides, seen } = await setup(t);
  overrides[0] = () => ({ status: 503 });
  await run(async ({ url, votes }) => {
    assert.equal((await rpc(url, 'eth_call', [{}, 'latest'])).result, '0x02');
    assert((await rpc(votes[0], 'eth_blockNumber')).error);
    assert.equal(seen[1].length, 1);
  });
});
