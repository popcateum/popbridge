import assert from 'node:assert/strict';
import test from 'node:test';
import { Wallet, id, zeroPadValue } from 'ethers';
import { fixture } from '../lib/fixture.mjs';
import { checkpointOptions } from '../lib/service.mjs';
import { engine, openStore } from '../lib/engine.mjs';
import { createArchive, deploymentId } from '../lib/peer-archive.mjs';
import { checkpointSync } from '../lib/peer-sync.mjs';
import { checkpointData } from '../lib/proofs.mjs';

function setup(t) {
  const keys = Array.from({ length: 6 }, () => Wallet.createRandom());
  const networks = ['pop', 'eth'].map((key, i) => {
    const ref = { address: keys[i].address, codeHash: id('ref-' + key) };
    return {
      config: {
        key,
        chainId: i + 1,
        domain: i + 10,
        rpcUrl: 'https://example.invalid',
        genesisHash: id('genesis-' + key),
        startBlock: 5,
        router: ref,
        mailbox: ref,
        hook: ref,
        ism: ref,
        wrapped: ref,
        validators: keys.slice(3 * i, 3 * i + 3).map((w) => w.address),
        threshold: 2,
      },
    };
  });
  const db = openStore(':memory:');
  const archive = createArchive(db, networks);
  const sync = checkpointSync(archive);
  t.after(() => {
    sync.unsubscribe();
    db.close();
  });
  function item(index) {
    return {
      origin: 10,
      source: 'pop',
      index,
      hook: zeroPadValue(networks[0].config.hook.address, 32),
      root: id('root-' + index),
      messageId: id('message-' + index),
    };
  }
  return { keys, networks, db, archive, sync, item };
}

test('deployment identity is independent of RPC hosts and bound to the contracts, finality source and validator set', (t) => {
  const { networks, archive, db } = setup(t);
  const clone = structuredClone(networks);
  clone[0].config.rpcUrl = 'https://independent.example.invalid';
  assert.equal(deploymentId(clone), archive.networkId);
  for (const change of [
    (c) => {
      c.genesisHash = id('other');
    },
    (c) => {
      c.router.address = Wallet.createRandom().address;
    },
    (c) => {
      c.validators.reverse();
    },
    (c) => {
      c.threshold = 3;
    },
    (c) => {
      c.domain++;
    },
  ]) {
    const altered = structuredClone(networks);
    change(altered[0].config);
    assert.notEqual(deploymentId(altered), archive.networkId);
    assert.throws(() => createArchive(db, altered), /Separate P2P state/);
  }
});

test('only locally observed checkpoints accept canonical origin signatures; duplicates cannot fill the quorum', async (t) => {
  const { keys, networks, archive, sync, item } = setup(t);
  const tx = item(0);
  const [a, b, other] = await Promise.all(
    [keys[0], keys[1], keys[3]].map((w) => w.signMessage(checkpointData(tx))),
  );
  const feed = (...signatures) =>
    sync.onFrame({}, { type: 'signatures', id: tx.messageId, signatures });
  feed(a, b);
  assert.deepEqual(archive.signatures(tx.messageId), []);
  await archive.observeLocal(tx, []);
  await assert.rejects(
    archive.observeLocal({ ...tx, root: id('different') }, [keys[1]]),
    /Conflicting local/,
  );
  assert.throws(() => feed(a, other), /not registered/);
  assert.deepEqual(archive.signatures(tx.messageId), []);
  const wrong = await keys[1].signMessage(checkpointData({ ...tx, index: 1 }));
  assert.throws(() => feed(wrong), /not registered/);
  assert.throws(
    () => feed(a.slice(0, -2) + '00'),
    /Invalid checkpoint signature/,
  );
  feed(b, b);
  feed(b);
  assert.deepEqual(archive.signatures(tx.messageId), [b]);
  assert.equal(await archive.metadata(tx, networks[0].config), null);
  feed(a);
  const proof = await archive.metadata(tx, networks[0].config);
  assert(
    proof.endsWith(a.slice(2) + b.slice(2)),
    'metadata must follow configured validator order',
  );
  assert.deepEqual(archive.missing(0, 10), []);
  const forwarded = [];
  sync.onPeer({ send: (frame) => forwarded.push(frame) });
  sync.flush();
  feed(a, b);
  sync.flush();
  assert.equal(
    forwarded.length,
    1,
    'duplicates should not trigger re-broadcast',
  );
});

test('bounded rotating requests reach later missing checkpoints; unsolicited payloads never become transactions', async (t) => {
  const { sync, archive, item, db } = setup(t);
  const requested = [];
  const peer = { send: (frame) => requested.push(...frame.ids) };
  for (let i = 0; i < 19; i++) await archive.observeLocal(item(i), []);
  sync.onPeer(peer);
  for (let i = 0; i < 8; i++) sync.flush();
  assert.deepEqual(
    requested,
    Array.from({ length: 19 }, (_, i) => item(i).messageId),
  );
  const badFrames = [
    { type: 'want', ids: requested },
    { type: 'want', ids: ['bad'] },
    { type: 'signatures', id: requested[0], signatures: Array(33).fill('bad') },
    { type: 'transfer', item: item(0) },
  ];
  for (const frame of badFrames) assert.throws(() => sync.onFrame(peer, frame));
  assert.equal(db.prepare('SELECT count(*) n FROM transfers').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) n FROM spend').get().n, 0);
});

test('P2P and the legacy directory are mutually exclusive and invalid P2P options cannot fall back', () => {
  assert.deepEqual(checkpointOptions({}), { signatures: '.local/signatures' });
  assert.deepEqual(checkpointOptions({ POPBRIDGE_P2P: 'peers.json' }), {
    peerConfig: 'peers.json',
  });
  assert.throws(
    () => checkpointOptions({ POPBRIDGE_P2P: ' ' }),
    /POPBRIDGE_P2P/,
  );
  assert.throws(
    () =>
      checkpointOptions({
        POPBRIDGE_P2P: 'peers.json',
        POPBRIDGE_SIGNATURES: 'legacy',
      }),
    /POPBRIDGE_SIGNATURES/,
  );
});

test('file to P2P migration reobserves finalized logs without spending twice or resetting sender budgets', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const [pop, eth] = f.networks;
  const user = await pop.provider.getSigner(4);
  const payee = await user.getAddress();
  eth.policy = { ...eth.policy, perSender: 1 };
  const send = async () =>
    (
      await pop.contracts.router
        .connect(user)
        .send(false, payee, 1234567890000n, true, { value: 1234567890000n })
    ).wait();
  let service = engine(f);
  t.after(() => service.close());
  const first = await send();
  await service.tick();
  await service.tick();
  const delivery = service.lookup('pop', first.hash);
  assert.equal(delivery.status, 'delivered');
  service.close();
  service = engine({ ...f, p2p: true });
  await service.tick();
  assert.equal(service.archive.signatures(delivery.messageId).length, 3);
  assert.equal(
    service.lookup('pop', first.hash).deliveryHash,
    delivery.deliveryHash,
  );
  const second = await send();
  await service.tick();
  assert.equal(
    service.lookup('pop', second.hash).sponsorReason,
    'sender-limit',
  );
  assert.equal(
    await eth.provider.getTransactionCount(await eth.relayer.getAddress()),
    1,
  );
});
