import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  Contract,
  JsonRpcProvider,
  ZeroAddress,
  computeAddress,
  getAddress,
  id,
  isHexString,
  zeroPadValue,
  solidityPacked,
} from 'ethers';
import { rpcSettings } from './rpc-pool.mjs';
import { dispatchChecker } from './hooks.mjs';

export const pad = (address) => zeroPadValue(address, 32).toLowerCase();
export const checkpointDir = (chain, address) =>
  `checkpoints/${chain.domainId}/${address.toLowerCase()}`;

function number(value, label, min = 1, max = 0xffffffff) {
  assert(
    Number.isSafeInteger(value) && value >= min && value <= max,
    `Invalid ${label}`,
  );
  return value;
}

function address(value) {
  assert(
    isHexString(value, 20) && value !== ZeroAddress,
    'Expected nonzero EVM address',
  );
  return getAddress(value);
}

function secret(name, env) {
  assert(
    typeof name === 'string' && /^[A-Z][A-Z0-9_]*$/.test(name),
    'Expected environment variable name',
  );
  assert(env[name], `Missing ${name}`);
  return env[name];
}

function signer(name, env) {
  const key = secret(name, env);
  try {
    assert(isHexString(key, 32));
    return { key, address: computeAddress(key) };
  } catch {
    throw new Error(`Invalid signer key in ${name}`);
  }
}

export const core = [
  'mailbox',
  'merkleTreeHook',
  'validatorAnnounce',
  'interchainGasPaymaster',
];
function usageOptions(cfg, file) {
  const dir = cfg.rpcUsageDir ?? cfg.state;
  assert(typeof dir === 'string' && dir, 'Missing RPC usage directory');
  return {
    rpcUsageDir: resolve(dirname(file), dir),
    rpcAlertEnv: cfg.rpcAlertEnv,
  };
}

// Read-only diagnostics also work before the routers and signers exist.
export async function loadRpcConfig(filename, selected) {
  const file = resolve(filename);
  const cfg = JSON.parse(await readFile(file, 'utf8'));
  assert(
    cfg.version === 1 && Array.isArray(cfg.chains),
    'Expected node config',
  );
  const chains = new Map();
  for (const entry of cfg.chains) {
    const {
      name,
      chainId,
      genesisHash,
      startBlock,
      merkleTreeHook,
      reorgPeriod,
    } = entry;
    if (selected && name !== selected) continue;
    if (entry.rpcPool === undefined) continue;
    assert(
      typeof name === 'string' &&
        /^[a-z][a-z0-9]{0,39}$/.test(name) &&
        !chains.has(name),
      'Invalid chain name',
    );
    if (selected) {
      number(chainId, 'chainId', 1, Number.MAX_SAFE_INTEGER);
      number(startBlock, 'startBlock', 0);
      assert(isHexString(genesisHash, 32), 'Expected genesis hash');
      address(merkleTreeHook);
    }
    chains.set(name, {
      name,
      chainId,
      genesisHash: genesisHash?.toLowerCase(),
      startBlock,
      merkleTreeHook,
      reorgPeriod,
      rpcPool: rpcSettings(entry),
    });
  }
  assert(chains.size, 'No matching rpcPool configured');
  return { chains, ...usageOptions(cfg, file) };
}

