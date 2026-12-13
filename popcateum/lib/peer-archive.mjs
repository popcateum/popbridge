import assert from 'node:assert/strict';
import { getBytes, hexlify, id as hashString, verifyMessage } from 'ethers';
import { checkpointData, collectMetadata } from './proofs.mjs';

// The same deployment can be served by independent RPCs and operators.
export function deploymentId(networks) {
  return hashString(
    JSON.stringify([
      'popbridge/1',
      networks.map(({ config: c }) => [
        c.key,
        c.chainId,
        c.domain,
        c.genesisHash,
        c.startBlock,
        ...[c.router, c.mailbox, c.hook, c.ism, c.wrapped].map((ref) => [
          ref.address.toLowerCase(),
          ref.codeHash,
        ]),
        c.validators.map((address) => address.toLowerCase()),
        c.threshold,
      ]),
    ]),
  );
}

export function createArchive(db, networks) {
  const networkId = deploymentId(networks);
  const origins = new Map(networks.map((n) => [n.config.key, n.config]));
  db.exec(`
    CREATE TABLE IF NOT EXISTS peer_checkpoints (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, source TEXT NOT NULL,
      digest TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS peer_waiting ON peer_checkpoints(seq) WHERE pending=1;
    CREATE TABLE IF NOT EXISTS peer_signatures (
      id TEXT NOT NULL REFERENCES peer_checkpoints(id), signer TEXT NOT NULL,
      signature TEXT NOT NULL, PRIMARY KEY(id,signer)
    );
  `);
  db.prepare('INSERT OR IGNORE INTO context(id,deployment) VALUES(3,?)').run(
    networkId,
  );
  assert.equal(
    db.prepare('SELECT deployment FROM context WHERE id=3').get().deployment,
    networkId,
    'Separate P2P state required for a different deployment',
  );
  const insert = db.prepare(
    'INSERT OR IGNORE INTO peer_checkpoints(id,source,digest) VALUES(?,?,?)',
  );
  const find = db.prepare(
    'SELECT source,digest FROM peer_checkpoints WHERE id=?',
  );
  const add = db.prepare(
    'INSERT OR IGNORE INTO peer_signatures(id,signer,signature) VALUES(?,?,?)',
  );
  const rows = db.prepare(
    'SELECT signer,signature FROM peer_signatures WHERE id=? ORDER BY signer',
  );
  const done = db.prepare('UPDATE peer_checkpoints SET pending=0 WHERE id=?');
  const pending = db.prepare(
    'SELECT seq,id FROM peer_checkpoints WHERE pending=1 AND seq>? ORDER BY seq LIMIT ?',
  );
  const listeners = new Set();

  // A peer can supply signatures only. Only our local finalized log index adds a digest.
  function accept(id, signatures) {
    const entry = find.get(id);
    if (!entry) return 0;
    const config = origins.get(entry.source);
    const known = new Map(rows.all(id).map((r) => [r.signer, r.signature]));
    const seen = new Set(known.values());
    const additions = [];
    for (const signature of signatures) {
      if (seen.has(signature)) continue;
      assert(
        typeof signature === 'string' &&
          /^0x[0-9a-f]{128}1[bc]$/.test(signature),
        'Invalid checkpoint signature',
      );
      const signer = verifyMessage(getBytes(entry.digest), signature);
      assert(
        config.validators.includes(signer),
        'Signer not registered for this origin',
      );
      if (known.has(signer)) continue;
      seen.add(signature);
      known.set(signer, signature);
      additions.push({ signer, signature });
    }
    if (!additions.length) return 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of additions) add.run(id, row.signer, row.signature);
      if (known.size >= config.threshold) done.run(id);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
    for (const publish of listeners) publish(id);
    return additions.length;
  }

  async function observeLocal(item, validators) {
    const bytes = checkpointData(item);
    const digest = hexlify(bytes);
    insert.run(item.messageId, item.source, digest);
    const record = find.get(item.messageId);
    assert(
      record.source === item.source && record.digest === digest,
      'Conflicting local checkpoint',
    );
    for (const wallet of validators)
      accept(item.messageId, [await wallet.signMessage(bytes)]);
  }
  async function metadata(item, config) {
    const local = rows.all(item.messageId);
    if (local.length < config.threshold) return null;
    const signatures = new Map(local.map((row) => [row.signer, row.signature]));
    return collectMetadata(item, config, (validator) =>
      signatures.get(validator),
    );
  }
  return {
    networkId,
    observeLocal,
    accept,
    metadata,
    signatures: (id) => rows.all(id).map((row) => row.signature),
    missing: (after, limit) => pending.all(after, limit),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
