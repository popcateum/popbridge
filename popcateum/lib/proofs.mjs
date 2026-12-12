import assert from 'node:assert/strict';
import {
  AbiCoder,
  Contract,
  Interface,
  concat,
  dataSlice,
  getAddress,
  getBytes,
  keccak256,
  solidityPacked,
  solidityPackedKeccak256,
  verifyMessage,
  zeroPadValue,
} from 'ethers';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export const mailboxAbi = [
  'event Dispatch(address indexed sender,uint32 indexed destination,bytes32 indexed recipient,bytes message)',
  'event DispatchId(bytes32 indexed messageId)',
  'event ProcessId(bytes32 indexed messageId)',
  'function delivered(bytes32) view returns(bool)',
  'function processedAt(bytes32) view returns(uint48)',
  'function process(bytes,bytes) payable',
  'function requiredHook() view returns(address)',
  'function localDomain() view returns(uint32)',
];
const mailboxEvents = new Interface(mailboxAbi);
const hookEvents = new Interface([
  'event InsertedIntoTree(bytes32 messageId,uint32 index)',
]);
export const transferEvents = new Interface([
  'event BridgeTransfer(bytes32 indexed messageId,address indexed sender,address indexed recipient,uint256 amount,bool wrapped,bool sponsored,bytes32 checkpointRoot,uint32 checkpointIndex)',
]);
const pad = (address) => zeroPadValue(address, 32).toLowerCase();

export async function verifyChain(net) {
  const { provider, config: c } = net;
  assert.equal(
    BigInt(await provider.send('eth_chainId', [])),
    BigInt(c.chainId),
    'Wrong chain ID',
  );
  assert.equal(
    (await provider.getBlock(0))?.hash,
    c.genesisHash,
    'Wrong genesis',
  );
  for (const ref of [c.router, c.mailbox, c.hook, c.wrapped, c.ism]) {
    const code = await provider.getCode(ref.address);
    assert(
      code !== '0x' && keccak256(code) === ref.codeHash,
      'Missing or unexpected contract bytecode',
    );
  }
  const mailbox = new Contract(c.mailbox.address, mailboxAbi, provider);
  assert.equal(
    await mailbox.localDomain(),
    BigInt(c.domain),
    'Hyperlane domain mismatch',
  );
  assert.equal(
    await mailbox.requiredHook(),
    getAddress(c.hook.address),
    'Wrong Merkle hook',
  );
}

export async function finalizedHeight(net) {
  // Only an owned ephemeral Anvil can opt out of consensus finality.
  if (net.local === true && [31337, 31338].includes(net.config.chainId))
    return net.provider.getBlockNumber();
  const finalized = await net.provider.getBlock('finalized');
  assert(
    finalized?.hash && Number.isSafeInteger(finalized.number),
    'No finalized head',
  );
  return finalized.number;
}

function one(receipt, ref, iface, name, match = () => true) {
  const topic = iface.getEvent(name).topicHash;
  const logs = receipt.logs.filter(
    (l) =>
      getAddress(l.address) === getAddress(ref.address) &&
      l.topics[0] === topic,
  );
  const entries = logs
    .map((l) => {
      assert(
        !l.removed &&
          l.blockHash === receipt.blockHash &&
          l.transactionHash === receipt.hash &&
          l.blockNumber === receipt.blockNumber,
        'Inconsistent receipt log',
      );
      return iface.parseLog(l).args;
    })
    .filter(match);
  assert.equal(entries.length, 1, 'Expected a unique ' + name);
  return entries[0];
}

// Match the fork's solidity/contracts/libs/CheckpointLib.sol exactly, before EIP-191 personal signing.
export function checkpointData(item) {
  const domainHash = solidityPackedKeccak256(
    ['uint32', 'bytes32', 'string'],
    [item.origin, item.hook, 'HYPERLANE'],
  );
  return getBytes(
    solidityPackedKeccak256(
      ['bytes32', 'bytes32', 'uint32', 'bytes32'],
      [domainHash, item.root, item.index, item.messageId],
    ),
  );
}

