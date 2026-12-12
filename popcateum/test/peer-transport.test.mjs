import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createIdentity, loadIdentity } from '../lib/peer-identity.mjs';
import { startTransport } from '../lib/peer-transport.mjs';

const NETWORK = `0x${'12'.repeat(32)}`;
const OTHER_NETWORK = `0x${'34'.repeat(32)}`;
const HOST = '127.0.0.1';

function waitFor(events, predicate, description, timeout = 8000) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      events.off('change', check);
      if (error) reject(error);
      else resolve();
    };
    const check = () => {
      if (predicate()) finish();
    };
    const timer = setTimeout(
      () => finish(new Error(`Timed out waiting for ${description}`)),
      timeout,
    );
    events.on('change', check);
    check();
  });
}

async function fixtures(t) {
  const directory = await mkdtemp(join(tmpdir(), 'popbridge-peer-transport-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const [alice, bob, charlie] = await Promise.all(
    ['alice', 'bob', 'charlie'].map((name) =>
      createIdentity(join(directory, name)),
    ),
  );
  return { alice, bob, charlie };
}

async function configure(identity, peers, listen = { host: HOST, port: 0 }) {
  const entries = [];
  for (const [index, peer] of peers.entries()) {
    const cert = `peer-${index}.pem`;
    await copyFile(
      join(peer.identity.directory, 'node.pem'),
      join(identity.directory, cert),
    );
    entries.push(
      peer.port === undefined
        ? { cert }
        : { cert, host: HOST, port: peer.port },
    );
  }
  const config = { key: 'node.key', cert: 'node.pem', peers: entries };
  if (listen) config.listen = listen;
  await writeFile(identity.configPath, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
  return loadIdentity(identity.configPath);
}

async function node(t, identity, networkId = NETWORK) {
  const events = new EventEmitter();
  const peers = [];
  const frames = [];
  const closed = [];
  const active = new Set();
  const counts = new Map();
  let maximumActiveForIdentity = 0;
  const transport = await startTransport({
    identity,
    networkId,
    onPeer(peer) {
      peers.push(peer);
      active.add(peer);
      const count = (counts.get(peer.id) ?? 0) + 1;
      counts.set(peer.id, count);
      maximumActiveForIdentity = Math.max(maximumActiveForIdentity, count);
      events.emit('change');
    },
    onFrame(peer, frame) {
      frames.push({ peer, frame });
      events.emit('change');
    },
    onClose(peer) {
      closed.push(peer);
      if (active.delete(peer)) counts.set(peer.id, counts.get(peer.id) - 1);
      events.emit('change');
    },
  });
  t.after(() => transport.close());
  return {
    transport,
    events,
    peers,
    frames,
    closed,
    active,
    maximumActive: () => maximumActiveForIdentity,
    current: (id) => [...active].find((peer) => peer.id === id),
  };
}

// Observe a real TCP attempt/close without terminating or inspecting TLS. Both
// ends remain owned loopback sockets; authentication still runs in transport.
async function proxy(t, targetPort) {
  const events = new EventEmitter();
  const sockets = new Set();
  const observations = { attempts: 0, closed: 0 };
  const server = createServer((client) => {
    observations.attempts += 1;
    const upstream = createConnection({ host: HOST, port: targetPort });
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream);
    upstream.pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.on('close', () => {
      observations.closed += 1;
      sockets.delete(client);
      upstream.destroy();
      events.emit('change');
    });
    upstream.on('close', () => {
      sockets.delete(upstream);
      client.destroy();
    });
    events.emit('change');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  return { port: address.port, events, observations };
}

async function establishedPair(t) {
  const identities = await fixtures(t);
  const alice = await node(
    t,
    await configure(identities.alice, [{ identity: identities.bob }]),
  );
  const address = alice.transport.address();
  assert.ok(address && address.address === HOST && address.port > 0);
  const bob = await node(
    t,
    await configure(
      identities.bob,
      [{ identity: identities.alice, port: address.port }],
      null,
    ),
  );
  assert.equal(bob.transport.address(), null);
  await Promise.all([
    waitFor(
      alice.events,
      () => Boolean(alice.current(identities.bob.id)),
      'Alice authorizing Bob',
    ),
    waitFor(
      bob.events,
      () => Boolean(bob.current(identities.alice.id)),
      'Bob authorizing Alice',
    ),
  ]);
  return { alice, bob, identities };
}

async function ephemeralPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, HOST, resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

test(
  'authorized adjacent mTLS peers exchange JSON frames in both directions',
  { timeout: 20000 },
  async (t) => {
    const { alice, bob, identities } = await establishedPair(t);
    const request = {
      type: 'checkpoint-test',
      sequence: 1,
      payload: { origin: 'pop' },
    };
    const response = {
      type: 'checkpoint-test',
      sequence: 2,
      payload: { origin: 'eth' },
    };
    alice.current(identities.bob.id).send(request);
    bob.current(identities.alice.id).send(response);
    await Promise.all([
      waitFor(
        alice.events,
        () => alice.frames.length === 1,
        'Alice receiving response',
      ),
      waitFor(
        bob.events,
        () => bob.frames.length === 1,
        'Bob receiving request',
      ),
    ]);
    assert.deepEqual(alice.frames[0].frame, response);
    assert.deepEqual(bob.frames[0].frame, request);
    assert.equal(alice.frames[0].peer.id, identities.bob.id);
    assert.equal(bob.frames[0].peer.id, identities.alice.id);
    assert.equal(alice.maximumActive(), 1);
    assert.equal(bob.maximumActive(), 1);
  },
);

test(
  'an unknown client certificate is closed before joining or delivering frames',
  { timeout: 20000 },
  async (t) => {
    const {
      alice: aliceId,
      bob: bobId,
      charlie: charlieId,
    } = await fixtures(t);
    const alice = await node(
      t,
      await configure(aliceId, [{ identity: bobId }]),
    );
    const observed = await proxy(t, alice.transport.address().port);
    const charlie = await node(
      t,
      await configure(
        charlieId,
        [{ identity: aliceId, port: observed.port }],
        null,
      ),
    );
    await waitFor(
      observed.events,
      () => observed.observations.closed > 0,
      'unknown client TLS refusal',
    );
    assert.ok(observed.observations.attempts > 0);
    assert.equal(alice.peers.length, 0);
    assert.equal(charlie.peers.length, 0);
    assert.equal(alice.frames.length, 0);
    assert.equal(charlie.frames.length, 0);
  },
);

test(
  'outbound connections reject a server certificate different from the configured peer',
  { timeout: 20000 },
  async (t) => {
    const {
      alice: aliceId,
      bob: bobId,
      charlie: charlieId,
    } = await fixtures(t);
    const alice = await node(
      t,
      await configure(aliceId, [{ identity: bobId }]),
    );
    const observed = await proxy(t, alice.transport.address().port);
    // The endpoint is Alice, while Bob explicitly pins Charlie's certificate.
    const bob = await node(
      t,
      await configure(
        bobId,
        [{ identity: charlieId, port: observed.port }],
        null,
      ),
    );
    await waitFor(
      observed.events,
      () => observed.observations.closed > 0,
      'wrong server certificate refusal',
    );
    assert.ok(observed.observations.attempts > 0);
    assert.equal(alice.peers.length, 0);
    assert.equal(bob.peers.length, 0);
    assert.equal(alice.frames.length, 0);
    assert.equal(bob.frames.length, 0);
  },
);

test(
  'mutually trusted certificates cannot join a different bridge network',
  { timeout: 20000 },
  async (t) => {
    const { alice: aliceId, bob: bobId } = await fixtures(t);
    const alice = await node(
      t,
      await configure(aliceId, [{ identity: bobId }]),
    );
    const observed = await proxy(t, alice.transport.address().port);
    const bob = await node(
      t,
      await configure(
        bobId,
        [{ identity: aliceId, port: observed.port }],
        null,
      ),
      OTHER_NETWORK,
    );
    await waitFor(
      observed.events,
      () => observed.observations.closed > 0,
      'mismatched network refusal',
    );
    assert.ok(observed.observations.attempts > 0);
    assert.equal(alice.peers.length, 0);
    assert.equal(bob.peers.length, 0);
    assert.equal(alice.frames.length, 0);
    assert.equal(bob.frames.length, 0);
  },
);

test(
  'closed peers reconnect and retain one active connection per identity',
  { timeout: 25000 },
  async (t) => {
    const { alice, bob, identities } = await establishedPair(t);
    for (let cycle = 1; cycle <= 2; cycle += 1) {
      const previousAlice = alice.current(identities.bob.id);
      const previousBob = bob.current(identities.alice.id);
      previousAlice.close();
      await Promise.all([
        waitFor(
          alice.events,
          () =>
            alice.closed.includes(previousAlice) &&
            Boolean(alice.current(identities.bob.id)) &&
            alice.current(identities.bob.id) !== previousAlice,
          `Alice reconnect cycle ${cycle}`,
        ),
        waitFor(
          bob.events,
          () =>
            bob.closed.includes(previousBob) &&
            Boolean(bob.current(identities.alice.id)) &&
            bob.current(identities.alice.id) !== previousBob,
          `Bob reconnect cycle ${cycle}`,
        ),
      ]);
      const frame = {
        type: 'checkpoint-test',
        sequence: cycle,
        reconnected: true,
      };
      bob.current(identities.alice.id).send(frame);
      await waitFor(
        alice.events,
        () => alice.frames.length === cycle,
        `frame after reconnect ${cycle}`,
      );
      assert.deepEqual(alice.frames[cycle - 1].frame, frame);
      assert.equal(alice.active.size, 1);
      assert.equal(bob.active.size, 1);
    }
    assert.equal(alice.maximumActive(), 1);
    assert.equal(bob.maximumActive(), 1);
  },
);

test(
  'simultaneous authenticated dials converge to one bidirectional connection',
  { timeout: 25000 },
  async (t) => {
    const { alice: aliceId, bob: bobId } = await fixtures(t);
    const [alicePort, bobPort] = await Promise.all([
      ephemeralPort(),
      ephemeralPort(),
    ]);
    const [toAlice, toBob] = await Promise.all([
      proxy(t, alicePort),
      proxy(t, bobPort),
    ]);
    const [aliceConfig, bobConfig] = await Promise.all([
      configure(aliceId, [{ identity: bobId, port: toBob.port }], {
        host: HOST,
        port: alicePort,
      }),
      configure(bobId, [{ identity: aliceId, port: toAlice.port }], {
        host: HOST,
        port: bobPort,
      }),
    ]);
    const [alice, bob] = await Promise.all([
      node(t, aliceConfig),
      node(t, bobConfig),
    ]);
    const events = new EventEmitter();
    const change = () => events.emit('change');
    for (const source of [
      alice.events,
      bob.events,
      toAlice.events,
      toBob.events,
    ])
      source.on('change', change);
    t.after(() => {
      for (const source of [
        alice.events,
        bob.events,
        toAlice.events,
        toBob.events,
      ])
        source.off('change', change);
    });
    await waitFor(
      events,
      () =>
        toAlice.observations.attempts > 0 &&
        toBob.observations.attempts > 0 &&
        toAlice.observations.closed + toBob.observations.closed > 0 &&
        alice.active.size === 1 &&
        bob.active.size === 1,
      'crossed dials converging',
    );
    const fromAlice = { type: 'checkpoint-test', crossedDial: 'alice' };
    const fromBob = { type: 'checkpoint-test', crossedDial: 'bob' };
    alice.current(bobId.id).send(fromAlice);
    bob.current(aliceId.id).send(fromBob);
    await waitFor(
      events,
      () => alice.frames.length === 1 && bob.frames.length === 1,
      'traffic after crossed dials',
    );
    assert.deepEqual(alice.frames[0].frame, fromBob);
    assert.deepEqual(bob.frames[0].frame, fromAlice);
    assert.equal(alice.maximumActive(), 1);
    assert.equal(bob.maximumActive(), 1);
  },
);
