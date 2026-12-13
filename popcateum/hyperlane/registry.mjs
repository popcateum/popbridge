// Read-only public RPCs. Write only reviewed files in an explicitly selected
// Registry checkout. Never serialize a node config or the operator's RPC URLs.
import assert from 'node:assert/strict';
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  writeFile,
  readdir,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import Ajv from 'ajv';
import { Contract, JsonRpcProvider, ZeroAddress, getAddress } from 'ethers';
import { parse, stringify } from 'yaml';
import { core, loadConfig, preflight } from './config.mjs';
import { dispatchChecker } from './hooks.mjs';
import { withRpc } from './rpc-pool.mjs';
import { warpFiles } from './warp-registry.mjs';

const warpDir = 'deployments/warp_routes';
const chainDir = 'chains/popcateum';
const read = (file) => readFile(file, 'utf8');
const json = async (file) => JSON.parse(await read(file));
const template = (name) => read(new URL('./registry/' + name, import.meta.url));
const schemaComment = '# yaml-language-server: $schema=../schema.json\n';

export function yaml(data) {
  return stringify(data, {
    sortMapEntries: true,
    lineWidth: 0,
    aliasDuplicateObjects: false,
  });
}

// Validate against the actual target checkout, not an old copied schema.
export async function validateFiles(root, files) {
  const ajv = new Ajv({
    strict: false,
    formats: {
      uri: (s) => URL.canParse(s),
      email: /@/,
      int64: { type: 'number', validate: Number.isSafeInteger },
    },
  });
  for (const [folder, suffix] of [
    ['chains', '/metadata.yaml'],
    [warpDir, '-config.yaml'],
  ]) {
    const validate = ajv.compile(await json(join(root, folder, 'schema.json')));
    for (const [path, content] of files) {
      if (!path.endsWith(suffix)) continue;
      assert(
        validate(parse(content)),
        path + ': ' + ajv.errorsText(validate.errors),
      );
    }
  }
}

export function matchChain(chain, metadata, expected) {
  assert(
    chain &&
      chain.name === metadata.name &&
      chain.chainId === metadata.chainId &&
      chain.domainId === metadata.domainId &&
      metadata.protocol === 'ethereum',
    'Registry chain or domain mismatch',
  );
  if (expected)
    for (const key of core)
      assert.equal(
        getAddress(chain[key]),
        getAddress(expected[key]),
        chain.name + ' ' + key + ' differs from Registry',
      );
}

export function checkCollision(metadata, existing) {
  for (const [name, entry] of Object.entries(existing)) {
    if (name === metadata.name) {
      matchChain(metadata, entry);
      continue;
    }
    assert(
      entry.domainId !== metadata.domainId &&
        !(
          entry.protocol === 'ethereum' &&
          Number(entry.chainId) === metadata.chainId
        ),
      'Chain or domain already assigned to ' + name,
    );
  }
  assert(existing.ethereum, 'Ethereum metadata missing');
}

// GitHub's combined metadata file is rebuilt after merges. Check the actual
// per-chain inputs so a new, uncombined allocation cannot silently collide.
async function chainInputs(root) {
  const chains = join(root, 'chains');
  const entries = await readdir(chains, { withFileTypes: true });
  const input = {};
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(chains, entry.name, 'metadata.yaml');
    if (!(await stat(path))) continue;
    input[entry.name] = parse(await read(path));
  }
  return input;
}

export function routeMetadata(routes, tokens) {
  assert(Array.isArray(routes), 'Expected routes array');
  for (const route of routes) {
    assert(
      Object.hasOwn(tokens, route.origin) &&
        Object.hasOwn(tokens, route.destination),
      'Unregistered route chain',
    );
    if (route.token === undefined) {
      const { name, symbol, decimals } = route;
      assert.deepEqual(
        { name, symbol, decimals },
        tokens[route.origin],
        'Native token differs from Registry',
      );
    }
  }
}