export async function loadConfig(filename) {
  const file = resolve(filename);
  const cfg = JSON.parse(await readFile(file, 'utf8'));
  assert(
    cfg.version === 1 && typeof cfg.state === 'string' && cfg.state,
    'Expected version 1 and a private state directory',
  );
  const state = resolve(dirname(file), cfg.state);
  const peers = cfg.peers ? resolve(dirname(file), cfg.peers) : undefined;
  const chains = new Map();
  const domains = new Set();
  const ids = new Set();
  for (const entry of cfg.chains) {
    const {
      name,
      chainId,
      domainId,
      genesisHash,
      rpcEnv,
      validators,
      threshold,
      validator,
      reorgPeriod,
      startBlock,
      blockTime,
    } = entry;
    assert(
      typeof name === 'string' &&
        /^[a-z][a-z0-9]{0,39}$/.test(name) &&
        !chains.has(name),
      'Invalid or duplicate chain name',
    );
    assert(
      !ids.has(chainId) && !domains.has(domainId),
      'Duplicate chain or domain ID',
    );
    ids.add(number(chainId, 'chainId', 1, Number.MAX_SAFE_INTEGER));
    domains.add(number(domainId, 'domainId'));
    assert(isHexString(genesisHash, 32), 'Expected genesis hash');
    number(startBlock, 'startBlock', 0);
    number(reorgPeriod, 'reorgPeriod', 1);
    assert(
      Number.isFinite(blockTime) && blockTime > 0,
      'Expected blockTime in seconds',
    );
    // Hyperlane's Rust config requires an address even on chains without
    // an IGP. Only an explicit null can opt out, never a missing field.
    const contracts = Object.fromEntries(
      core.map((k) => [
        k,
        k === 'interchainGasPaymaster' && entry[k] === null
          ? null
          : address(entry[k]),
      ]),
    );
    assert(
      contracts.interchainGasPaymaster || cfg.relayer?.mode !== 'igp',
      'IGP billing requires an InterchainGasPaymaster on every origin',
    );
    assert(
      new Set(Object.values(contracts)).size === core.length,
      'Duplicate core contracts',
    );
    const members = validators.map(address);
    assert(
      members.length && new Set(members).size === members.length,
      'Missing or duplicate validator',
    );
    number(threshold, 'threshold', 1, Math.min(255, members.length));
    chains.set(name, {
      name,
      chainId,
      domainId,
      ...contracts,
      genesisHash: genesisHash.toLowerCase(),
      startBlock,
      blockTime,
      reorgPeriod,
      rpcEnv,
      rpcPool: rpcSettings(entry),
      owner: entry.owner === undefined ? undefined : address(entry.owner),
      validators: members,
      threshold,
      validator,
    });
  }
  assert(chains.size >= 2, 'Expected at least two chains');
  const routes = cfg.routes.map((route) => {
    const { origin, destination } = route;
    assert(
      chains.has(origin) && chains.has(destination) && origin !== destination,
      'Invalid route',
    );
    return {
      origin,
      destination,
      sender: address(route.sender),
      recipient: address(route.recipient),
    };
  });
  assert(routes.length, 'No routes configured');
  const scope = [...chains.keys()].sort().map((name) => {
    const c = chains.get(name);
    return [
      c.name,
      c.domainId,
      c.chainId,
      c.genesisHash,
      ...core.map((k) => c[k]),
      c.validators,
      c.threshold,
    ];
  });
  const networkId = id(JSON.stringify(['popbridge/hyperlane/1', scope]));
  return {
    state,
    peers,
    chains,
    routes,
    networkId,
    relayer: cfg.relayer,
    ...usageOptions(cfg, file),
  };
}

export function rpcUrl(chain, env = process.env) {
  if (chain.rpcPool) {
    assert(chain.rpcRuntime, 'RPC pool must be running');
    return chain.rpcRuntime.url;
  }
  const value = secret(chain.rpcEnv, env);
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`Invalid RPC for ${chain.name}`);
  }
  assert(
    ['http:', 'https:'].includes(parsed.protocol) &&
      !value.includes(',') &&
      !/\s/.test(value),
    'Expected one HTTP(S) RPC URL per chain',
  );
  return value;
}

function agentChain(chain) {
  const { name, chainId, domainId, startBlock, reorgPeriod, blockTime } = chain;
  return {
    name,
    chainId,
    domainId,
    protocol: 'ethereum',
    rpcConsensusType: 'single',
    rpcUrls: [],
    ...Object.fromEntries(core.map((k) => [k, chain[k] ?? ZeroAddress])),
    blocks: { estimateBlockTime: blockTime, reorgPeriod },
    index: { from: startBlock, interval: Math.min(5, blockTime) },
  };
}

