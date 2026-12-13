import assert from 'node:assert/strict';
import {
  Contract,
  ZeroAddress,
  getAddress,
  isAddress,
  isHexString,
} from 'ethers';
import { pad, providerFor } from './config.mjs';

const standards = {
  native: 'EvmHypNative',
  collateral: 'EvmHypCollateral',
  synthetic: 'EvmHypSynthetic',
};

function metadata({ name, symbol, decimals }) {
  assert(
    typeof name === 'string' &&
      name.trim() &&
      name.length <= 128 &&
      !/[\p{Cc}\p{Cf}]/u.test(name),
    'Invalid Warp token name',
  );
  assert(
    typeof symbol === 'string' &&
      /^[a-zA-Z0-9][a-zA-Z0-9.]{0,31}$/.test(symbol) &&
      !symbol.endsWith('.'),
    'Invalid Warp token symbol',
  );
  assert(
    Number.isInteger(decimals) && decimals > 0 && decimals < 256,
    'Invalid Warp decimals',
  );
  return { name, symbol, decimals };
}

function address(value) {
  assert(
    isHexString(value, 20) && isAddress(value) && value !== ZeroAddress,
    'Invalid Warp address',
  );
  return getAddress(value);
}

async function readLeg(chain, router, remote, peer, underlying, expected) {
  const provider = providerFor(chain);
  try {
    // PopBridge uses Hyperlane Core's fractional scale interface. Restrict this
    // export to the 1:1, two-chain deployments supported by the launcher.
    const client = new Contract(
      router,
      [
        'function token() view returns (address)',
        'function domains() view returns (uint32[])',
        'function routers(uint32) view returns (bytes32)',
        'function owner() view returns (address)',
        'function hook() view returns (address)',
        'function interchainSecurityModule() view returns (address)',
        'function destinationGas(uint32) view returns (uint256)',
        'function scaleNumerator() view returns (uint256)',
        'function scaleDenominator() view returns (uint256)',
        'function feeRecipient() view returns (address)',
        'function feeHook() view returns (address)',
      ],
      provider,
    );
    const [
      token,
      domains,
      enrolled,
      owner,
      hook,
      ism,
      gas,
      numerator,
      denominator,
      feeRecipient,
      feeHook,
    ] = await Promise.all([
      client.token(),
      client.domains(),
      client.routers(remote.domainId),
      client.owner(),
      client.hook(),
      client.interchainSecurityModule(),
      client.destinationGas(remote.domainId),
      client.scaleNumerator(),
      client.scaleDenominator(),
      client.feeRecipient(),
      client.feeHook(),
    ]);
    assert(token === underlying, 'Wrong Warp token or router type');
    assert(
      domains.length === 1 &&
        domains[0] === BigInt(remote.domainId) &&
        enrolled === pad(peer),
      'Expected a two-chain Warp Route',
    );
    assert(numerator === 1n && denominator === 1n, 'Unsupported Warp scale');
    assert(
      feeRecipient === ZeroAddress && feeHook === ZeroAddress,
      'Custom Warp fees require a reviewed deploy config',
    );

    const type =
      token === ZeroAddress
        ? 'native'
        : token === router
          ? 'synthetic'
          : 'collateral';
    let asset = expected;
    if (type !== 'native') {
      const erc20 = new Contract(
        token,
        [
          'function name() view returns (string)',
          'function symbol() view returns (string)',
          'function decimals() view returns (uint8)',
        ],
        provider,
      );
      const [name, symbol, decimals] = await Promise.all([
        erc20.name(),
        erc20.symbol(),
        erc20.decimals(),
      ]);
      asset = metadata({ name, symbol, decimals: Number(decimals) });
      if (type === 'collateral')
        assert.deepEqual(asset, expected, 'Collateral metadata mismatch');
    }
    assert(asset.decimals === expected.decimals, 'Warp decimals mismatch');

    return {
      core: {
        addressOrDenom: router,
        chainName: chain.name,
        ...(type === 'collateral' && { collateralAddressOrDenom: token }),
        connections: [{ token: `ethereum|${remote.name}|${peer}` }],
        ...asset,
        standard: standards[type],
        tokenType: type,
      },
      deploy: {
        ...asset,
        destinationGas: { [remote.name]: gas.toString() },
        hook,
        interchainSecurityModule: ism,
        mailbox: chain.mailbox,
        owner,
        ...(type === 'collateral' && { token }),
        type,
      },
    };
  } catch (error) {
    // Provider errors can contain the private RPC URL.
    const reason =
      error.code === 'ERR_ASSERTION'
        ? error.message
        : 'RPC or contract call failed';
    throw new Error(`${chain.name} Warp read failed: ${reason}`);
  } finally {
    provider.destroy();
  }
}

// Run after the node preflight (genesis, Mailbox, ISM and router enrollment).
// Each manifest entry describes the backing side once. A reverse transfer is
// another node allowlist entry, not a second deployment in the Registry.
export async function warpFiles(config, routes) {
  assert(Array.isArray(routes), 'Expected a Warp Route array');
  const files = new Map();
  const routers = new Set();
  for (const route of routes) {
    const source = config.chains.get(route.origin);
    const target = config.chains.get(route.destination);
    assert(source && target && source !== target, 'Invalid Warp chain pair');
    const asset = metadata(route);
    const sender = address(route.sender);
    const recipient = address(route.recipient);
    const token =
      route.token === undefined ? ZeroAddress : address(route.token);
    assert(
      token !== sender,
      'Expected a backing token distinct from its router',
    );
    for (const [from, to, local, remote] of [
      [source, target, sender, recipient],
      [target, source, recipient, sender],
    ]) {
      assert(
        config.routes.some(
          (r) =>
            r.origin === from.name &&
            r.destination === to.name &&
            r.sender === local &&
            r.recipient === remote,
        ),
        'Both Warp Route directions must be configured',
      );
      const key = `${from.name}/${local}`;
      assert(!routers.has(key), 'Duplicate Warp router');
      routers.add(key);
    }
    const pair = [source.name, target.name].sort().join('-');
    const path = `deployments/warp_routes/${asset.symbol}/${pair}`;
    assert(!files.has(path + '-config.yaml'), 'Duplicate Warp route ID');
    const legs = await Promise.all([
      readLeg(source, sender, target, recipient, token, asset),
      readLeg(target, recipient, source, sender, recipient, asset),
    ]);
    legs.sort((a, b) => a.core.chainName.localeCompare(b.core.chainName));
    files.set(path + '-config.yaml', { tokens: legs.map((leg) => leg.core) });
    files.set(
      path + '-deploy.yaml',
      Object.fromEntries(legs.map((leg) => [leg.core.chainName, leg.deploy])),
    );
  }
  return files;
}
