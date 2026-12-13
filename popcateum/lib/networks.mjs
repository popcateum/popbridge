import assert from 'node:assert/strict';
import {
  Contract,
  JsonRpcProvider,
  Wallet,
  getAddress,
  keccak256,
  parseEther,
  zeroPadValue,
} from 'ethers';
import { readFile } from 'node:fs/promises';
import { policyFor } from './budget.mjs';
import { verifyChain } from './proofs.mjs';
import { readArtifact } from './compile.mjs';
import { deployPair } from './deploy.mjs';

export const addrSort = (a, b) =>
  BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
export const keys = ['pop', 'eth'];
const native = { pop: 'POP', eth: 'ETH' };
export const counterpart = (key) => (key === 'pop' ? 'eth' : 'pop');
export function walletFor(env, provider) {
  const key = process.env[env];
  assert(
    /^0x[0-9a-fA-F]{64}$/.test(key ?? ''),
    'A 32-byte key is required for ' + env,
  );
  try {
    return new Wallet(key, provider);
  } catch {
    throw new Error('Invalid signer for ' + env);
  }
}
export function rpc(url) {
  const provider = new JsonRpcProvider(url, undefined, {
    cacheTimeout: -1,
    batchMaxCount: 1,
  });
  provider.pollingInterval = 250;
  return provider;
}
export function checkPair(config) {
  assert.equal(config.networks?.length, 2);
  for (const [i, c] of config.networks.entries()) {
    assert.equal(c.key, keys[i]);
    assert(Number.isSafeInteger(c.chainId) && c.chainId > 0);
    assert(
      Number.isSafeInteger(c.domain) && c.domain > 0 && c.domain < 2 ** 32,
    );
    const url = new URL(c.rpcUrl);
    assert(
      !url.username &&
        !url.password &&
        !url.search &&
        !url.hash &&
        (url.protocol === 'https:' ||
          (url.protocol === 'http:' &&
            ['127.0.0.1', 'localhost'].includes(url.hostname))),
      'Use public HTTPS RPC or localhost without embedded credentials',
    );
    assert(/^0x[0-9a-f]{64}$/.test(c.genesisHash), 'Genesis hash required');
    const sorted = c.validators.map(getAddress).sort(addrSort);
    assert.deepEqual(
      c.validators,
      sorted,
      'Use sorted checksum validator addresses',
    );
    assert(
      new Set(sorted).size === sorted.length &&
        sorted.length >= 3 &&
        sorted.length <= 32,
    );
    assert(
      Number.isInteger(c.threshold) &&
        c.threshold > sorted.length / 2 &&
        c.threshold <= sorted.length,
    );
  }
  const [a, b] = config.networks;
  assert(
    a.domain !== b.domain && a.chainId !== b.chainId,
    'Chains must be distinct',
  );
}
export async function deployNetworks(inputs) {
  checkPair({ networks: inputs });
  const configs = [];
  for (const n of inputs) {
    const provider = n.signer.provider;
    assert.equal(
      BigInt(await provider.send('eth_chainId', [])),
      BigInt(n.chainId),
      'Deployment chain mismatch',
    );
    assert.equal(
      (await provider.getBlock(0)).hash,
      n.genesisHash,
      'Deployment genesis mismatch',
    );
    const wrappedSymbol = 'b' + native[counterpart(n.key)];
    configs.push({
      signer: n.signer,
      domain: n.domain,
      validators: n.validators,
      threshold: n.threshold,
      wrappedName: 'Bridged ' + native[counterpart(n.key)],
      wrappedSymbol,
      nativeMax: parseEther(n.maxTransfer),
      nativeDaily: parseEther(n.dailyLimit),
      wrappedMax: parseEther(inputs[1 - configs.length].maxTransfer),
      wrappedDaily: parseEther(inputs[1 - configs.length].dailyLimit),
    });
  }
  const { left, right } = await deployPair(...configs);
  const networks = [];
  for (const [i, result] of [left, right].entries()) {
    const n = inputs[i],
      provider = n.signer.provider;
    const ref = async (contract) => {
      const address = await contract.getAddress();
      const code = await provider.getCode(address);
      assert.notEqual(code, '0x');
      return { address, codeHash: keccak256(code) };
    };
    const config = {
      key: n.key,
      name: n.name,
      chainId: n.chainId,
      domain: n.domain,
      rpcUrl: n.rpcUrl,
      genesisHash: n.genesisHash,
      validators: n.validators,
      threshold: n.threshold,
      nativeSymbol: native[n.key],
      wrappedSymbol: configs[i].wrappedSymbol,
      startBlock: (await result.router.deploymentTransaction().wait())
        .blockNumber,
      router: await ref(result.router),
      wrapped: await ref(result.wrappedToken),
      ism: await ref(result.ism),
      mailbox: await ref(result.core.mailbox),
      hook: await ref(result.core.merkleHook),
    };
    networks.push({ config, provider, contracts: result });
  }
  return networks;
}

