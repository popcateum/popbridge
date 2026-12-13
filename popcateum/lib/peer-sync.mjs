import assert from 'node:assert/strict';
import { startTransport } from './peer-transport.mjs';

const pageSize = 8;
const validId = (value) =>
  typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);

// Gossip new signatures, then repair missed broadcasts using a rotating page
// of messages independently observed by this node that still lack a quorum.
export function checkpointSync(archive) {
  const connected = new Set();
  const outgoing = new Set();
  const unsubscribe = archive.subscribe((id) => {
    // Bound the live queue; backfill handles overflow and indexer lag.
    if (outgoing.size < 2048) outgoing.add(id);
  });
  function publish(peer, id) {
    const signatures = archive.signatures(id);
    if (signatures.length) peer.send({ type: 'signatures', id, signatures });
  }
  function ask(peer) {
    const rows = archive.missing(peer.after, pageSize);
    peer.after = rows.length === pageSize ? rows.at(-1).seq : 0;
    if (rows.length)
      peer.send({ type: 'want', ids: rows.map((row) => row.id) });
  }
  function onPeer(peer) {
    peer.after = 0;
    connected.add(peer);
    ask(peer);
  }
  function onFrame(peer, frame) {
    if (frame.type === 'want') {
      assert(
        Array.isArray(frame.ids) &&
          frame.ids.length > 0 &&
          frame.ids.length <= pageSize &&
          frame.ids.every(validId),
        'Invalid request',
      );
      for (const id of new Set(frame.ids)) publish(peer, id);
      return;
    }
    assert(
      frame.type === 'signatures' && validId(frame.id),
      'Unsupported checkpoint frame',
    );
    assert(
      Array.isArray(frame.signatures) &&
        frame.signatures.length > 0 &&
        frame.signatures.length <= 32,
      'Invalid batch',
    );
    archive.accept(frame.id, frame.signatures);
  }
  let round = 0;
  function flush() {
    let count = 0;
    for (const id of outgoing) {
      outgoing.delete(id);
      for (const peer of connected) publish(peer, id);
      if (++count === 3) break;
    }
    if (++round % 4 === 0) for (const peer of connected) ask(peer);
  }
  return {
    onPeer,
    onFrame,
    onClose: (peer) => connected.delete(peer),
    flush,
    unsubscribe,
  };
}

export async function startSync(identity, archive) {
  const sync = checkpointSync(archive);
  const transport = await startTransport({
    identity,
    networkId: archive.networkId,
    onPeer(peer) {
      sync.onPeer(peer);
      console.log('P2P connected', peer.id);
    },
    onClose(peer) {
      sync.onClose(peer);
      console.log('P2P disconnected', peer.id);
    },
    onFrame: sync.onFrame,
  });
  const address = transport.address();
  if (address)
    console.log(
      'PopBridge P2P listening ' + address.address + ':' + address.port,
    );
  console.log(
    'PopBridge P2P deployment',
    archive.networkId,
    'node',
    identity.id,
  );
  const timer = setInterval(() => {
    try {
      sync.flush();
    } catch (error) {
      console.error('Checkpoint sync delayed', error.code ?? error.name);
    }
  }, 500);
  return async () => {
    clearInterval(timer);
    sync.unsubscribe();
    await transport.close();
  };
}