export async function observe(net, dest, hash, head, expectedId) {
  const { provider, config: src } = net;
  const dst = dest.config;
  const receipt = await provider.getTransactionReceipt(hash);
  assert(
    receipt?.hash === hash &&
      receipt.status === 1 &&
      receipt.blockNumber <= head,
    'Transfer not finalized',
  );
  assert.equal(
    (await provider.getBlock(receipt.blockNumber))?.hash,
    receipt.blockHash,
    'Noncanonical receipt',
  );
  const b = one(
    receipt,
    src.router,
    transferEvents,
    'BridgeTransfer',
    (e) => !expectedId || e.messageId === expectedId,
  );
  const id = b.messageId;
  const d = one(
    receipt,
    src.mailbox,
    mailboxEvents,
    'Dispatch',
    (e) => keccak256(e.message) === id,
  );
  one(
    receipt,
    src.mailbox,
    mailboxEvents,
    'DispatchId',
    (e) => e.messageId === id,
  );
  one(
    receipt,
    src.hook,
    hookEvents,
    'InsertedIntoTree',
    (e) => e.messageId === id && e.index === b.checkpointIndex,
  );
  assert.equal(d.sender, src.router.address);
  assert.equal(d.destination, BigInt(dst.domain));
  assert.equal(d.recipient, pad(dst.router.address));
  const body = AbiCoder.defaultAbiCoder().encode(
    ['uint8', 'bool', 'address', 'address', 'uint256', 'bool'],
    [1, b.wrapped, b.sender, b.recipient, b.amount, b.sponsored],
  );
  const expected = solidityPacked(
    ['uint8', 'bytes4', 'uint32', 'bytes32', 'uint32', 'bytes32', 'bytes'],
    [
      3,
      dataSlice(d.message, 1, 5),
      src.domain,
      pad(src.router.address),
      dst.domain,
      pad(dst.router.address),
      body,
    ],
  );
  assert.equal(d.message, expected, 'Unexpected Hyperlane message');
  return {
    source: src.key,
    origin: src.domain,
    transactionHash: hash,
    blockHash: receipt.blockHash,
    blockNumber: receipt.blockNumber,
    hook: pad(src.hook.address),
    root: b.checkpointRoot,
    index: Number(b.checkpointIndex),
    messageId: id,
    message: d.message,
    sender: b.sender,
    recipient: b.recipient,
    amount: String(b.amount),
    wrapped: b.wrapped,
    sponsored: b.sponsored,
  };
}

export async function attest(item, wallet, dir) {
  const signature = await wallet.signMessage(checkpointData(item));
  const folder = join(dir, wallet.address.toLowerCase());
  await mkdir(folder, { recursive: true });
  const path = join(folder, item.messageId + '.sig');
  const temp = path + '.' + randomUUID();
  await writeFile(temp, signature + '\n', { flag: 'wx' });
  await rename(temp, path);
}

export async function metadataFor(item, config, dir) {
  return collectMetadata(item, config, async (validator) => {
    const file = join(dir, validator.toLowerCase(), item.messageId + '.sig');
    try {
      return (await readFile(file, 'utf8')).trim();
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  });
}

export async function collectMetadata(item, config, getSignature) {
  const signatures = [];
  for (const validator of config.validators) {
    const sig = await getSignature(validator);
    if (sig === undefined) continue;
    try {
      if (
        /^0x[0-9a-f]{130}$/i.test(sig) &&
        verifyMessage(checkpointData(item), sig) === getAddress(validator)
      )
        signatures.push(sig);
      else
        console.warn('Rejected unrelated signature', item.messageId, validator);
    } catch {
      console.warn('Malformed checkpoint signature', item.messageId, validator);
    }
    if (signatures.length === config.threshold)
      return concat([
        item.hook,
        item.root,
        solidityPacked(['uint32'], [item.index]),
        ...signatures,
      ]);
  }
  return null;
}

export async function deliveredHash(net, id) {
  const mailbox = new Contract(
    net.config.mailbox.address,
    mailboxAbi,
    net.provider,
  );
  const height = Number(await mailbox.processedAt(id));
  if (!height) return null;
  const logs = await mailbox.queryFilter(
    mailbox.filters.ProcessId(id),
    height,
    height,
  );
  assert.equal(logs.length, 1, 'Unexpected ProcessId count');
  const receipt = await net.provider.getTransactionReceipt(
    logs[0].transactionHash,
  );
  assert(
    receipt?.status === 1 &&
      receipt.blockHash === logs[0].blockHash &&
      (await net.provider.getBlock(height))?.hash === receipt.blockHash,
    'Missing canonical delivery',
  );
  return receipt.hash;
}
