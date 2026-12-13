import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { error as warn } from 'node:console';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { id, isHexString, keccak256, toQuantity } from 'ethers';
import { monthOf, openUsage } from './rpc-usage.mjs';

const varName = (x) => typeof x === 'string' && /^[A-Z][A-Z0-9_]*$/.test(x);
function integer(x, min, max, label) {
  assert(
    Number.isSafeInteger(x) && x >= min && x <= max,
    'Invalid RPC ' + label,
  );
}
export function rpcSettings(entry) {
  if (entry.rpcPool === undefined) {
    assert(varName(entry.rpcEnv), 'Expected rpcEnv or rpcPool');
    return;
  }
  assert(
    entry.rpcPool && typeof entry.rpcPool === 'object',
    'Invalid RPC pool',
  );
  const {
    providers,
    archiveAfterBlocks = 128,
    timeoutMs = 6000,
    historyProvider,
  } = entry.rpcPool;
  assert(
    entry.rpcEnv === undefined &&
      Array.isArray(providers) &&
      providers.length === 2,
    'Use two independent providers in rpcPool instead of rpcEnv',
  );
  integer(archiveAfterBlocks, 1, 10000000, 'archiveAfterBlocks');
  integer(timeoutMs, 100, 60000, 'timeoutMs');
  const ids = new Set(),
    names = new Set();
  for (const p of providers) {
    assert(
      typeof p.id === 'string' &&
        /^[a-z][a-z0-9_-]{0,39}$/.test(p.id) &&
        !ids.has(p.id),
      'Invalid or duplicate RPC provider ID',
    );
    assert(
      varName(p.urlEnv) && !names.has(p.urlEnv),
      'Invalid or duplicate RPC URL environment name',
    );
    ids.add(p.id);
    names.add(p.urlEnv);
    assert(
      ['chainnodes', 'blockpi', 'requests'].includes(p.tariff),
      'Unknown RPC tariff',
    );
    integer(p.rps, 1, 10000, 'rps');
    integer(p.maxBlocks, 1, 100000, 'maxBlocks');
    if (p.tariff === 'blockpi') {
      assert(typeof p.archiveMode === 'boolean', 'Declare BlockPI archiveMode');
      integer(
        p.ruPerSecond,
        p.archiveMode ? 260 : 200,
        10000000,
        'ruPerSecond',
      );
    } else
      assert(
        p.ruPerSecond === undefined && p.archiveMode === undefined,
        'RU settings require BlockPI',
      );
    if (p.included !== undefined)
      integer(p.included, 0, Number.MAX_SAFE_INTEGER, 'included');
    if (p.usdPerMillion !== undefined)
      assert(
        Number.isFinite(p.usdPerMillion) && p.usdPerMillion >= 0,
        'Invalid RPC unit price',
      );
    if (p.alertUsd !== undefined)
      assert(
        Number.isFinite(p.alertUsd) && p.alertUsd > 0,
        'Invalid RPC alertUsd',
      );
    if (p.alertPercent !== undefined) {
      assert(Array.isArray(p.alertPercent), 'Invalid RPC alertPercent');
      for (const pct of p.alertPercent) integer(pct, 1, 100, 'alertPercent');
    }
  }
  assert(ids.has(historyProvider), 'Unknown RPC historyProvider');
  return { providers, archiveAfterBlocks, timeoutMs, historyProvider };
}

function address(name, env) {
  assert(
    varName(name) && env[name],
    'Missing RPC or webhook environment variable ' +
      (varName(name) ? name : ''),
  );
  let u;
  try {
    u = new URL(env[name]);
  } catch {
    throw new Error('Invalid URL for ' + name);
  }
  assert(
    !u.hash &&
      !u.username &&
      !u.password &&
      (u.protocol === 'https:' ||
        (u.protocol === 'http:' &&
          ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname))),
    'Use HTTPS or loopback HTTP for ' + name,
  );
  return u;
}

const numeric = (v) =>
  typeof v === 'string' &&
  /^0x[0-9a-f]+$/i.test(v) &&
  Number.isSafeInteger(Number(v))
    ? Number(v)
    : undefined;
