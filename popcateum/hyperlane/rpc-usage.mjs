import assert from 'node:assert/strict';
import { error as warn } from 'node:console';
import { lstat, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// Public EVM rate card, not a provider invoice. Include failed attempts and
// retransmissions. Store tenths of a unit to avoid rounding archive surcharges.
const ru = new Map(
  [
    [5, 'eth_chainId eth_syncing net_listening net_version net_peerCount'],
    [10, 'eth_blockNumber eth_uninstallFilter txpool_inspect txpool_status'],
    [
      15,
      'eth_getBalance eth_getCode eth_getTransactionCount eth_gasPrice eth_getStorageAt eth_getTransactionReceipt eth_getUncleCountByBlockHash eth_getUncleCountByBlockNumber eth_getBlockTransactionCountByHash eth_getBlockTransactionCountByNumber web3_clientVersion',
    ],
    [
      20,
      'eth_call eth_estimateGas eth_getBlockByNumber eth_getBlockByHash eth_getFilterChanges eth_getFilterLogs',
    ],
    [
      30,
      'eth_getTransactionByBlockHashAndIndex eth_getTransactionByBlockNumberAndIndex eth_getUncleByBlockHashAndIndex eth_getUncleByBlockNumberAndIndex',
    ],
    [35, 'eth_getTransactionByHash'],
    [50, 'eth_getLogs'],
    [150, 'eth_getBlockReceipts'],
    [200, 'eth_sendRawTransaction'],
  ].flatMap(([n, methods]) => methods.split(' ').map((m) => [m, n])),
);

export function units10(p, method, bytes = 0) {
  if (p.tariff !== 'blockpi') return 10;
  const base = ru.get(method);
  const factor = p.archiveMode ? 13 : 10;
  if (!base) return factor * 5 * Math.max(1, Math.ceil(bytes / 250));
  return (
    factor *
    base *
    Math.max(
      1,
      Math.ceil(bytes / (method === 'eth_getLogs' ? 200000 : 1000000)),
    )
  );
}

export function rates(p) {
  const blockpi = p.tariff === 'blockpi';
  return {
    unit: blockpi ? 'RU' : 'requests',
    included: p.included ?? (blockpi ? 50000000 : 12500000),
    usdPerMillion: p.usdPerMillion ?? (blockpi ? 0.2 : 0),
  };
}

export const monthOf = () => new Date().toISOString().slice(0, 7);

export async function openUsage(state, webhook, notify = warn) {
  await mkdir(state, { recursive: true, mode: 0o700 });
  const st = await lstat(state);
  assert(
    st.isDirectory() && !(st.mode & 0o077) && st.uid === process.getuid(),
    'Use a private, owner-only RPC usage directory',
  );
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(state, 'rpc-usage.sqlite'));
  try {
    db.exec(`
      PRAGMA busy_timeout=3000;
      PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS meter(
        month TEXT, chain TEXT, name TEXT, method TEXT, requests INTEGER, units10 INTEGER,
        failed INTEGER, bytes INTEGER, historical INTEGER, switches INTEGER, splits INTEGER,
        PRIMARY KEY(month,chain,name,method));
      CREATE TABLE IF NOT EXISTS throttle(
        chain TEXT, name TEXT, at INTEGER, units10 INTEGER);
      CREATE INDEX IF NOT EXISTS recent ON throttle(chain,name,at);
      CREATE TABLE IF NOT EXISTS cooldown(
        chain TEXT, name TEXT, until_ms INTEGER, PRIMARY KEY(chain,name));
      CREATE TABLE IF NOT EXISTS alerts(
        month TEXT, chain TEXT, name TEXT, kind TEXT, threshold REAL,
        PRIMARY KEY(month,chain,name,kind,threshold));
    `);
  } catch (e) {
    db.close();
    throw e;
  }
  const pending = new Set();
  const query = db.prepare(
    'SELECT method,requests,units10,failed,bytes,historical,switches,splits FROM meter WHERE month=? AND chain=? AND name=? ORDER BY method',
  );
  const cooldown = db.prepare(
    'SELECT until_ms FROM cooldown WHERE chain=? AND name=?',
  );
  const defer = db.prepare(
    'INSERT INTO cooldown VALUES (?,?,?) ON CONFLICT(chain,name) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)',
  );
  const trim = db.prepare(
    'DELETE FROM throttle WHERE chain=? AND name=? AND at<=?',
  );
  const window = db.prepare(
    'SELECT count(*) n, coalesce(sum(units10),0) u, min(at) oldest FROM throttle WHERE chain=? AND name=?',
  );
  const spend = db.prepare('INSERT INTO throttle VALUES (?,?,?,?)');
  const start = db.prepare(`INSERT INTO meter VALUES (?,?,?,?,1,?,0,0,?,?,0)
    ON CONFLICT(month,chain,name,method) DO UPDATE SET requests=requests+1,units10=units10+excluded.units10,
    historical=historical+excluded.historical,switches=switches+excluded.switches`);
  const finish =
    db.prepare(`UPDATE meter SET units10=units10+?,failed=failed+?,bytes=bytes+?,splits=splits+?
    WHERE month=? AND chain=? AND name=? AND method=?`);
  const alert = db.prepare('INSERT OR IGNORE INTO alerts VALUES (?,?,?,?,?)');
  const listAlerts = db.prepare(
    'SELECT kind,threshold FROM alerts WHERE month=? AND chain=? AND name=?',
  );
  function summary(chain, p, month) {
    const methods = {},
      totals = {
        requests: 0,
        units10: 0,
        failed: 0,
        bytes: 0,
        historical: 0,
        switches: 0,
        splits: 0,
      };
    for (const row of query.all(month, chain, p.id)) {
      for (const key of Object.keys(totals)) totals[key] += row[key];
      methods[row.method] = row.requests;
    }
    const { units10, ...counts } = totals;
    const { included, usdPerMillion, unit } = rates(p);
    const units = units10 / 10;
    return {
      month,
      chain,
      provider: p.id,
      ...counts,
      methods,
      unit,
      units,
      included,
      usedPercent: included ? +((100 * units) / included).toFixed(3) : null,
      estimatedUsd: +(
        (Math.max(0, units - included) * usdPerMillion) /
        1e6
      ).toFixed(6),
      alerts: listAlerts.all(month, chain, p.id),
    };
  }
  function thresholds(chain, p, month) {
    const report = summary(chain, p, month);
    const pct = report.included ? (100 * report.units) / report.included : null;
    const rules = (p.alertPercent ?? [80, 95, 100]).map((x) => [
      'percent',
      x,
      pct,
    ]);
    if (p.alertUsd !== undefined)
      rules.push(['usd', p.alertUsd, report.estimatedUsd]);
    for (const [kind, threshold, current] of rules) {
      if (
        current === null ||
        current < threshold ||
        !alert.run(month, chain, p.id, kind, threshold).changes
      )
        continue;
      const body = JSON.stringify({
        event: 'popbridge.rpc.threshold',
        chain,
        provider: p.id,
        month,
        kind,
        threshold,
        current,
      });
      notify(body);
      if (webhook) {
        const notice = fetch(webhook, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(4000),
        })
          .then(async (r) => {
            await r.body?.cancel();
            assert(r.ok);
          })
          .catch(() => notify('PopBridge RPC alert delivery failed'))
          .finally(() => pending.delete(notice));
        pending.add(notice);
      }
    }
  }
  // All commands sharing this directory use the same sliding one-second window.
  function reserve(chain, p, method, history, switched) {
    const key = [chain, p.id];
    const cost = units10(p, method);
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      const delay = (cooldown.get(...key)?.until_ms ?? 0) - now;
      if (delay > 0) return { blocked: true };
      trim.run(...key, now - 1000);
      const { n, u, oldest } = window.get(...key);
      if (n >= p.rps || (p.ruPerSecond && u + cost > p.ruPerSecond * 10))
        return { wait: Math.max(1, oldest + 1001 - now) };
      const month = monthOf();
      spend.run(...key, now, cost);
      start.run(month, ...key, method, cost, +history, +switched);
      return { month, cost };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    } finally {
      if (db.isTransaction) db.exec('COMMIT');
    }
  }
  return {
    summary,
    backoff(chain, p, ms) {
      defer.run(chain, p.id, Date.now() + ms);
    },
    async begin(chain, p, method, history, switched, signal) {
      for (;;) {
        signal.throwIfAborted();
        const slot = reserve(chain, p, method, history, switched);
        if (slot.blocked) return null;
        if (slot.wait) {
          await sleep(slot.wait, undefined, { signal });
          continue;
        }
        return (bytes, failed, split) => {
          const extra = Math.max(0, units10(p, method, bytes) - slot.cost);
          if (extra && p.ruPerSecond) spend.run(chain, p.id, Date.now(), extra);
          finish.run(
            extra,
            +failed,
            bytes,
            +split,
            slot.month,
            chain,
            p.id,
            method,
          );
          thresholds(chain, p, slot.month);
        };
      }
    },
    async close() {
      await Promise.allSettled(pending);
      db.close();
    },
  };
}