export async function load(file, validatorOnly = false) {
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(manifest.mode, 'network', 'Use npm run demo for local Anvil');
  checkPair(manifest);
  const policyFile = process.env.POPBRIDGE_SPONSOR_POLICY;
  let policies = {};
  if (!validatorOnly && policyFile) {
    policies = JSON.parse(await readFile(policyFile, 'utf8'));
    assert.deepEqual(
      Object.keys(policies).sort(),
      [...keys].sort(),
      'Set an explicit sponsor policy for each destination',
    );
    for (const key of keys)
      assert.equal(
        typeof policies[key]?.enabled,
        'boolean',
        'Expected enabled to be a boolean',
      );
  }
  const providers = [];
  try {
    const networks = [];
    for (const config of manifest.networks) {
      assert(Number.isSafeInteger(config.startBlock) && config.startBlock >= 0);
      const provider = rpc(config.rpcUrl);
      providers.push(provider);
      const policy = policyFor(policies[config.key]);
      const relayer = policy
        ? walletFor('POPBRIDGE_RELAYER_' + config.key.toUpperCase(), provider)
        : null;
      const net = { config, provider, policy, relayer };
      await verifyChain(net);
      networks.push(net);
    }
    for (const [local, remote] of [
      [networks[0], networks[1]],
      [networks[1], networks[0]],
    ]) {
      const c = local.config,
        other = remote.config;
      const router = new Contract(
        c.router.address,
        readArtifact('PopRouter').abi,
        local.provider,
      );
      const ism = new Contract(
        c.ism.address,
        readArtifact('PinnedMessageIdMultisigIsm').abi,
        local.provider,
      );
      assert.equal(
        await router.peerRouter(),
        zeroPadValue(other.router.address, 32).toLowerCase(),
        'Wrong peer',
      );
      assert.equal(await router.remoteDomain(), BigInt(other.domain));
      assert.equal(await router.localDomain(), BigInt(c.domain));
      assert.equal(await router.mailbox(), c.mailbox.address);
      assert.equal(await router.interchainSecurityModule(), c.ism.address);
      assert.equal(await router.wrappedToken(), c.wrapped.address);
      assert.equal(await ism.originDomain(), BigInt(other.domain));
      assert.equal(
        await ism.originMerkleHook(),
        zeroPadValue(other.hook.address, 32).toLowerCase(),
      );
      assert.equal(await ism.threshold(), BigInt(other.threshold));
      assert.deepEqual(
        Array.from(await ism.validators()),
        other.validators,
        'Wrong origin validator set',
      );
      assert.equal(c.nativeSymbol, native[c.key]);
      assert.equal(c.wrappedSymbol, 'b' + native[other.key]);
      const owner = await router.owner();
      assert(
        !networks.some((n) => n.config.validators.includes(owner)),
        'Keep owner and validator signers separate',
      );
      for (const { relayer } of networks) {
        if (!relayer) continue;
        assert(
          !c.validators.includes(relayer.address),
          'Keep validator and relay signers separate',
        );
        assert.notEqual(
          relayer.address,
          owner,
          'Keep relay and owner signers separate',
        );
      }
    }
    return networks;
  } catch (error) {
    for (const provider of providers) provider.destroy();
    throw error;
  }
}

export function publicConfig(networks) {
  return {
    mode: networks.every((n) => n.local) ? 'local' : 'network',
    networks: networks.map((n) => {
      const {
        key,
        name,
        chainId,
        domain,
        rpcUrl,
        genesisHash,
        validators,
        threshold,
        nativeSymbol,
        wrappedSymbol,
        startBlock,
        router,
        wrapped,
        ism,
        mailbox,
        hook,
      } = n.config;
      return {
        key,
        name,
        chainId,
        domain,
        rpcUrl,
        genesisHash,
        validators,
        threshold,
        nativeSymbol,
        wrappedSymbol,
        startBlock,
        router,
        wrapped,
        ism,
        mailbox,
        hook,
        sponsorEnabled: Boolean(n.policy && n.relayer),
      };
    }),
  };
}
