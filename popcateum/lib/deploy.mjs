import assert from 'node:assert/strict';
import {
  Contract,
  ContractFactory,
  ZeroAddress,
  getAddress,
  zeroPadValue,
} from 'ethers';
import { readArtifact } from './compile.mjs';

const same = (left, right) =>
  String(left).toLowerCase() === String(right).toLowerCase();
const mined = async (transaction) => (await transaction).wait();
const contractAt = (name, address, signer) =>
  new Contract(address, readArtifact(name).abi, signer);
const addressOf = async (value) =>
  typeof value === 'string' ? value : value.getAddress();

export async function deployContract(signer, name, args = []) {
  const artifact = readArtifact(name);
  const contract = await new ContractFactory(
    artifact.abi,
    artifact.bytecode,
    signer,
  ).deploy(...args);
  await contract.waitForDeployment();
  return contract;
}

/** Deploys actual Mailbox + hooks, atomically initializes, then permanently drops core ownership. */
export async function deployCore(signer, { domain }) {
  const bootstrap = await deployContract(signer, 'PopCore', [domain]);
  const mailbox = contractAt('Mailbox', await bootstrap.mailbox(), signer);
  const merkleHook = contractAt(
    'MerkleTreeHook',
    await bootstrap.merkleHook(),
    signer,
  );
  const zeroFeeHook = contractAt(
    'ZeroFeeHook',
    await bootstrap.zeroFeeHook(),
    signer,
  );
  const denyAllIsm = contractAt(
    'DenyAllIsm',
    await bootstrap.denyAllIsm(),
    signer,
  );
  assert.equal(await mailbox.localDomain(), BigInt(domain));
  assert.equal(await mailbox.owner(), ZeroAddress);
  assert.equal(await merkleHook.owner(), ZeroAddress);
  assert(same(await mailbox.requiredHook(), await merkleHook.getAddress()));
  assert(same(await mailbox.defaultHook(), await zeroFeeHook.getAddress()));
  assert(same(await mailbox.defaultIsm(), await denyAllIsm.getAddress()));
  return {
    bootstrap,
    mailbox,
    merkleHook,
    zeroFeeHook,
    denyAllIsm,
    domain: Number(domain),
  };
}

/** Deploys a paused, unpaired router. Only its owner may pair it once and activate it. */
export async function deployRouter(
  signer,
  {
    core,
    remoteDomain,
    remoteMerkleHook,
    validators,
    threshold,
    owner,
    wrappedName,
    wrappedSymbol,
    nativeMax,
    nativeDaily,
    wrappedMax,
    wrappedDaily,
  },
) {
  const sorted = validators
    .map(getAddress)
    .sort((a, b) =>
      BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
    );
  const ism = await deployContract(signer, 'PinnedMessageIdMultisigIsm', [
    remoteDomain,
    zeroPadValue(await addressOf(remoteMerkleHook), 32),
    sorted,
    threshold,
  ]);
  const router = await deployContract(signer, 'PopRouter', [
    await core.mailbox.getAddress(),
    await core.merkleHook.getAddress(),
    await ism.getAddress(),
    remoteDomain,
    owner ?? (await signer.getAddress()),
    wrappedName,
    wrappedSymbol,
    { max: nativeMax, daily: nativeDaily },
    { max: wrappedMax, daily: wrappedDaily },
  ]);
  const wrappedToken = contractAt(
    'PopWrapped',
    await router.wrappedToken(),
    signer,
  );
  assert.equal(await router.paused(), true);
  assert.equal(await wrappedToken.decimals(), 18n);
  return { core, router, ism, wrappedToken, domain: core.domain };
}