function queryHeight({ method, params }) {
  switch (method) {
    case 'eth_getLogs':
      return numeric(params[0]?.fromBlock);
    case 'eth_getBlockByNumber':
    case 'eth_getBlockReceipts':
    case 'eth_getBlockTransactionCountByNumber':
    case 'eth_getTransactionByBlockNumberAndIndex':
      return numeric(params[0]);
    case 'eth_call':
    case 'eth_getBalance':
    case 'eth_getCode':
    case 'eth_getTransactionCount':
    case 'eth_feeHistory':
      return numeric(params[1]);
    case 'eth_getProof':
    case 'eth_getStorageAt':
      return numeric(params[2]);
  }
}

class RpcFailure extends Error {
  constructor(kind, code = -32000, data) {
    super(kind);
    this.code = code;
    this.data = data;
  }
}
const unavailable = () => new RpcFailure('RPC unavailable');
const limited = () => new RpcFailure('RPC range limit', -32005);
function retryDelay(res, error) {
  const h = res.headers.get('retry-after');
  const seconds = Number(
    error?.data?.backoff_seconds ?? error?.backoff_seconds,
  );
  const header =
    h && !Number.isFinite(Number(h))
      ? Date.parse(h) - Date.now()
      : Number(h) * 1000;
  return Math.min(86400000, Math.max(1000, header || 0, (seconds || 0) * 1000));
}

function validateReply(q, r) {
  if (!r || r.jsonrpc !== '2.0' || r.id !== q.id || !Object.hasOwn(r, 'result'))
    throw unavailable();
  const v = r.result;
  if (
    q.method === 'eth_getBlockByNumber' &&
    !['pending', 'latest'].includes(q.params[0]) &&
    !v
  )
    throw unavailable();
  if (
    ['eth_blockNumber', 'eth_chainId'].includes(q.method) &&
    numeric(v) === undefined
  )
    throw unavailable();
  if (
    q.method === 'eth_call' &&
    (typeof v !== 'string' || !/^0x([a-f\d]{2})*$/i.test(v))
  )
    throw unavailable();
  if (q.method === 'eth_getLogs' && !Array.isArray(v)) throw unavailable();
  if (
    q.method === 'eth_sendRawTransaction' &&
    keccak256(q.params[0]) !== v?.toLowerCase()
  )
    throw unavailable();
  return v;
}

async function exchange(endpoint, q, timeout, signal, account) {
  const res = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(q),
  });
  if (res.status === 413 && q.method === 'eth_getLogs') {
    await res.body?.cancel();
    throw limited();
  }
  const chunks = [];
  for await (const chunk of res.body ?? []) {
    account.bytes += chunk.length;
    if (account.bytes > 32 * 1024 * 1024)
      throw q.method === 'eth_getLogs' ? limited() : unavailable();
    chunks.push(chunk);
  }
  let reply;
  try {
    reply = JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    if (res.ok) throw unavailable();
  }
  const e = reply?.error;
  const msg = String(e?.message ?? '');
  if (
    res.status === 429 ||
    e?.code === 429 ||
    /rate limit|too many requests|quota exceeded|throttl/i.test(msg)
  ) {
    account.cooldown = retryDelay(res, e);
    throw unavailable();
  }
  if (
    q.method === 'eth_getLogs' &&
    (e?.code === 35 ||
      e?.code === -32005 ||
      /range|too many (logs|results)|response size|query returned more|block limit|exceed.*(blocks|results)|reduce.*block/i.test(
        msg,
      ))
  )
    throw limited();
  if (
    (!res.ok && !e) ||
    res.status >= 500 ||
    res.status === 401 ||
    res.status === 403 ||
    e?.code === -32603 ||
    e?.code === -32005 ||
    /timeout|temporar|missing trie|historical state|archive|header not found|unavailable/i.test(
      msg,
    )
  )
    throw unavailable();
  // Preserve ABI revert data, never relay error strings which can echo a URL.
  if (e) {
    const revert = e.code === 3 || /revert/i.test(msg);
    const data =
      revert && typeof e.data === 'string' && /^0x[0-9a-f]*$/i.test(e.data)
        ? e.data
        : undefined;
    throw new RpcFailure(
      revert ? 'execution reverted' : 'RPC rejected request',
      Number.isInteger(e.code) ? e.code : -32000,
      data,
    );
  }
  return validateReply(q, reply);
}

