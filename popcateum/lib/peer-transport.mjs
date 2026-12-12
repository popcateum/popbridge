import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer } from 'node:tls';

const protocol = 'popbridge-checkpoints/1';
const maxFrame = 16 * 1024;
const maxQueue = 512 * 1024;
const handshakeMs = 8000;

// Authenticate both TLS certificates and agree on a deployment before exchanging checkpoints.
export async function startTransport({
  identity,
  networkId,
  onPeer,
  onFrame,
  onClose,
}) {
  assert(
    /^0x[0-9a-f]{64}$/.test(networkId),
    'Expected a deployment identifier',
  );
  const config = {
    key: identity.key,
    cert: identity.cert,
    minVersion: 'TLSv1.3',
    rejectUnauthorized: true,
    ALPNProtocols: [protocol],
  };
  const trusted = new Map(identity.peers.map((peer) => [peer.id, peer]));
  const active = new Map();
  const sockets = new Set();
  const dialing = new Map();
  let stopped = false,
    server,
    timer;
  const track = (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  };
  function retire(peer) {
    if (active.get(peer.id) !== peer) return;
    active.delete(peer.id);
    onClose?.(peer);
  }
  function secure(socket, expected) {
    const id = socket.getPeerX509Certificate()?.fingerprint256;
    if (
      stopped ||
      !socket.authorized ||
      !trusted.has(id) ||
      (expected && id !== expected.id) ||
      socket.alpnProtocol !== protocol
    ) {
      socket.destroy();
      return;
    }
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 15000);
    let partial = Buffer.alloc(0);
    let greeted = false;
    const peer = {
      id,
      outbound: Boolean(expected),
      lastSeen: Date.now(),
      lastPing: Date.now(),
      credit: 256,
      refill: Date.now(),
      close: () => socket.destroy(),
      send(frame) {
        if (socket.destroyed || stopped) return false;
        const data = Buffer.from(JSON.stringify(frame) + '\n');
        if (
          data.length > maxFrame ||
          socket.writableLength + data.length > maxQueue
        ) {
          socket.destroy();
          return false;
        }
        socket.write(data);
        return true;
      },
    };
    socket.once('close', () => retire(peer));
    socket.on('error', () => socket.destroy());
    const deadline = setTimeout(() => socket.destroy(), handshakeMs);
    socket.once('close', () => clearTimeout(deadline));
    function receive(frame, bytes) {
      assert(frame && typeof frame === 'object' && !Array.isArray(frame));
      const now = Date.now();
      // A token bucket limits both frame count and bytes per connection.
      peer.credit =
        Math.min(256, peer.credit + Math.max(0, now - peer.refill) * 0.064) -
        Math.ceil(bytes / 1024);
      peer.refill = now;
      assert(peer.credit >= 0, 'Peer traffic limit');
      peer.lastSeen = now;
      if (!greeted) {
        assert(
          frame.type === 'hello' && frame.networkId === networkId,
          'Incompatible peer',
        );
        const old = active.get(id);
        if (old) {
          // In a crossed dial, both ends keep the same physical socket.
          const preferOutbound = identity.id < id;
          if (old.outbound === preferOutbound || old.outbound === peer.outbound)
            return socket.destroy();
          retire(old);
          old.close();
        }
        greeted = true;
        clearTimeout(deadline);
        active.set(id, peer);
        onPeer?.(peer);
        return;
      }
      if (active.get(id) !== peer) return socket.destroy();
      if (frame.type === 'ping') peer.send({ type: 'pong' });
      else if (frame.type !== 'pong') onFrame(peer, frame);
    }
    socket.on('data', (chunk) => {
      try {
        let start = 0;
        while (start < chunk.length && !socket.destroyed) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end < 0 ? chunk.length : end);
          assert(
            partial.length + part.length < maxFrame,
            'Peer frame too long',
          );
          partial = partial.length ? Buffer.concat([partial, part]) : part;
          if (end < 0) return;
          receive(JSON.parse(partial.toString('utf8')), partial.length + 1);
          partial = Buffer.alloc(0);
          start = end + 1;
        }
      } catch (error) {
        console.warn(
          'P2P frame rejected',
          id.slice(0, 14),
          error.code ?? error.name,
        );
        socket.destroy();
      }
    });
    peer.send({ type: 'hello', networkId });
  }

  function dial(target, state) {
    state.connecting = true;
    const socket = connect({
      ...config,
      host: target.host,
      port: target.port,
      ca: [target.cert],
      checkServerIdentity: (_host, cert) =>
        cert.fingerprint256 === target.id
          ? undefined
          : new Error('Unrecognized peer certificate'),
    });
    track(socket);
    const deadline = setTimeout(() => socket.destroy(), handshakeMs);
    socket.once('secureConnect', () => {
      clearTimeout(deadline);
      secure(socket, target);
    });
    socket.on('error', (error) => {
      if (!stopped && !state.attempts)
        console.warn(
          'P2P dial failed',
          target.id.slice(0, 14),
          error.code ?? error.name,
        );
      socket.destroy();
    });
    socket.once('close', () => {
      clearTimeout(deadline);
      state.connecting = false;
      const backoff = Math.min(30000, 500 * 2 ** Math.min(state.attempts++, 6));
      state.next = Date.now() + backoff + Math.random() * backoff * 0.25;
    });
  }
  function upkeep() {
    const now = Date.now();
    for (const peer of active.values()) {
      if (now - peer.lastSeen > 45000) peer.close();
      else if (now - peer.lastPing >= 15000) {
        peer.send({ type: 'ping' });
        peer.lastPing = now;
      }
    }
    for (const [target, state] of dialing) {
      if (active.has(target.id)) {
        state.attempts = 0;
        continue;
      }
      if (!state.connecting && now >= state.next) dial(target, state);
    }
  }
  async function close() {
    stopped = true;
    clearInterval(timer);
    for (const peer of active.values()) retire(peer);
    for (const socket of sockets) socket.destroy();
    if (server?.listening)
      await new Promise((resolve) => server.close(resolve));
  }
  try {
    if (identity.listen) {
      server = createServer(
        {
          ...config,
          requestCert: true,
          ca: identity.peers.map((peer) => peer.cert),
          handshakeTimeout: handshakeMs,
        },
        (socket) => secure(socket),
      );
      server.maxConnections = identity.peers.length * 2 + 8;
      server.on('connection', track);
      server.on('tlsClientError', (_error, socket) => socket.destroy());
      server.listen(identity.listen.port, identity.listen.host);
      await once(server, 'listening');
      server.on('error', (error) =>
        console.error('P2P listener error', error.code ?? error.name),
      );
    }
    for (const target of trusted.values()) {
      if (target.host)
        dialing.set(target, { attempts: 0, next: 0, connecting: false });
    }
    upkeep();
    timer = setInterval(upkeep, 500);
    return { close, address: () => server?.address() ?? null };
  } catch (error) {
    await close();
    throw error;
  }
}
