import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import {
  attest,
  deliveredHash,
  finalizedHeight,
  metadataFor,
  observe,
  transferEvents,
  verifyChain,
} from './proofs.mjs';
import { sponsor } from './budget.mjs';
import { createArchive } from './peer-archive.mjs';

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`PRAGMA journal_mode=WAL;
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS cursors (source TEXT PRIMARY KEY, height INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS context (id INTEGER PRIMARY KEY, deployment TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS transfers (source TEXT, hash TEXT, id TEXT,  item TEXT NOT NULL, result TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(source,hash,id));
    CREATE TABLE IF NOT EXISTS spend (id TEXT PRIMARY KEY, chain TEXT, day INTEGER, sender TEXT, cost TEXT, hash TEXT);`);
  return db;
}

export function engine({
  networks,
  directory,
  signatures = join(directory, 'signatures'),
  validators = [],
  validatorOnly = false,
  p2p = false,
}) {
  mkdirSync(directory, { recursive: true });
  const db = openStore(join(directory, 'bridge.sqlite'));
  const deployment = JSON.stringify([
    validatorOnly ? validators.map((v) => v.address) : 'relay',
    networks.map(({ config: c }) => [
      c.chainId,
      c.genesisHash,
      c.router.address,
      c.router.codeHash,
      c.startBlock,
    ]),
  ]);
  db.prepare('INSERT OR IGNORE INTO context(id,deployment) VALUES(1,?)').run(
    deployment,
  );
  assert.equal(
    db.prepare('SELECT deployment FROM context WHERE id=1').get().deployment,
    deployment,
    'Use a separate state directory for each deployment and validator',
  );
  const archive = p2p ? createArchive(db, networks) : null;
  // Replay observations when switching transports, preserving transfers and spend.
  const mode = p2p ? 'p2p' : 'files';
  const previousMode =
    db.prepare('SELECT deployment FROM context WHERE id=2').get()?.deployment ??
    'files';
  if (previousMode !== mode) {
    db.exec('DELETE FROM cursors');
    db.prepare('INSERT OR REPLACE INTO context(id,deployment) VALUES(2,?)').run(
      mode,
    );
  }
  const pair = networks.map((src, i) => [src, networks[1 - i]]);
  const statement = db.prepare(
    'SELECT id,result FROM transfers WHERE source=? AND hash=?',
  );
  const insert = db.prepare(
    'INSERT OR IGNORE INTO transfers(source,hash,id,item,result) VALUES(?,?,?,?,?)',
  );
  const update = db.prepare(
    'UPDATE transfers SET result=?, done=? WHERE source=? AND id=?',
  );
  const cursors = db.prepare(
    'INSERT OR REPLACE INTO cursors(source,height) VALUES(?,?)',
  );
  function lookup(source, hash, messageId) {
    const rows = statement.all(source, hash);
    if (rows.length > 1 && !messageId)
      return {
        source,
        transactionHash: hash,
        status: 'multiple',
        messageIds: rows.map((r) => r.id),
      };
    const row = messageId ? rows.find((r) => r.id === messageId) : rows[0];
    return row
      ? JSON.parse(row.result)
      : { source, transactionHash: hash, status: 'pending' };
  }
  async function index(src, dst) {
    const c = src.config;
    const mine = validators.filter((wallet) =>
      c.validators.includes(wallet.address),
    );
    if (validatorOnly && !mine.length && !archive) return;
    const head = await finalizedHeight(src);
    const start =
      db.prepare('SELECT height FROM cursors WHERE source=?').get(c.key)
        ?.height ?? c.startBlock;
    if (start > head) return;
    const end = Math.min(start + 499, head);
    const logs = await src.provider.getLogs({
      fromBlock: start,
      toBlock: end,
      address: c.router.address,
      topics: [transferEvents.getEvent('BridgeTransfer').topicHash],
    });
    for (const log of logs) {
      const item = await observe(
        src,
        dst,
        log.transactionHash,
        end,
        log.topics[1],
      );
      if (archive) await archive.observeLocal(item, mine);
      else for (const wallet of mine) await attest(item, wallet, signatures);
      if (!validatorOnly)
        insert.run(
          c.key,
          item.transactionHash,
          item.messageId,
          JSON.stringify(item),
          JSON.stringify({ ...item, status: 'pending' }),
        );
    }
    cursors.run(c.key, end + 1);
  }
  async function advance(src, dst, item, previous) {
    const metadata = archive
      ? await archive.metadata(item, src.config)
      : await metadataFor(item, src.config, signatures);
    if (!metadata) return;
    const ready = { ...item, metadata, status: 'ready' };
    const deliveryHash = await deliveredHash(dst, item.messageId);
    if (deliveryHash) {
      const receipt = await dst.provider.getTransactionReceipt(deliveryHash);
      const finalized =
        receipt && receipt.blockNumber <= (await finalizedHeight(dst));
      update.run(
        JSON.stringify({
          ...ready,
          deliveryHash,
          status: finalized ? 'delivered' : 'submitting',
        }),
        finalized ? 1 : 0,
        item.source,
        item.messageId,
      );
      return;
    }
    // A refusal is final for this message. Never start paying after offering a manual fallback.
    if (previous.sponsorReason) return;
    try {
      const result = await sponsor(db, dst, item, metadata);
      update.run(
        JSON.stringify({ ...ready, ...result }),
        0,
        item.source,
        item.messageId,
      );
    } catch (error) {
      update.run(
        JSON.stringify({ ...ready, sponsorReason: 'relay-error' }),
        0,
        item.source,
        item.messageId,
      );
      console.warn(
        'Relay failed. Manual claim remains available.',
        item.messageId,
        error.code ?? error.name,
      );
    }
  }
  async function tick() {
    for (const network of networks) await verifyChain(network);
    for (const [src, dst] of pair) await index(src, dst);
    if (validatorOnly) return;
    for (const [src, dst] of pair) {
      const rows = db
        .prepare('SELECT item,result FROM transfers WHERE source=? AND done=0')
        .all(src.config.key);
      for (const row of rows) {
        const item = JSON.parse(row.item);
        try {
          await advance(src, dst, item, JSON.parse(row.result));
        } catch (error) {
          console.warn(
            'Pending delivery',
            item.messageId,
            error.code ?? error.name,
          );
        }
      }
    }
  }
  return { tick, lookup, close: () => db.close(), db, archive };
}