// Each pinned path is one Rust checkpoint vote. A path must never substitute a
// second endpoint, even during outages. Logs are only candidates for verification.
export function createPool(chain, usage, env, signal) {
  const { timeoutMs, providers, archiveAfterBlocks, historyProvider } =
    chain.rpcPool;
  const endpoints = providers.map((p) => ({
    ...p,
    url: address(p.urlEnv, env),
    span: p.maxBlocks,
    successes: 0,
  }));
  const origins = endpoints.map(({ url }) =>
    url.protocol === 'https:' ? url.hostname.replace(/\.$/, '') : url.origin,
  );
  assert(new Set(origins).size === 2, 'RPC votes require different hosts');
  let head = 0,
    sequence = 0;
  async function attempt(p, q, history = false, switched = false) {
    const done = await usage.begin(
      chain.name,
      p,
      q.method,
      history,
      switched,
      signal,
    );
    if (!done) throw unavailable();
    const a = { bytes: 0, cooldown: 0 };
    let failed = true,
      split = false;
    try {
      const v = await exchange(p.url, q, timeoutMs, signal, a);
      failed = false;
      if (q.method === 'eth_blockNumber') head = Math.max(head, Number(v));
      return v;
    } catch (err) {
      split = err instanceof RpcFailure && err.message === 'RPC range limit';
      if (!(err instanceof RpcFailure) || err.message === 'RPC unavailable') {
        warn(
          JSON.stringify({
            event: 'popbridge.rpc.unavailable',
            chain: chain.name,
            provider: p.id,
            method: q.method,
            cooldownMs: a.cooldown || 3000,
          }),
        );
        p.verified = false;
        usage.backoff(chain.name, p, a.cooldown || 3000);
        throw unavailable();
      }
      throw err;
    } finally {
      done(a.bytes, failed, split);
    }
  }

  function request(method, params) {
    return { jsonrpc: '2.0', id: ++sequence, method, params };
  }
  async function verify(p) {
    if (p.verified) return;
    p.check ??= (async () => {
      const cid = await attempt(p, request('eth_chainId', []));
      const genesis = await attempt(
        p,
        request('eth_getBlockByNumber', ['0x0', false]),
      );
      assert(
        Number(cid) === chain.chainId &&
          genesis?.hash?.toLowerCase() === chain.genesisHash,
        'Wrong RPC network for ' + chain.name + '/' + p.id,
      );
      const tip = await attempt(p, request('eth_blockNumber', []));
      assert(
        Number(tip) >= chain.startBlock,
        'RPC behind deployment block for ' + p.id,
      );
      p.tip = Number(tip);
      p.verified = true;
    })().finally(() => {
      p.check = undefined;
    });
    await p.check;
  }

  // Keep provider ordering deterministic for ordinary reads. A pinned read
  // never falls through to the other vote, even when the first is cooling down.
  async function using(height, pin, read) {
    const history = height !== undefined && height + archiveAfterBlocks < head;
    const preferred = history
      ? endpoints.find((p) => p.id === historyProvider)
      : endpoints[0];
    const targets =
      pin !== undefined
        ? [endpoints[pin]]
        : [preferred, ...endpoints.filter((p) => p !== preferred)];
    for (const [i, p] of targets.entries()) {
      try {
        await verify(p);
        return await read(p, history, i > 0);
      } catch (e) {
        if (
          i + 1 === targets.length ||
          !(e instanceof RpcFailure) ||
          !['RPC unavailable', 'RPC range limit'].includes(e.message)
        )
          throw e;
      }
    }
    throw unavailable();
  }

  async function page(q, p, start, last, history, switched) {
    for (;;) {
      const end = Math.min(start + p.span - 1, last);
      const part = {
        ...q,
        params: [
          {
            ...q.params[0],
            fromBlock: toQuantity(start),
            toBlock: toQuantity(end),
          },
        ],
      };
      try {
        const batch = await attempt(p, part, history, switched);
        // Only commit a page after validating all of it, including on failover.
        for (const log of batch) {
          const n = numeric(log?.blockNumber);
          if (n === undefined || n < start || n > end || log.removed)
            throw unavailable();
        }
        if (
          end - start + 1 === p.span &&
          p.span < p.maxBlocks &&
          ++p.successes >= 16
        ) {
          p.successes = 0;
          p.span = Math.min(p.span * 2, p.maxBlocks);
        }
        return { batch, end };
      } catch (e) {
        if (
          !(e instanceof RpcFailure) ||
          e.message !== 'RPC range limit' ||
          start === end
        )
          throw e;
        p.successes = 0;
        p.span = Math.min(p.span, Math.ceil((end - start + 1) / 2));
      }
    }
  }

  async function logs(q, pin) {
    const filter = q.params[0];
    const first = numeric(filter?.fromBlock),
      last = numeric(filter?.toBlock);
    if (
      first === undefined ||
      last === undefined ||
      last < first ||
      filter.blockHash
    )
      return using(first, pin, (p, h, s) => attempt(p, q, h, s));
    if (last - first > 100000) throw limited();
    const result = [];
    let start = first,
      bytes = 0;
    while (start <= last) {
      const { batch, end } = await using(start, pin, (p, h, s) =>
        page(q, p, start, last, h, s),
      );
      bytes += Buffer.byteLength(JSON.stringify(batch));
      if (bytes > 64 * 1024 * 1024) throw limited();
      for (const log of batch) result.push(log);
      start = end + 1;
    }
    return result;
  }
  async function ready(strict) {
    const checks = await Promise.allSettled(
      endpoints.map(async (p, index) => {
        await verify(p);
        if (strict) {
          const from = chain.startBlock;
          const to = Math.min(head, from + 1999, from + p.maxBlocks - 1);
          await attempt(
            p,
            request('eth_call', [
              { to: chain.merkleTreeHook, data: id('count()').slice(0, 10) },
              toQuantity(to),
            ]),
            true,
          );
          await logs(
            request('eth_getLogs', [
              {
                address: chain.merkleTreeHook,
                fromBlock: toQuantity(from),
                toBlock: toQuantity(to),
              },
            ]),
            index,
          );
        }
      }),
    );
    for (const [i, r] of checks.entries()) {
      if (r.status === 'fulfilled') continue;
      if (strict || !(r.reason instanceof RpcFailure))
        throw new Error(
          chain.name +
            '/' +
            endpoints[i].id +
            ' RPC check failed: ' +
            r.reason.message,
        );
      warn(
        JSON.stringify({
          event: 'popbridge.rpc.offline',
          chain: chain.name,
          provider: endpoints[i].id,
        }),
      );
    }
    assert(
      checks.some((r) => r.status === 'fulfilled'),
      'No healthy RPC for ' + chain.name,
    );
    if (strict) {
      // Check the exact same block on both sides, never compare moving tips.
      const depth = Number.isInteger(chain.reorgPeriod)
        ? chain.reorgPeriod
        : archiveAfterBlocks;
      const height = Math.min(...endpoints.map((p) => p.tip)) - depth;
      assert(
        height >= chain.startBlock,
        'Wait for RPC confirmation depth after deployment',
      );
      const at = toQuantity(height);
      const values = await Promise.all(
        endpoints.map(async (p) => {
          const block = await attempt(
            p,
            request('eth_getBlockByNumber', [at, false]),
          );
          const count = await attempt(
            p,
            request('eth_call', [
              { to: chain.merkleTreeHook, data: id('count()').slice(0, 10) },
              at,
            ]),
          );
          assert(
            isHexString(block.hash, 32) &&
              numeric(block.number) === height &&
              isHexString(count, 32),
            'Invalid RPC probe response',
          );
          return block.hash.toLowerCase() + count.toLowerCase();
        }),
      );
      assert(
        values[0] === values[1],
        'RPC block hash or Merkle count mismatch',
      );
    }
  }
  return {
    ready,
    async call(q, pin) {
      if (q.method === 'eth_getLogs') return logs(q);
      return using(queryHeight(q), pin, (p, h, s) => attempt(p, q, h, s));
    },
  };
}