// Only the selected agent sees its signer(s). Nothing private goes in JSON or argv.
export function plans(config, role, selected, env = process.env) {
  assert(['validator', 'relayer', 'node'].includes(role), 'Unknown agent role');
  assert(
    !selected || (role === 'validator' && config.chains.has(selected)),
    'Use --chain with validator and a configured chain',
  );
  const agents = [];
  const ports = new Set();
  function agent(kind, label, metricsPort, chains, settings, secrets) {
    assert(!ports.has(metricsPort), 'Duplicate metrics port');
    ports.add(number(metricsPort, 'metricsPort', 1, 65535));
    const metadata = {};
    for (const c of chains) {
      metadata[c.name] = agentChain(c);
      const key = `HYP_CHAINS_${c.name.toUpperCase()}_CUSTOMRPCURLS`;
      if (c.rpcPool && kind === 'validator') {
        // Hyperlane majority = ceil(2N/3). 'quorum' would accept 1 of 2!
        const votes = c.rpcRuntime?.votes;
        assert(
          votes?.length === 2 && new Set(votes).size === 2,
          'Expected independent RPC votes',
        );
        metadata[c.name].rpcConsensusType = 'majority';
        secrets[key] = votes.join(',');
      } else secrets[key] = rpcUrl(c, env);
    }
    agents.push({
      kind,
      label,
      settings: {
        chains: metadata,
        metricsPort,
        db: `db/${label}`,
        ...settings,
      },
      secrets,
    });
  }
  if (role !== 'relayer') {
    for (const c of config.chains.values()) {
      if ((selected && c.name !== selected) || !c.validator) continue;
      const wallet = signer(c.validator.keyEnv, env);
      assert(
        c.validators.includes(wallet.address),
        `Signer not registered for ${c.name}`,
      );
      const path = checkpointDir(c, wallet.address);
      agent(
        'validator',
        `validator-${c.name}-${wallet.address.toLowerCase()}`,
        c.validator.metricsPort,
        [c],
        {
          originChainName: c.name,
          validator: { type: 'hexKey' },
          checkpointSyncer: { type: 'localStorage', path },
        },
        { HYP_VALIDATOR_KEY: wallet.key },
      );
    }
  }
  const relay = config.relayer;
  if (role !== 'validator' && relay) {
    assert(
      ['sponsored', 'igp'].includes(relay.mode),
      'Set explicit gas mode: sponsored or igp',
    );
    const secrets = {};
    for (const c of config.chains.values()) {
      assert(relay.mode !== 'igp' || c.interchainGasPaymaster, 'Missing IGP');
      const wallet = signer(relay.keyEnvs[c.name], env);
      assert(
        ![...config.chains.values()].some((chain) =>
          chain.validators.includes(wallet.address),
        ),
        'Separate relayer and validator keys required',
      );
      secrets[`HYP_CHAINS_${c.name.toUpperCase()}_SIGNER_KEY`] = wallet.key;
    }
    const sponsored = relay.mode === 'sponsored';
    const approval = relay.sponsoredMessages;
    let selection = {};
    if (sponsored && approval !== 'all-on-listed-routes') {
      assert(
        Array.isArray(approval) &&
          approval.length &&
          approval.every((value) => isHexString(value, 32)),
        'Specify sponsoredMessages as approved message IDs or all-on-listed-routes',
      );
      selection = { messageId: approval };
    }
    if (!sponsored)
      assert(approval === undefined, 'Unexpected sponsorship for IGP');
    const whitelist = config.routes.map((r) => ({
      ...selection,
      originDomain: config.chains.get(r.origin).domainId,
      senderAddress: pad(r.sender),
      destinationDomain: config.chains.get(r.destination).domainId,
      recipientAddress: pad(r.recipient),
    }));
    agent(
      'relayer',
      'relayer',
      relay.metricsPort,
      config.chains.values(),
      {
        relayChains: [...config.chains.keys()].join(','),
        whitelist,
        transactionGasLimit: String(number(relay.gasLimit, 'gasLimit')),
        allowLocalCheckpointSyncers: true,
        relayApiEnabled: false,
        igpIndexingEnabled: !sponsored,
        gasPaymentEnforcement: [
          sponsored
            ? { type: 'none' }
            : { type: 'onChainFeeQuoting', gasFraction: '1/1' },
        ],
      },
      secrets,
    );
  }
  assert(agents.length, 'No agent configured for this role');
  return agents;
}

