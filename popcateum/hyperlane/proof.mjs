import assert from 'node:assert/strict';
import {
  Contract,
  Interface,
  concat,
  dataSlice,
  isHexString,
  keccak256,
  toBeHex,
} from 'ethers';
import { mailboxAbi } from '../lib/proofs.mjs';
import { pad, providerFor, preflight } from './config.mjs';
import { getCheckpoint } from './checkpoints.mjs';

const mailbox = new Interface(mailboxAbi);
const hook = new Interface([
  'event InsertedIntoTree(bytes32 messageId,uint32 index)',
]);

function events(receipt, address, abi, name) {
  return receipt.logs
    .filter(
      (log) =>
        log.address === address &&
        log.topics[0] === abi.getEvent(name).topicHash,
    )
    .map((log) => abi.parseLog(log).args);
}

// Produce unsigned calldata only. The destination Mailbox must accept it at the current head.
export async function claim(config, origin, tx, id) {
  assert(
    isHexString(tx, 32) && (id === undefined || isHexString(id, 32)),
    'Invalid tx or message ID',
  );
  const src = config.chains.get(origin);
  const provider = providerFor(src);
  let target;
  try {
    const receipt = await provider.getTransactionReceipt(tx);
    assert(
      receipt?.status === 1 &&
        receipt.blockNumber >= src.startBlock &&
        receipt.blockNumber + src.reorgPeriod <=
          (await provider.getBlockNumber()) &&
        (await provider.getBlock(receipt.blockNumber)).hash ===
          receipt.blockHash,
      'Expected finalized source receipt',
    );
    const ds = events(receipt, src.mailbox, mailbox, 'Dispatch').filter(
      (d) => !id || keccak256(d.message) === id.toLowerCase(),
    );
    assert.equal(
      ds.length,
      1,
      'Expected one Dispatch, specify --id for batched messages',
    );
    const [d] = ds;
    const messageId = keccak256(d.message);
    const route = config.routes.find(
      (r) =>
        r.origin === origin &&
        r.sender === d.sender &&
        pad(r.recipient) === d.recipient &&
        BigInt(config.chains.get(r.destination).domainId) === d.destination,
    );
    assert(route, 'Unregistered route');
    const dst = config.chains.get(route.destination);
    await preflight(config, [origin, dst.name]);
    assert.equal(
      BigInt(dataSlice(d.message, 5, 9)),
      BigInt(src.domainId),
      'Wrong origin',
    );
    const entries = events(
      receipt,
      src.merkleTreeHook,
      hook,
      'InsertedIntoTree',
    ).filter((e) => e.messageId === messageId);
    assert.equal(entries.length, 1, 'Expected a single Merkle insertion');
    const position = Number(entries[0].index);
    const groups = new Map();
    for (const signer of src.validators) {
      const item = getCheckpoint(config.state, src, signer, position);
      if (!item || item.messageId !== messageId) continue;
      if (!groups.has(item.root)) groups.set(item.root, []);
      groups.get(item.root).push(item.signature);
    }
    const quorums = [...groups].filter(
      ([, sigs]) => sigs.length >= src.threshold,
    );
    assert.equal(quorums.length, 1, 'Expected a unique checkpoint quorum');
    const [[root, signatures]] = quorums;
    const metadata = concat([
      pad(src.merkleTreeHook),
      root,
      toBeHex(position, 4),
      ...signatures.slice(0, src.threshold),
    ]);
    target = providerFor(dst);
    const contract = new Contract(dst.mailbox, mailbox, target);
    assert(!(await contract.delivered(messageId)), 'Message already delivered');
    await contract.process.staticCall(metadata, d.message);
    return {
      messageId,
      chainId: dst.chainId,
      to: dst.mailbox,
      data: mailbox.encodeFunctionData('process', [metadata, d.message]),
      value: '0x0',
    };
  } finally {
    provider.destroy();
    target?.destroy();
  }
}