async function serve(pool, requests) {
  const token = '/' + randomBytes(32).toString('hex');
  const paths = [token + '/auto', token + '/0', token + '/1'];
  const server = createServer((req, res) => {
    const slot = paths.indexOf(req.url);
    if (
      req.method !== 'POST' ||
      slot < 0 ||
      req.headers.origin ||
      req.headers.host !== host
    ) {
      res.writeHead(403).end();
      return;
    }
    if (requests.size >= 128) {
      res.writeHead(503).end();
      return;
    }
    const run = async () => {
      let body = '',
        rid = null;
      res.setHeader('content-type', 'application/json');
      try {
        req.setEncoding('utf8');
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 2097152)
            throw new RpcFailure('RPC request too large', -32600);
        }
        const q = JSON.parse(body);
        if (typeof q?.id === 'string' || Number.isSafeInteger(q?.id))
          rid = q.id;
        if (
          q?.jsonrpc !== '2.0' ||
          !Array.isArray(q.params ?? []) ||
          typeof q.method !== 'string' ||
          !/^(eth_(get[A-Za-z0-9]{1,60}|call|estimateGas|blockNumber|chainId|feeHistory|gasPrice|maxPriorityFeePerGas|sendRawTransaction|syncing|blobBaseFee)|net_version|web3_clientVersion)$/.test(
            q.method,
          )
        )
          throw new RpcFailure('Invalid RPC method', -32601);
        const result = await pool.call(
          { jsonrpc: '2.0', id: rid, method: q.method, params: q.params ?? [] },
          slot === 0 ? undefined : slot - 1,
        );
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rid, result }));
      } catch (e) {
        const err = e instanceof RpcFailure ? e : unavailable();
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rid,
            error: { code: err.code, message: err.message, data: err.data },
          }),
        );
      }
    };
    const task = run().finally(() => requests.delete(task));
    requests.add(task);
  });
  let host;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  host = '127.0.0.1:' + server.address().port;
  const [url, ...votes] = paths.map((path) => 'http://' + host + path);
  return { server, url, votes };
}

