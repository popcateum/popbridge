import assert from 'node:assert/strict';

/** Existing single-wallet fixture; public request state remains window.__walletTest. */
export async function installLocalWallet(
  page,
  { networks, account, initialChainId },
) {
  return installLocalWallets(page, {
    networks,
    wallets: [
      {
        id: 'okx',
        kind: 'okx',
        account,
        initialChainId,
        name: 'OKX Wallet · local test',
        announce: true,
      },
    ],
    legacyProviderId: 'okx',
  });
}

/** Test-only independent EIP-1193 providers. No keys; owned Anvil accounts only. */
export async function installLocalWallets(
  page,
  { networks, wallets, legacyProviderId = null },
) {
  const endpoints = new Map();
  for (const network of networks) {
    const url = new URL(network.rpcUrl);
    assert.equal(url.protocol, 'http:');
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
    assert.ok([31337, 31338].includes(network.chainId));
    endpoints.set(network.chainId, url.href);
  }
  assert.ok(wallets.length > 0);
  const definitions = new Map();
  for (const wallet of wallets) {
    assert.ok(['okx', 'metamask'].includes(wallet.kind));
    assert.ok(wallet.id && wallet.name && !definitions.has(wallet.id));
    assert.match(wallet.account, /^0x[0-9a-fA-F]{40}$/);
    assert.ok(endpoints.has(wallet.initialChainId));
    definitions.set(wallet.id, wallet);
  }
  assert.ok(legacyProviderId === null || definitions.has(legacyProviderId));
  let rpcId = 0;
  const readMethods = new Set([
    'eth_chainId',
    'eth_blockNumber',
    'eth_getBlockByNumber',
    'eth_getBlockByHash',
    'eth_getBalance',
    'eth_getCode',
    'eth_call',
    'eth_estimateGas',
    'eth_getTransactionByHash',
    'eth_getTransactionReceipt',
    'eth_getTransactionCount',
    'eth_gasPrice',
    'eth_maxPriorityFeePerGas',
    'eth_feeHistory',
    'eth_getLogs',
    'eth_getStorageAt',
    'net_version',
  ]);
  await page.exposeFunction(
    '__popbridgeLocalRpc',
    async ({ walletId, chainId, method, params = [] }) => {
      const wallet = definitions.get(walletId);
      const endpoint = endpoints.get(chainId);
      assert.ok(wallet, 'Unknown test wallet');
      assert.ok(endpoint, 'Unknown test chain');
      assert.ok(
        readMethods.has(method) || method === 'eth_sendTransaction',
        `Forbidden test-wallet RPC: ${method}`,
      );
      if (method === 'eth_sendTransaction') {
        const tx = params[0];
        assert.equal(
          tx.from.toLowerCase(),
          wallet.account.toLowerCase(),
          'Unexpected signing account',
        );
        assert.ok(
          tx.to && /^0x[0-9a-fA-F]{40}$/.test(tx.to),
          'Contract deployment through UI is forbidden',
        );
        if (tx.chainId !== undefined)
          assert.equal(
            Number(BigInt(tx.chainId)),
            chainId,
            'Transaction chain binding mismatch',
          );
      }
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
        signal: AbortSignal.timeout(20_000),
      });
      assert.ok(response.ok, `Local RPC returned ${response.status}`);
      const result = await response.json();
      if (result.error)
        throw new Error(`Local RPC ${method}: ${result.error.message}`);
      return result.result;
    },
  );
  await page.addInitScript(
    ({ networks, wallets, legacyProviderId }) => {
      const providers = new Map();
      const states = {};
      for (const [index, definition] of wallets.entries()) {
        const { id, kind, account, initialChainId } = definition;
        let selected = initialChainId;
        let connected = false;
        const listeners = new Map();
        const state = {
          requests: [],
          switches: [],
          listenerCounts: {},
          rejectNextTransaction: false,
          loseNextResponse: false,
        };
        const emit = (name, ...args) => {
          for (const callback of listeners.get(name) ?? []) callback(...args);
        };
        state.emit = emit;
        const provider = {
          ...(kind === 'okx' ? { isOkxWallet: true } : { isMetaMask: true }),
          on(name, callback) {
            const set = listeners.get(name) ?? new Set();
            set.add(callback);
            listeners.set(name, set);
            state.listenerCounts[name] = set.size;
            return provider;
          },
          removeListener(name, callback) {
            listeners.get(name)?.delete(callback);
            state.listenerCounts[name] = listeners.get(name)?.size ?? 0;
            return provider;
          },
          async request({ method, params = [] }) {
            const request = { method, chainId: selected, params };
            state.requests.push(request);
            if (method === 'eth_requestAccounts') {
              connected = true;
              return [account];
            }
            if (method === 'eth_accounts') return connected ? [account] : [];
            if (method === 'eth_chainId') return `0x${selected.toString(16)}`;
            if (method === 'wallet_switchEthereumChain') {
              const requested = Number(BigInt(params[0].chainId));
              if (!networks.some((n) => n.chainId === requested))
                throw Object.assign(new Error('Unknown test chain'), {
                  code: 4902,
                });
              selected = requested;
              state.switches.push(requested);
              emit('chainChanged', `0x${selected.toString(16)}`);
              return null;
            }
            if (method === 'wallet_addEthereumChain') {
              const requested = networks.find(
                (n) => n.chainId === Number(BigInt(params[0].chainId)),
              );
              if (
                !requested ||
                params[0].rpcUrls?.some(
                  (url) => new URL(url).href !== new URL(requested.rpcUrl).href,
                )
              )
                throw new Error('Cannot add non-fixture network');
              return null;
            }
            if (
              method === 'eth_sendTransaction' &&
              state.rejectNextTransaction
            ) {
              state.rejectNextTransaction = false;
              throw Object.assign(new Error('User rejected request'), {
                code: 4001,
              });
            }
            const result = await window.__popbridgeLocalRpc({
              walletId: id,
              chainId: selected,
              method,
              params,
            });
            request.result = result;
            if (method === 'eth_sendTransaction' && state.loseNextResponse) {
              state.loseNextResponse = false;
              state.lostTransactionHash = result;
              throw new Error('Test transport lost the broadcast response');
            }
            return result;
          },
        };
        providers.set(id, provider);
        states[id] = state;
        const announce = () =>
          window.dispatchEvent(
            new CustomEvent('eip6963:announceProvider', {
              detail: {
                info: {
                  uuid: `9a35030b-3a84-4978-a5c5-afbb911a072${index}`,
                  name: definition.name,
                  rdns: kind === 'metamask' ? 'io.metamask' : 'com.okex.wallet',
                  icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><rect width="20" height="20"/></svg>',
                },
                provider,
              },
            }),
          );
        if (definition.announce) {
          window.addEventListener('eip6963:requestProvider', announce);
          announce();
        }
      }
      if (legacyProviderId !== null)
        window.ethereum = providers.get(legacyProviderId);
      const okx = wallets.find((wallet) => wallet.kind === 'okx');
      if (okx) window.okxwallet = providers.get(okx.id);
      window.__walletTests = states;
      window.__walletTest = states[wallets[0].id];
    },
    { networks, wallets, legacyProviderId },
  );
}

export async function restrictBrowserToLocal(context) {
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (
      ['data:', 'blob:'].includes(url.protocol) ||
      ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
    )
      return route.continue();
    return route.abort('blockedbyclient');
  });
}
