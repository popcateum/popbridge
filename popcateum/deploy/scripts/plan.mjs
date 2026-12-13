import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createPublicClient,
  defineChain,
  encodeDeployData,
  getAddress,
  http,
  isAddress,
  keccak256,
  size,
  stringToHex,
  zeroAddress,
} from 'viem';
import { rpcUrl } from '../../hyperlane/config.mjs';
import { planFiles } from '../../hyperlane/plan.mjs';
import { rpcSettings, withRpc } from '../../hyperlane/rpc-pool.mjs';

export const reference = JSON.parse(
  readFileSync(new URL('../../hyperlane/node.example.json', import.meta.url)),
);
export const names = ['popcateum', 'ethereum'];
export const peer = (name) => (name === 'popcateum' ? 'ethereum' : 'popcateum');
export const json = (value) =>
  JSON.stringify(
    value,
    (_, v) => (typeof v === 'bigint' ? v.toString() : v),
    2,
  ) + '\n';

export async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw new Error('Cannot read JSON at ' + file);
  }
}

// Never overwrite node settings edited by an operator.
export async function saveNew(file, value) {
  const previous = await readJson(file);
  if (previous !== undefined) {
    assert(
      json(previous) === json(value),
      'Existing file differs, preserve or move it first: ' + file,
    );
    return;
  }
  await writeFile(file, json(value), { flag: 'wx', mode: 0o600, flush: true });
}

export function artifact(source, contract) {
  const url = new URL(
    '../out/' + source + '.sol/' + contract + '.json',
    import.meta.url,
  );
  const { abi, bytecode } = JSON.parse(readFileSync(url));
  return { abi, bytecode: bytecode.object };
}

function address(input) {
  assert(
    typeof input === 'string' && isAddress(input) && input !== zeroAddress,
    'Expected public, nonzero EVM address',
  );
  return getAddress(input);
}

export function project(input, dir, base = reference) {
  assert(
    input && Object.keys(input).length === 2 && names.every((n) => input[n]),
    'Expected popcateum and ethereum settings',
  );
  const node = {
    version: 1,
    state: './node-state',
    chains: base.chains.map((chain) => {
      const fields = [
        'deployer',
        'owner',
        'validators',
        'threshold',
        'reorgPeriod',
        'confirmations',
        'maxTxFeeWei',
      ];
      const op = input[chain.name];
      assert(
        Object.keys(op).every((key) => fields.includes(key)),
        'Unexpected operator setting',
      );
      address(op.deployer);
      assert(
        typeof op.maxTxFeeWei === 'string' &&
          /^[1-9][0-9]{0,76}$/.test(op.maxTxFeeWei),
        'Set maxTxFeeWei to a positive wei string',
      );
      for (const n of [op.reorgPeriod, op.confirmations])
        assert(
          Number.isSafeInteger(n) && n >= 1 && n <= 0xffffffff,
          'Invalid block count',
        );
      assert(Array.isArray(op.validators), 'Invalid validator list');
      return {
        ...chain,
        owner: address(op.owner),
        validators: op.validators.map(address),
        threshold: op.threshold,
        reorgPeriod: op.reorgPeriod,
      };
    }),
  };
  // Use the same topology, committee and Registry checks as the original Hyperlane CLI plan.
  planFiles(node, base);
  const routes = artifact('BridgeRoutes', 'BridgeRoutes');
  const chains = new Map();
  const plan = node.chains.map((chain) => {
    const remote = node.chains.find((other) => other.name !== chain.name);
    const eth = chain.name === 'ethereum';
    const core = artifact('BridgeCore', eth ? 'EthereumCore' : 'PopCore');
    const coreData = encodeDeployData({
      ...core,
      args: [
        chain.owner,
        remote.validators,
        remote.threshold,
        ...(eth ? [chain.mailbox] : []),
      ],
    });
    assert(
      size(coreData) <= 49152 && size(routes.bytecode) + 32 <= 49152,
      'Initcode exceeds EVM limit',
    );
    const op = input[chain.name];
    const deployer = address(op.deployer);
    chains.set(chain.name, {
      ...chain,
      rpcPool: rpcSettings(chain),
      deployer,
      confirmations: op.confirmations,
      maxFee: BigInt(op.maxTxFeeWei),
      core,
      coreData,
      routes,
      dir,
    });
    return {
      name: chain.name,
      chainId: chain.chainId,
      genesisHash: chain.genesisHash,
      mailbox: eth ? chain.mailbox : 'new',
      deployer,
      owner: chain.owner,
      inbound: {
        origin: remote.name,
        validators: remote.validators,
        threshold: remote.threshold,
      },
      coreInitHash: keccak256(coreData),
      routesBytecodeHash: keccak256(routes.bytecode),
    };
  });
  const id = keccak256(stringToHex(json(plan)));
  for (const c of chains.values()) c.deploymentPlan = { id, chains: plan };
  return { id, plan, dir, node, chains, rpcUsageDir: join(dir, 'node-state') };
}

export async function connected(p, run) {
  await mkdir(p.dir, { recursive: true, mode: 0o700 });
  await mkdir(p.rpcUsageDir, { recursive: true, mode: 0o700 });
  return withRpc(
    p,
    names,
    async () => {
      for (const c of p.chains.values()) {
        const eth = c.name === 'ethereum';
        const chain = defineChain({
          id: c.chainId,
          name: c.name,
          nativeCurrency: {
            name: eth ? 'Ether' : 'Popcateum',
            symbol: eth ? 'ETH' : 'POP',
            decimals: 18,
          },
          rpcUrls: { default: { http: [rpcUrl(c)] } },
        });
        c.client = createPublicClient({
          chain,
          cacheTime: 0,
          transport: http(undefined, {
            retryCount: 0,
            batch: false,
            timeout: 30000,
          }),
        });
        assert.equal(
          await c.client.getChainId(),
          c.chainId,
          c.name + ' chain ID mismatch',
        );
        assert.equal(
          (await c.client.getBlock({ blockNumber: 0n })).hash,
          c.genesisHash,
          c.name + ' genesis mismatch',
        );
      }
      return run();
    },
    { strict: true },
  );
}