export async function withRpc(
  config,
  names,
  fn,
  { strict = false, env = process.env } = {},
) {
  const selected = [...new Set(names)]
    .map((name) => config.chains.get(name))
    .filter((c) => c?.rpcPool);
  if (!selected.length) return fn();
  const hook = config.rpcAlertEnv
    ? address(config.rpcAlertEnv, env)
    : undefined;
  const usage = await openUsage(config.rpcUsageDir, hook);
  const servers = [],
    requests = new Set(),
    abort = new AbortController();
  try {
    for (const c of selected) {
      assert(!c.rpcRuntime, 'RPC already running');
      const pool = createPool(c, usage, env, abort.signal);
      await pool.ready(strict);
      const { server, url, votes } = await serve(pool, requests);
      servers.push(server);
      c.rpcRuntime = { url, votes };
    }
    return await fn();
  } finally {
    abort.abort();
    for (const c of selected) delete c.rpcRuntime;
    for (const s of servers) {
      s.close();
      s.closeAllConnections();
    }
    await Promise.allSettled(requests);
    await usage.close();
  }
}

export async function rpcStatus(config, month = monthOf()) {
  assert(/^\d{4}-(0[1-9]|1[0-2])$/.test(month), 'Expected UTC month YYYY-MM');
  const usage = await openUsage(config.rpcUsageDir);
  try {
    const providers = [...config.chains.values()].flatMap((c) =>
      (c.rpcPool?.providers ?? []).map((p) => usage.summary(c.name, p, month)),
    );
    return {
      month,
      estimatedUsd: +providers
        .reduce((n, p) => n + p.estimatedUsd, 0)
        .toFixed(6),
      providers,
    };
  } finally {
    await usage.close();
  }
}
