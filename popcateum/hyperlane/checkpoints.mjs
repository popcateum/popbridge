import { log } from 'node:console';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Signature, verifyMessage, toBeHex, isHexString } from 'ethers';
import { checkpointData } from '../lib/proofs.mjs';
import { startTransport } from '../lib/peer-transport.mjs';
import { checkpointDir, pad } from './config.mjs';

function atomic(path, value) {
  const temp = path + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
  renameSync(temp, path);
}

function read(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function index(value) {
  assert(
    Number.isInteger(value) && value >= 0 && value < 0x100000000,
    'Invalid checkpoint index',
  );
  return value;
}

// Transport only the signed fields. Reconstruct Rust SignedType locally so peers
// cannot smuggle a second, unverified signature in the JSON representation.
export function verify(chain, signer, position, item) {
  const { root, messageId, signature } = item;
  assert(
    isHexString(root, 32) && isHexString(messageId, 32),
    'Invalid checkpoint hash',
  );
  assert(
    typeof signature === 'string' && /^0x[0-9a-f]{128}1[bc]$/.test(signature),
    'Invalid checkpoint signature',
  );
  const data = {
    origin: chain.domainId,
    hook: pad(chain.merkleTreeHook),
    root,
    index: index(position),
    messageId,
  };
  assert.equal(
    verifyMessage(checkpointData(data), signature),
    signer,
    'Invalid checkpoint signer',
  );
  const { r, s, v } = Signature.from(signature);
  return {
    value: {
      checkpoint: {
        merkle_tree_hook_address: data.hook,
        mailbox_domain: data.origin,
        root,
        index: position,
      },
      message_id: messageId,
    },
    signature: { r, s, v },
    serialized_signature: signature,
  };
}

export function getCheckpoint(state, chain, signer, position) {
  const dir = join(state, checkpointDir(chain, signer));
  assert(
    !existsSync(join(dir, 'reorg_flag.json')),
    'Validator has a reorg flag',
  );
  const raw = read(join(dir, `${index(position)}_with_id.json`));
  if (!raw) return;
  const { checkpoint: cp, message_id: messageId } = raw.value;
  assert(
    cp.index === position &&
      cp.mailbox_domain === chain.domainId &&
      cp.merkle_tree_hook_address === pad(chain.merkleTreeHook),
    'Mismatched checkpoint domain',
  );
  const { r, s, v } = raw.signature;
  const signature = Signature.from({
    r: toBeHex(r, 32),
    s: toBeHex(s, 32),
    v,
  }).serialized;
  assert.equal(
    signature,
    raw.serialized_signature,
    'Inconsistent checkpoint signature',
  );
  const item = { root: cp.root, messageId, signature };
  verify(chain, signer, position, item);
  return item;
}

// One ordered feed per (domain, signer). Local validator output is read-only
// to the network. Remote feeds are replayed from zero and survive restarts.
export function feedsFor(config, agents) {
  const local = new Set(
    agents
      .filter((a) => a.kind === 'validator')
      .map((a) => a.settings.checkpointSyncer.path),
  );
  const feeds = new Map();
  for (const chain of config.chains.values()) {
    for (const signer of chain.validators) {
      const key = checkpointDir(chain, signer);
      const dir = join(config.state, key);
      const isLocal = local.has(key);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const frontier = join(dir, 'index.json');
      const latest = read(frontier);
      if (latest !== undefined) {
        assert(
          getCheckpoint(config.state, chain, signer, index(latest)),
          'Missing latest checkpoint',
        );
      }
      let next = latest === undefined ? 0 : latest + 1;
      feeds.set(key, {
        isLocal,
        next: () => next,
        get(position) {
          const last = read(frontier);
          if (last === undefined || index(position) > index(last)) return;
          return getCheckpoint(config.state, chain, signer, position);
        },
        append(position, item) {
          assert(!isLocal, 'Cannot overwrite local checkpoints');
          if (index(position) < next) return;
          assert.equal(position, next, 'Checkpoint gap');
          const record = verify(chain, signer, position, item);
          const old = getCheckpoint(config.state, chain, signer, position);
          if (old)
            assert.deepEqual(
              old,
              item,
              'Conflicting checkpoint after interrupted write',
            );
          else atomic(join(dir, `${position}_with_id.json`), record);
          atomic(frontier, position);
          next++;
        },
      });
    }
  }
  return feeds;
}

const batch = 8;

export async function startPeers(identity, config, agents) {
  const feeds = feedsFor(config, agents);
  const replicas = [...feeds].filter(([, feed]) => !feed.isLocal);
  const peers = new Set();
  const transport = await startTransport({
    identity,
    networkId: config.networkId,
    onPeer(peer) {
      peer.cursor = 0;
      peers.add(peer);
      log('PopBridge peer connected', peer.id);
    },
    onClose: (peer) => peers.delete(peer),
    onFrame(peer, frame) {
      const feed = feeds.get(frame.feed);
      assert(feed, 'Unknown checkpoint feed');
      const from = index(frame.from);
      if (frame.type === 'read') {
        const items = [];
        while (items.length < batch) {
          const item = feed.get(from + items.length);
          if (!item) break;
          items.push(item);
        }
        if (items.length)
          peer.send({ type: 'batch', feed: frame.feed, from, items });
        return;
      }
      assert(
        frame.type === 'batch' &&
          Array.isArray(frame.items) &&
          frame.items.length > 0 &&
          frame.items.length <= batch,
        'Invalid checkpoint batch',
      );
      for (const [offset, item] of frame.items.entries())
        feed.append(from + offset, item);
    },
  });
  // Bounded pulls also repair gaps after disconnects and permit multi-hop sync.
  const timer = setInterval(() => {
    for (const peer of peers) {
      for (let i = 0; i < Math.min(3, replicas.length); i++) {
        const [feed, source] = replicas[peer.cursor++ % replicas.length];
        peer.send({ type: 'read', feed, from: source.next() });
      }
    }
  }, 500);
  return async () => {
    clearInterval(timer);
    await transport.close();
  };
}