async function publicChecks(pop, eth, config) {
  // No signer, RPC secrets or remote URLs from an unreviewed registry checkout.
  for (const [chain, url] of [
    [pop, 'https://dataseed.popcateum.org'],
    [eth, 'https://ethereum.publicnode.com'],
  ]) {
    const provider = new JsonRpcProvider(url, chain.chainId, {
      staticNetwork: true,
      batchMaxCount: 1,
    });
    try {
      assert.equal(
        BigInt(await provider.send('eth_chainId', [])),
        BigInt(chain.chainId),
        'public RPC chain mismatch',
      );
      assert.equal(
        (await provider.getBlock(0))?.hash,
        chain.genesisHash,
        'public RPC genesis mismatch',
      );
      assert((await provider.getBlockNumber()) > 0, 'public RPC missing head');
      if (config) {
        const actual = config.chains.get(chain.name);
        const addresses = new Set(core.map((k) => actual[k]).filter(Boolean));
        for (const route of config.routes)
          addresses.add(
            route.origin === chain.name ? route.sender : route.recipient,
          );
        for (const address of addresses)
          assert(
            (await provider.getCode(address)) !== '0x',
            'Public RPC missing code on ' + chain.name + ' for ' + address,
          );
      }
      if (chain !== eth) continue;
      const mailbox = new Contract(
        eth.mailbox,
        [
          'function localDomain() view returns(uint32)',
          'function defaultHook() view returns(address)',
          'function requiredHook() view returns(address)',
        ],
        provider,
      );
      assert.equal(
        await mailbox.localDomain(),
        BigInt(eth.domainId),
        'Ethereum mailbox domain mismatch',
      );
      const check = await dispatchChecker(eth, mailbox);
      await check(pop.domainId, ZeroAddress);
    } finally {
      provider.destroy();
    }
  }
}

export async function deploymentFiles(config, metadata, routes, tokens) {
  const local = config.chains.get(metadata.name);
  matchChain(local, metadata);
  assert.equal(
    local.blockTime,
    metadata.blocks.estimateBlockTime,
    'Unexpected block time',
  );
  assert(local.reorgPeriod <= 500, 'Registry reorgPeriod limit exceeded');
  routeMetadata(routes, tokens);
  await preflight(config, config.chains.keys());
  const addresses = Object.fromEntries(
    core.filter((k) => local[k] !== null).map((k) => [k, local[k]]),
  );
  const files = new Map([
    ['chains/' + local.name + '/addresses.yaml', yaml(addresses)],
  ]);
  files.set(
    'chains/' + local.name + '/metadata.yaml',
    schemaComment +
      yaml({
        ...metadata,
        blocks: { ...metadata.blocks, reorgPeriod: local.reorgPeriod },
        index: { from: local.startBlock },
        deployer: { name: 'Popcateum', url: 'https://popcateum.org' },
      }),
  );
  for (const [path, data] of await warpFiles(config, routes))
    files.set(
      path,
      (path.endsWith('-config.yaml') ? schemaComment : '') + yaml(data),
    );
  return files;
}

async function stat(path) {
  return lstat(path).catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

// Check every destination before creating any. No symlink traversal, private
// material, forced overwrites, git staging, remote PRs or signing.
export async function saveNew(root, files, write) {
  const additions = [];
  // Only the exact, byte-identical metadata draft can be promoted to a
  // verified deployment. Never overwrite operator edits or Ethereum entries.
  const draft = chainDir + '/metadata.yaml';
  let promote = false;
  for (const [path, data] of files) {
    const parts = path.split('/');
    assert(
      parts.every(
        (part) =>
          /^[a-zA-Z0-9_.-]+$/.test(part) && part !== '.' && part !== '..',
      ),
      'Invalid Registry path',
    );
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      dir = join(dir, part);
      const entry = await stat(dir);
      assert(
        !entry || entry.isDirectory(),
        'Unsafe Registry directory: ' + part,
      );
    }
    const dest = join(root, path);
    const previous = await stat(dest);
    if (previous) {
      assert(
        previous.isFile() && previous.nlink === 1,
        'Unsafe Registry file: ' + path,
      );
      const old = await read(dest);
      if (old === data) continue;
      assert(
        path === draft &&
          files.has(chainDir + '/addresses.yaml') &&
          old === (await template('metadata.yaml')),
        'Refusing to replace ' + path,
      );
      promote = true;
    } else additions.push(path);
  }
  if (write)
    for (const path of additions) {
      const dest = join(root, path);
      await mkdir(dirname(dest), { recursive: true });
      await writeFile(dest, files.get(path), { flag: 'wx' });
    }
  if (promote) {
    if (write) await writeFile(join(root, draft), files.get(draft));
    additions.push(draft);
  }
  return additions;
}