/** Call only with both router instances connected to their current owner signers. */
export async function pairRouters(left, right) {
  for (const [local, remote] of [
    [left, right],
    [right, left],
  ]) {
    assert.equal(await local.router.localDomain(), BigInt(local.domain));
    assert.equal(await local.router.remoteDomain(), BigInt(remote.domain));
    assert.equal(await local.ism.originDomain(), BigInt(remote.domain));
    assert(
      same(
        await local.ism.originMerkleHook(),
        zeroPadValue(await remote.core.merkleHook.getAddress(), 32),
      ),
    );
    assert(
      same(await local.router.mailbox(), await local.core.mailbox.getAddress()),
    );
    assert(
      same(
        await local.router.merkleHook(),
        await local.core.merkleHook.getAddress(),
      ),
    );
    assert(
      same(
        await local.router.interchainSecurityModule(),
        await local.ism.getAddress(),
      ),
    );
    assert(
      same(await local.router.owner(), await local.router.runner.getAddress()),
      'Router signer must be owner',
    );
    assert.equal(
      await local.router.paused(),
      true,
      'Pairing requires paused router',
    );
    const peer = await local.router.peerRouter();
    assert(
      same(peer, zeroPadValue(ZeroAddress, 32)) ||
        same(peer, zeroPadValue(await remote.router.getAddress(), 32)),
      'Wrong existing peer',
    );
  }
  // Counterparty acceptance limits must cover the whole source transfer/day budget.
  assert(
    (await left.router.nativeMax()) <= (await right.router.wrappedMax()),
    'Right wrapped maximum too low',
  );
  assert(
    (await left.router.nativeDaily()) <= (await right.router.wrappedDaily()),
    'Right wrapped daily limit too low',
  );
  assert(
    (await right.router.nativeMax()) <= (await left.router.wrappedMax()),
    'Left wrapped maximum too low',
  );
  assert(
    (await right.router.nativeDaily()) <= (await left.router.wrappedDaily()),
    'Left wrapped daily limit too low',
  );
  // Reverse burn/release also must fit; one symmetric limit per asset is used by v1.
  assert.equal(
    await left.router.nativeMax(),
    await right.router.wrappedMax(),
    'POP return maximum mismatch',
  );
  assert.equal(
    await left.router.nativeDaily(),
    await right.router.wrappedDaily(),
    'POP return daily mismatch',
  );
  assert.equal(
    await right.router.nativeMax(),
    await left.router.wrappedMax(),
    'ETH return maximum mismatch',
  );
  assert.equal(
    await right.router.nativeDaily(),
    await left.router.wrappedDaily(),
    'ETH return daily mismatch',
  );
  for (const [local, remote] of [
    [left, right],
    [right, left],
  ]) {
    if (same(await local.router.peerRouter(), zeroPadValue(ZeroAddress, 32))) {
      await mined(local.router.pairPeer(await remote.router.getAddress()));
    }
  }
  // Read both peers before accepting deposits on either side.
  assert(
    same(
      await left.router.peerRouter(),
      zeroPadValue(await right.router.getAddress(), 32),
    ),
  );
  assert(
    same(
      await right.router.peerRouter(),
      zeroPadValue(await left.router.getAddress(), 32),
    ),
  );
  await mined(left.router.unpause());
  await mined(right.router.unpause());
}

/** Config validators belong to that config's source chain; recipient uses the other set. */
export async function deployPair(
  leftConfig,
  rightConfig,
  { activate = true } = {},
) {
  assert(
    Number.isInteger(leftConfig.domain) && Number.isInteger(rightConfig.domain),
    'Integer domains required',
  );
  assert.notEqual(leftConfig.domain, rightConfig.domain, 'Domains must differ');
  if (activate) {
    for (const config of [leftConfig, rightConfig]) {
      if (config.owner)
        assert(
          same(config.owner, await config.signer.getAddress()),
          'External owner requires activate:false',
        );
    }
  }
  const leftCore = await deployCore(leftConfig.signer, leftConfig);
  const rightCore = await deployCore(rightConfig.signer, rightConfig);
  const left = await deployRouter(leftConfig.signer, {
    ...leftConfig,
    core: leftCore,
    remoteDomain: rightConfig.domain,
    remoteMerkleHook: rightCore.merkleHook,
    validators: rightConfig.validators,
    threshold: rightConfig.threshold,
  });
  const right = await deployRouter(rightConfig.signer, {
    ...rightConfig,
    core: rightCore,
    remoteDomain: leftConfig.domain,
    remoteMerkleHook: leftCore.merkleHook,
    validators: leftConfig.validators,
    threshold: leftConfig.threshold,
  });
  if (activate) await pairRouters(left, right);
  return { left, right, activated: activate };
}
