import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import {
  ZeroAddress,
  formatEther,
  getAddress,
  parseEther,
  toQuantity,
} from 'ethers';

const minimumBalance = parseEther('10');
const expectedNetworks = [
  { key: 'pop', chainId: 31337, domain: 1213, symbol: 'POP' },
  { key: 'eth', chainId: 31338, domain: 1, symbol: 'ETH' },
];

function checkedPort(port) {
  assert(
    Number.isSafeInteger(port) && port > 0 && port <= 65535,
    'Port must be an integer between 1 and 65535',
  );
  return port;
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert(response.ok, `Local endpoint returned HTTP ${response.status}`);
  return response.json();
}

function checkedRpcUrl(value) {
  const url = new URL(value);
  assert(
    url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === '/',
    'Demo RPC must be http://127.0.0.1:<port> without credentials or a path',
  );
  checkedPort(Number(url.port));
  return url.href;
}

/** No keys or value transfers: only the local Anvil development-state RPC is used. */
export async function fundDemo(publicAddress, { port = 4180 } = {}) {
  const address = getAddress(publicAddress);
  assert(
    address !== ZeroAddress,
    'A nonzero public wallet address is required',
  );
  checkedPort(port);
  const manifest = await fetchJson(`http://127.0.0.1:${port}/api/config`);
  assert.equal(
    manifest.mode,
    'local',
    'Funding is available only for a running local demo',
  );
  assert.equal(
    manifest.networks?.length,
    2,
    'Expected exactly two local demo networks',
  );

  // Validate every configured target before contacting any RPC endpoint.
  const networks = expectedNetworks.map((expected, index) => {
    const network = manifest.networks[index];
    assert.equal(network.key, expected.key, 'Unexpected demo network');
    assert.equal(network.chainId, expected.chainId, 'Unexpected demo chain ID');
    assert.equal(network.domain, expected.domain, 'Unexpected demo domain');
    assert.equal(
      network.nativeSymbol,
      expected.symbol,
      'Unexpected demo asset',
    );
    assert(
      /^0x[0-9a-fA-F]{64}$/.test(network.genesisHash),
      'Demo genesis hash required',
    );
    return {
      ...expected,
      genesisHash: network.genesisHash.toLowerCase(),
      rpcUrl: checkedRpcUrl(network.rpcUrl),
    };
  });

  let requestId = 0;
  async function rpc(network, method, params = []) {
    const id = ++requestId;
    const result = await fetchJson(network.rpcUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    assert.equal(result.jsonrpc, '2.0', 'Invalid local JSON-RPC response');
    assert.equal(result.id, id, 'Mismatched local JSON-RPC response');
    assert(!result.error, `Local ${method} request failed`);
    assert(Object.hasOwn(result, 'result'), 'Missing local JSON-RPC result');
    return result.result;
  }
  async function verify(network) {
    const chainId = await rpc(network, 'eth_chainId');
    assert.equal(
      BigInt(chainId),
      BigInt(network.chainId),
      'Connected demo chain ID mismatch',
    );
    const genesis = await rpc(network, 'eth_getBlockByNumber', ['0x0', false]);
    assert.equal(
      genesis?.hash?.toLowerCase(),
      network.genesisHash,
      'Connected demo genesis mismatch',
    );
    const version = await rpc(network, 'web3_clientVersion');
    assert(
      typeof version === 'string' && /^anvil(?:\/|\s|$)/i.test(version),
      'Connected demo client must be Anvil',
    );
  }

  // Both nodes must pass before the first balance mutation.
  for (const network of networks) await verify(network);
  const results = [];
  for (const network of networks) {
    await verify(network);
    const before = BigInt(
      await rpc(network, 'eth_getBalance', [address, 'latest']),
    );
    const funded = before < minimumBalance;
    if (funded)
      await rpc(network, 'anvil_setBalance', [
        address,
        toQuantity(minimumBalance),
      ]);
    const balance = BigInt(
      await rpc(network, 'eth_getBalance', [address, 'latest']),
    );
    assert(
      balance >= minimumBalance,
      'Demo balance top-up did not reach 10 test coins',
    );
    results.push({
      key: network.key,
      chainId: network.chainId,
      symbol: network.symbol,
      balance: formatEther(balance),
      funded,
    });
  }
  return { address, networks: results };
}

async function main(args) {
  assert(
    args.length === 1 || (args.length === 3 && args[1] === '--port'),
    'Usage: node scripts/fund-demo.mjs <public address> [--port 4180]',
  );
  if (args.length === 3)
    assert(/^\d+$/.test(args[2]), 'Port must contain only decimal digits');
  const result = await fundDemo(args[0], {
    port: args.length === 3 ? Number(args[2]) : 4180,
  });
  console.log(`Local demo wallet ${result.address}`);
  for (const network of result.networks) {
    console.log(
      `${network.chainId}: ${network.balance} test ${network.symbol} (${network.funded ? 'topped up' : 'already funded'})`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`Demo funding failed: ${error.message}`);
    process.exitCode = 1;
  }
}
