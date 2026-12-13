import assert from 'node:assert/strict';
import { log } from 'node:console';
import { openPublisher } from '../public-checkpoints.mjs';

export function memoryStore() {
  const objects = new Map();
  let counter = 0;
  return {
    objects,
    async get(key) {
      return objects.get(key);
    },
    async put(key, value, expected) {
      assert.equal(objects.get(key)?.etag, expected, 'Object already changed');
      const etag = String(++counter);
      objects.set(key, { value, etag });
      return etag;
    },
  };
}

// Real Rust files and a real eth_call to ValidatorAnnounce on this local chain.
// No AWS access or on-chain submission.
export async function testPublicMirror(cfg, src, env) {
  const config = structuredClone(cfg);
  const chain = config.chains.get(src.name);
  const v = chain.validator;
  v.publicAddress = chain.validators[0];
  v.publicLocation = 's3://example-bucket/ap-northeast-2/test';
  const options = { chain: src.name, once: true };
  const store = memoryStore();
  const saved = process.env[v.keyEnv];
  try {
    process.env[v.keyEnv] = env[v.keyEnv];
    const sync = await openPublisher(
      config,
      { ...options, announce: true },
      store,
    );
    const { transaction, latestIndex } = await sync();
    assert.equal(latestIndex, 0);
    assert.equal(transaction.to, chain.validatorAnnounce);
    const announcement =
      src.validatorAnnounce.interface.parseTransaction(transaction);
    assert.equal(announcement.name, 'announce');
    assert.equal(announcement.args[0], v.publicAddress);
    assert.equal(announcement.args[1], v.publicLocation);
  } finally {
    if (saved === undefined) delete process.env[v.keyEnv];
    else process.env[v.keyEnv] = saved;
  }
  const resume = await openPublisher(config, options, store);
  assert.equal((await resume()).latestIndex, 0);
  log(
    'Public mirror verified Rust checkpoint and simulated S3 announcement (in-memory storage)',
  );
}