export function providerFor(c) {
  return new JsonRpcProvider(rpcUrl(c), c.chainId, {
    staticNetwork: true,
    cacheTimeout: -1,
    batchMaxCount: 1,
  });
}

// An operator validating a single origin only needs that origin's RPC.
export async function preflight(config, names) {
  for (const name of names) {
    const c = config.chains.get(name);
    const provider = providerFor(c);
    try {
      assert.equal(
        BigInt(await provider.send('eth_chainId', [])),
        BigInt(c.chainId),
        'chain ID mismatch',
      );
      assert.equal(
        (await provider.getBlock(0))?.hash,
        c.genesisHash,
        'genesis mismatch',
      );
      assert(
        (await provider.getBlockNumber()) >= c.startBlock,
        'start block ahead of head',
      );
      for (const k of core) {
        if (k === 'interchainGasPaymaster' && c[k] === null) continue;
        assert((await provider.getCode(c[k])) !== '0x', `missing ${k}`);
      }
      const mailbox = new Contract(
        c.mailbox,
        [
          'function localDomain() view returns(uint32)',
          'function owner() view returns(address)',
          'function defaultHook() view returns(address)',
          'function requiredHook() view returns(address)',
          'function recipientIsm(address) view returns(address)',
        ],
        provider,
      );
      assert.equal(
        await mailbox.localDomain(),
        BigInt(c.domainId),
        'domain mismatch',
      );
      // The Ethereum Mailbox belongs to the canonical deployment. Only our
      // routers there use the operator's owner address.
      if (c.owner && c.name === 'popcateum')
        assert.equal(
          await mailbox.owner(),
          c.owner,
          'Popcateum Mailbox owner mismatch',
        );
      const checkDispatch = await dispatchChecker(
        c,
        mailbox,
        config.relayer?.mode === 'igp',
      );
      if (!config.routes.some((route) => route.origin === name))
        await checkDispatch();
      for (const k of ['validatorAnnounce', 'merkleTreeHook']) {
        const client = new Contract(
          c[k],
          ['function mailbox() view returns(address)'],
          provider,
        );
        assert.equal(
          await client.mailbox(),
          c.mailbox,
          `wrong mailbox for ${k}`,
        );
      }
      for (const r of config.routes) {
        if (r.origin !== name && r.destination !== name) continue;
        const source = r.origin === name;
        const other = config.chains.get(source ? r.destination : r.origin);
        const router = new Contract(
          source ? r.sender : r.recipient,
          [
            'function mailbox() view returns(address)',
            'function hook() view returns(address)',
            'function owner() view returns(address)',
            'function routers(uint32) view returns(bytes32)',
          ],
          provider,
        );
        assert.equal(
          await router.mailbox(),
          c.mailbox,
          'router mailbox mismatch',
        );
        if (c.owner)
          assert.equal(await router.owner(), c.owner, 'router owner mismatch');
        assert.equal(
          await router.routers(other.domainId),
          pad(source ? r.recipient : r.sender),
          'remote router mismatch',
        );
        if (source) {
          await checkDispatch(other.domainId, await router.hook());
        } else {
          const ism = new Contract(
            await mailbox.recipientIsm(r.recipient),
            [
              'function moduleType() view returns(uint8)',
              'function validatorsAndThreshold(bytes) view returns(address[],uint8)',
            ],
            provider,
          );
          assert.equal(
            await ism.moduleType(),
            5n,
            'Expected a MessageId multisig ISM',
          );
          const header = solidityPacked(
            ['uint8', 'uint32', 'uint32', 'bytes32', 'uint32', 'bytes32'],
            [3, 0, other.domainId, pad(r.sender), c.domainId, pad(r.recipient)],
          );
          const [members, threshold] = await ism.validatorsAndThreshold(header);
          assert.deepEqual(
            Array.from(members),
            other.validators,
            'ISM validator order mismatch',
          );
          assert.equal(
            threshold,
            BigInt(other.threshold),
            'ISM threshold mismatch',
          );
        }
      }
    } catch (error) {
      throw new Error(
        `${name} preflight failed: ${error.code === 'ERR_ASSERTION' ? error.message : 'RPC or contract call failed'}`,
      );
    } finally {
      provider.destroy();
    }
  }
}
