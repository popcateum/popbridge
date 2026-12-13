import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Contract, ContractFactory, ZeroAddress } from 'ethers';
import { pad, preflight } from '../config.mjs';
import { compile, deploy, mined } from './contracts.mjs';
import { localChain } from './demo.mjs';

test('preflight follows the effective Hyperlane hook path for each outbound Warp Route', async (t) => {
  const contracts = compile([
    'hooks/aggregation/StaticAggregationHookFactory',
    'hooks/routing/FallbackDomainRoutingHook',
    'hooks/PausableHook',
    'hooks/DefaultHook',
    'hooks/igp/StorageGasOracle',
  ]);
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
    }
  });
  const source = await localChain('hooktest', 'ETH', 7142011, children);
  t.after(() => source.provider.destroy());
  const remote = {
    name: 'other',
    domainId: 1213,
    token: 'POP',
    validators: source.validators,
    threshold: 2,
  };
  await deploy(source, remote, contracts);
  const { mailbox, native, metadata } = source;
  const { merkleTreeHook } = metadata;
  const owner = await source.provider.getSigner(0);
  const domain = remote.domainId;
  const recipient = source.validators[0];
  await mined(native.enrollRemoteRouter(domain, pad(recipient)));
  const routes = [
    {
      origin: source.name,
      destination: remote.name,
      sender: native.target,
      recipient,
    },
  ];
  const config = {
    chains: new Map([
      [source.name, metadata],
      [remote.name, remote],
    ]),
    routes,
  };
  process.env[metadata.rpcEnv] = source.url;
  t.after(() => {
    delete process.env[metadata.rpcEnv];
  });
  const check = () => preflight(config, [source.name]);

  async function create(name, ...args) {
    const artifact = contracts[name];
    const instance = await new ContractFactory(
      artifact.abi,
      artifact.evm.bytecode.object,
      owner,
    ).deploy(...args);
    return instance.waitForDeployment();
  }

  await check();
  metadata.owner = metadata.validators[0];
  await assert.rejects(check(), /router owner mismatch/);
  metadata.owner = owner.address;
  const fee = await mailbox.requiredHook();
  const pausable = await create('PausableHook');
  const factory = await create('StaticAggregationHookFactory');
  async function aggregate(...hooks) {
    await mined(factory['deploy(address[])'](hooks));
    return factory['getAddress(address[])'](hooks);
  }
  const aggregation = await aggregate(pausable.target, merkleTreeHook);
  const fallback = await create(
    'FallbackDomainRoutingHook',
    mailbox.target,
    owner.address,
    merkleTreeHook,
  );
  const select = (hook) =>
    mined(fallback['setHook(uint32,address)'](domain, hook));
  await mined(mailbox.setDefaultHook(fallback.target));
  await check(); // no mapping, resolves fallback
  await select(aggregation);
  await check();
  const receipt = await mined(
    native.transferRemote(domain, pad(owner.address), 1n, { value: 1n }),
  );
  assert.equal(
    receipt.logs.filter((log) => log.address === merkleTreeHook).length,
    1,
  );

  await select(pausable.target);
  await assert.rejects(check(), /expected one Merkle insertion/);
  await select(fallback.target);
  await assert.rejects(check(), /cyclic dispatch hooks/);
  await select(aggregation);
  await mined(native.setHook(pausable.target));
  await assert.rejects(check(), /expected one Merkle insertion/);
  await mined(mailbox.setRequiredHook(merkleTreeHook));
  await check(); // required hook still runs even with a router override
  await mined(native.setHook(ZeroAddress));
  await assert.rejects(check(), /expected one Merkle insertion/);
  await mined(mailbox.setRequiredHook(fee));
  const wrapper = await create('DefaultHook', mailbox.target);
  await mined(native.setHook(wrapper.target));
  await check();
  const unsupported = await create(
    'DomainRoutingHook',
    mailbox.target,
    owner.address,
  );
  await select(unsupported.target);
  await assert.rejects(check(), /unexpected dispatch hook type/);

  await select(ZeroAddress);
  config.relayer = { mode: 'sponsored' };
  await check();
  config.relayer.mode = 'igp';
  const mismatch = /expected exactly one configured IGP/;
  await assert.rejects(check(), mismatch); // bare Merkle fallback
  const igp = new Contract(
    metadata.interchainGasPaymaster,
    contracts.InterchainGasPaymaster.abi,
    owner,
  );
  const other = await create('InterchainGasPaymaster');
  await select(await aggregate(aggregation, other.target));
  await assert.rejects(check(), mismatch);
  await select(await aggregate(aggregation, igp.target, igp.target));
  await assert.rejects(check(), mismatch);
  await select(await aggregate(aggregation, igp.target, other.target));
  await assert.rejects(check(), mismatch);

  // Real nested aggregation, with a local test-only exchange rate and gas price.
  const oracle = await create('StorageGasOracle');
  await mined(oracle.setRemoteGasData([domain, 10n ** 10n, 1]));
  await mined(igp.setDestinationGasConfigs([[domain, [oracle.target, 10000]]]));
  await mined(native['setDestinationGas(uint32,uint256)'](domain, 200000));
  await select(await aggregate(aggregation, igp.target));
  await check();
  const args = [domain, pad(owner.address), 1n];
  const [gas] = await native.quoteTransferRemote(...args);
  assert(gas.amount > 0n);
  await mined(native.transferRemote(...args, { value: 1n + gas.amount }));
  assert.equal(await source.provider.getBalance(igp.target), gas.amount);
  await mined(native.setHook(merkleTreeHook));
  await assert.rejects(check(), mismatch);
});