export async function registry(options) {
  const root = await realpath(options.registry);
  assert(
    (await json(join(root, 'package.json'))).name ===
      '@hyperlane-xyz/registry' &&
      (await lstat(join(root, '.changeset'))).isDirectory(),
    'Select a Hyperlane Registry checkout',
  );
  const metadata = parse(await template('metadata.yaml'));
  const [pop, eth] = (
    await json(new URL('./node.example.json', import.meta.url))
  ).chains;
  matchChain(pop, metadata);
  assert.equal(metadata.rpcUrls[0].http, 'https://dataseed.popcateum.org');
  const existing = await chainInputs(root);
  checkCollision(metadata, existing);
  const canonical = parse(
    await read(join(root, 'chains/ethereum/addresses.yaml')),
  );
  matchChain(eth, existing.ethereum, canonical);
  const config = options.config ? await loadConfig(options.config) : undefined;
  const routes = options.routes ? await json(options.routes) : [];
  if (options.routes)
    assert(
      config && Array.isArray(routes) && routes.length,
      'Specify node config and nonempty route manifest',
    );
  if (config) {
    assert(config.chains.size === 2, 'Expected Popcateum and Ethereum only');
    for (const chain of [pop, eth]) {
      const actual = config.chains.get(chain.name);
      matchChain(
        actual,
        chain === pop ? metadata : existing.ethereum,
        chain === eth ? canonical : undefined,
      );
      assert(
        actual.owner,
        'Expected the reviewed router owner on ' + chain.name,
      );
      assert.equal(
        actual.genesisHash,
        chain.genesisHash,
        'Unexpected mainnet genesis',
      );
    }
  }
  await publicChecks(pop, eth, config);
  const files = new Map([[chainDir + '/logo.svg', await template('logo.svg')]]);
  if (config) {
    const deployed = await withRpc(config, config.chains.keys(), () =>
      deploymentFiles(config, metadata, routes, {
        popcateum: metadata.nativeToken,
        ethereum: existing.ethereum.nativeToken,
      }),
    );
    for (const [path, content] of deployed) files.set(path, content);
  } else files.set(chainDir + '/metadata.yaml', schemaComment + yaml(metadata));
  const scope = config
    ? 'Popcateum Hyperlane Core' +
      (routes.length
        ? ' and ' +
          routes
            .map((r) => r.symbol)
            .sort()
            .join(', ') +
          ' Warp Routes'
        : '')
    : 'Popcateum chain metadata';
  const changeset =
    "---\n'@hyperlane-xyz/registry': minor\n---\n\nadded " + scope + '\n';
  files.set(
    '.changeset/add-popcateum' +
      (config ? '-core' : '') +
      (routes.length ? '-routes' : '') +
      '.md',
    changeset,
  );
  await validateFiles(root, files);
  const additions = await saveNew(root, files, options.write);
  return [
    'Verified public chain IDs, genesis hashes and Ethereum default Merkle hook for 1213.',
    (options.write ? 'Local files added' : 'Dry run') +
      ' (' +
      scope +
      '). No PR or transaction sent.',
    ...additions,
  ].join('\n');
}
