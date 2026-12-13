import assert from 'node:assert/strict';
import { Contract } from 'ethers';
import { encodePacked, pad, parseAbi, zeroAddress } from 'viem';
import { providerFor } from '../../hyperlane/config.mjs';
import { dispatchChecker } from '../../hyperlane/hooks.mjs';

const view = parseAbi([
  'function owner() view returns (address)',
  'function mailbox() view returns (address)',
  'function localDomain() view returns (uint32)',
  'function getProxyImplementation(address) view returns (address)',
  'function getProxyAdmin(address) view returns (address)',
  'function defaultHook() view returns (address)',
  'function defaultIsm() view returns (address)',
  'function requiredHook() view returns (address)',
  'function module(uint32) view returns (address)',
  'function moduleType() view returns (uint8)',
  'function validatorsAndThreshold(bytes) view returns (address[], uint8)',
  'function MAX_PROTOCOL_FEE() view returns (uint256)',
  'function protocolFee() view returns (uint256)',
  'function beneficiary() view returns (address)',
  'function quoteDispatch(uint32,bytes32,bytes,bytes,address) view returns (uint256)',
  'function quoteTransferRemote(uint32,bytes32,uint256) view returns ((address token,uint256 amount)[])',
  'function interchainSecurityModule() view returns (address)',
  'function token() view returns (address)',
  'function hook() view returns (address)',
  'function scaleNumerator() view returns (uint256)',
  'function scaleDenominator() view returns (uint256)',
  'function feeRecipient() view returns (address)',
  'function feeHook() view returns (address)',
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function routers(uint32) view returns (bytes32)',
  'function domains() view returns (uint32[])',
]);

export const read = (c, address, functionName, args = [], abi = view) =>
  c.client.readContract({ abi, address, functionName, args });

async function expect(c, address, expected) {
  for (const [field, value] of Object.entries(expected))
    assert.deepEqual(
      await read(c, address, field),
      value,
      c.name + ' ' + address + ' ' + field + ' mismatch',
    );
}

async function code(c, address) {
  const bytecode = await c.client.getCode({ address });
  assert(
    bytecode && bytecode !== '0x',
    'Missing contract on ' + c.name + ' at ' + address,
  );
}

async function proxy(c, proxy, implementation) {
  await code(c, implementation);
  assert.equal(
    await read(c, c.proxyAdmin, 'getProxyAdmin', [proxy]),
    c.proxyAdmin,
    'Wrong proxy admin',
  );
  assert.equal(
    await read(c, c.proxyAdmin, 'getProxyImplementation', [proxy]),
    implementation,
    'Wrong implementation',
  );
}

// Validate the shared Ethereum core and destination-specific hook graph before spending gas.
export async function inspectMailbox(c, remote) {
  await expect(c, c.mailbox, { localDomain: c.domainId });
  for (const addr of [c.merkleTreeHook, c.validatorAnnounce])
    await expect(c, addr, { mailbox: c.mailbox });
  if (c.interchainGasPaymaster) await code(c, c.interchainGasPaymaster);
  assert(
    (await c.client.getBlockNumber()) >= BigInt(c.startBlock),
    'Mailbox start block ahead of head',
  );
  const provider = providerFor(c);
  try {
    const mailbox = new Contract(
      c.mailbox,
      [
        'function defaultHook() view returns(address)',
        'function requiredHook() view returns(address)',
      ],
      provider,
    );
    const dispatch = await dispatchChecker(c, mailbox);
    await dispatch(remote.domainId, zeroAddress);
  } finally {
    provider.destroy();
  }
  const metadata = encodePacked(
    ['uint16', 'uint256', 'uint256', 'address'],
    [1, 0n, 0n, c.owner],
  );
  return read(c, c.mailbox, 'quoteDispatch', [
    remote.domainId,
    pad(remote.owner),
    pad(remote.owner, { size: 64 }),
    metadata,
    zeroAddress,
  ]);
}

async function outputs(c, tx, artifact, fields) {
  for (const key of fields) {
    const address = await read(c, tx.address, key, [], artifact.abi);
    await code(c, address);
    c[key] = address;
  }
}

export async function inspectCore(c, remote, tx) {
  const pop = c.name === 'popcateum';
  await outputs(c, tx, c.core, [
    'proxyAdmin',
    'ism',
    ...(pop
      ? [
          'mailbox',
          'mailboxImplementation',
          'merkleTreeHook',
          'validatorAnnounce',
          'defaultIsm',
          'protocolFee',
        ]
      : []),
  ]);
  assert.equal(await read(c, tx.address, 'mailbox', [], c.core.abi), c.mailbox);
  assert.equal(await read(c, tx.address, 'domain', [], c.core.abi), c.domainId);
  await expect(c, c.proxyAdmin, { owner: c.owner });
  await expect(c, c.ism, { owner: c.owner, moduleType: 5 });
  assert.deepEqual(
    await read(c, c.ism, 'validatorsAndThreshold', ['0x']),
    [remote.validators, remote.threshold],
    'Wrong remote committee',
  );
  if (pop) {
    c.startBlock = tx.blockNumber;
    await proxy(c, c.mailbox, c.mailboxImplementation);
    await expect(c, c.mailbox, {
      owner: c.owner,
      defaultIsm: c.defaultIsm,
      defaultHook: c.merkleTreeHook,
      requiredHook: c.protocolFee,
    });
    for (const item of [c.defaultIsm, c.merkleTreeHook, c.validatorAnnounce])
      await expect(c, item, { owner: c.owner });
    await expect(c, c.protocolFee, {
      owner: c.owner,
      beneficiary: c.owner,
      protocolFee: 0n,
      MAX_PROTOCOL_FEE: 0n,
    });
    assert.equal(
      await read(c, c.defaultIsm, 'module', [remote.domainId]),
      c.ism,
    );
    await inspectMailbox(c, remote);
  }
}

export async function inspectRoutes(c, tx, coreAddress) {
  assert.equal(
    await read(c, tx.address, 'core', [], c.routes.abi),
    coreAddress,
  );
  await outputs(c, tx, c.routes, [
    'nativeRouter',
    'nativeImplementation',
    'syntheticRouter',
    'syntheticImplementation',
  ]);
  for (const type of ['native', 'synthetic']) {
    const router = c[type + 'Router'];
    await proxy(c, router, c[type + 'Implementation']);
    await expect(c, router, {
      owner: c.owner,
      mailbox: c.mailbox,
      interchainSecurityModule: c.ism,
      token: type === 'native' ? zeroAddress : router,
      hook: zeroAddress,
      feeHook: zeroAddress,
      feeRecipient: zeroAddress,
      scaleNumerator: 1n,
      scaleDenominator: 1n,
    });
  }
  const symbol = c.name === 'popcateum' ? 'ETH' : 'POP';
  await expect(c, c.syntheticRouter, {
    name: 'Bridged ' + symbol,
    symbol: 'b' + symbol,
    decimals: 18,
  });
}
