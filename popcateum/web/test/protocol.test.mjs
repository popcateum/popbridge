import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AbiCoder,
  ZeroHash,
  keccak256,
  solidityPacked,
  zeroPadValue,
} from 'ethers';
import {
  decodeMessage,
  mailboxInterface,
  parseAmount,
  recipientAddress,
  routerInterface,
  validateConfig,
  verifyDispatch,
  verifyTransaction,
} from '../src/protocol.js';

const address = (n) => '0x' + n.repeat(40);
const from = address('1'),
  recipient = address('2');
const source = {
  key: 'pop',
  domain: 1213,
  router: { address: address('3') },
  mailbox: { address: address('4') },
};
const destination = {
  key: 'eth',
  domain: 1,
  router: { address: address('5') },
  mailbox: { address: address('6') },
};
const amount = 1250000000000000000n;
const body = AbiCoder.defaultAbiCoder().encode(
  ['uint8', 'bool', 'address', 'address', 'uint256', 'bool'],
  [1, false, from, recipient, amount, false],
);
const message = solidityPacked(
  ['uint8', 'uint32', 'uint32', 'bytes32', 'uint32', 'bytes32', 'bytes'],
  [
    3,
    0,
    1213,
    zeroPadValue(source.router.address, 32),
    1,
    zeroPadValue(destination.router.address, 32),
    body,
  ],
);
const messageId = keccak256(message);
const record = {
  from,
  to: source.router.address,
  data: '0x1234',
  value: amount.toString(),
  hash: messageId,
  transfer: {
    amount: amount.toString(),
    recipient,
    wrapped: false,
    sponsored: false,
  },
};
const dispatch = mailboxInterface.encodeEventLog('Dispatch', [
  source.router.address,
  1,
  zeroPadValue(destination.router.address, 32),
  message,
]);
const transfer = routerInterface.encodeEventLog('BridgeTransfer', [
  messageId,
  from,
  recipient,
  amount,
  false,
  false,
  ZeroHash,
  0,
]);
const receipt = {
  status: 1,
  logs: [
    { address: source.mailbox.address, ...dispatch },
    { address: source.router.address, ...transfer },
  ],
};

test('parses exact 18 decimal amounts and rejects ambiguous input', () => {
  assert.equal(parseAmount('1.000000000000000001'), 1000000000000000001n);
  for (const value of [
    '0',
    '-1',
    '1e18',
    '1.0000000000000000001',
    'NaN',
    ' 1',
    '01',
  ])
    assert.throws(() => parseAmount(value));
  assert.throws(() => recipientAddress('0x' + '0'.repeat(40)));
});
test('decodes Hyperlane envelope and binds source/destination/body', () => {
  assert.equal(decodeMessage(message).amount, amount);
  assert.equal(decodeMessage(message).recipient, recipient);
  assert.deepEqual(
    verifyDispatch(receipt, record, source, destination, {
      message,
      messageId,
    }),
    { message, messageId },
  );
});
test('rejects substituted API messages and altered recipient, amount, or relay preference', () => {
  assert.throws(() =>
    verifyDispatch(receipt, record, source, destination, {
      message: message + '00',
      messageId,
    }),
  );
  for (const change of [
    { recipient: from },
    { amount: '1' },
    { sponsored: true },
    { wrapped: true },
  ])
    assert.throws(() =>
      verifyDispatch(
        receipt,
        { ...record, transfer: { ...record.transfer, ...change } },
        source,
        destination,
        {},
      ),
    );
});
test('rejects wrong peer and duplicate source bridge events', () => {
  assert.throws(() =>
    verifyDispatch(receipt, record, source, { ...destination, domain: 2 }, {}),
  );
  assert.throws(() =>
    verifyDispatch(
      { ...receipt, logs: [...receipt.logs, receipt.logs[1]] },
      record,
      source,
      destination,
      {},
    ),
  );
});
test('transaction recovery rejects unrelated transaction and stale canonical receipt', async () => {
  const tx = { from, to: record.to, data: record.data, value: amount };
  const provider = {
    getTransaction: async () => tx,
    getTransactionReceipt: async () => ({
      status: 1,
      blockNumber: 7,
      blockHash: messageId,
    }),
    getBlock: async () => ({ hash: messageId }),
  };
  assert.equal((await verifyTransaction(provider, record)).status, 1);
  await assert.rejects(
    verifyTransaction(
      { ...provider, getTransaction: async () => ({ ...tx, value: 1n }) },
      record,
    ),
  );
  await assert.rejects(
    verifyTransaction(
      { ...provider, getBlock: async () => ({ hash: ZeroHash }) },
      record,
    ),
  );
});
test('local manifest rejects public-chain IDs and non-loopback endpoints', () => {
  const ref = { address: source.router.address, codeHash: messageId };
  const networks = [
    {
      key: 'pop',
      name: 'Pop local',
      chainId: 31337,
      domain: 1213,
      rpcUrl: 'http://127.0.0.1:8545',
      genesisHash: messageId,
      nativeSymbol: 'POP',
      wrappedSymbol: 'bETH',
      sponsorEnabled: true,
      router: ref,
      mailbox: ref,
      wrapped: ref,
    },
    {
      key: 'eth',
      name: 'ETH local',
      chainId: 31338,
      domain: 1,
      rpcUrl: 'http://127.0.0.1:8546',
      genesisHash: messageId,
      nativeSymbol: 'ETH',
      wrappedSymbol: 'bPOP',
      sponsorEnabled: true,
      router: ref,
      mailbox: ref,
      wrapped: ref,
    },
  ];
  assert.equal(validateConfig({ mode: 'local', networks }).mode, 'local');
  assert.throws(() =>
    validateConfig({
      mode: 'local',
      networks: [{ ...networks[0], chainId: 1213 }, networks[1]],
    }),
  );
  assert.throws(() =>
    validateConfig({
      mode: 'local',
      networks: [
        { ...networks[0], rpcUrl: 'https://rpc.example' },
        networks[1],
      ],
    }),
  );
});
