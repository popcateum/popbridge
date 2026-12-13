import { test } from 'node:test';
import assert from 'node:assert/strict';
import { connectWallet, discoverWallets, switchChain } from '../src/wallet.js';

const account = '0x0000000000000000000000000000000000000001';
const pop = {
  chainId: 1213,
  name: 'Popcateum',
  nativeSymbol: 'POP',
  rpcUrl: 'https://rpc.example.invalid',
};

function announce(browser, provider, name, uuid) {
  browser.dispatchEvent(
    new CustomEvent('eip6963:announceProvider', {
      detail: { provider, info: { name, uuid } },
    }),
  );
}

test('injected wallets are discovered without requesting a connection or preferring a brand', () => {
  const browser = new EventTarget();
  const request = () => assert.fail('No RPC during discovery');
  const meta = { request, isMetaMask: true };
  const okx = { request };
  const third = { request };
  browser.okxwallet = okx;
  browser.ethereum = { providers: [meta, okx, meta, null, third], request };
  browser.addEventListener('eip6963:requestProvider', () =>
    announce(browser, okx, 'OKX Wallet', 'id1'),
  );
  let wallets;
  const stop = discoverWallets((list) => {
    wallets = list;
  }, browser);
  assert.deepEqual(
    wallets.map((w) => w.name),
    ['OKX Wallet', 'MetaMask', '브라우저 지갑'],
  );
  const original = wallets[1];
  announce(browser, meta, 'Late metadata', 'id2');
  assert.equal(wallets[1].id, original.id);
  assert.equal(wallets[1].name, 'Late metadata');
  assert.equal(wallets[1].provider, meta);
  announce(browser, { request }, 'Duplicate', 'id2');
  browser.dispatchEvent(new Event('pageshow'));
  assert.equal(wallets.length, 3);
  stop();
  announce(browser, { request }, 'After cleanup', 'id3');
  assert.equal(wallets.length, 3);
});

test('late injection and matching display names keep independent signing objects', async () => {
  const browser = new EventTarget();
  const first = { request: () => assert.fail('Unselected wallet contacted') };
  const second = {
    request: async ({ method }) =>
      method === 'eth_chainId' ? '0x4bd' : [account],
  };
  let wallets = [];
  const stop = discoverWallets((list) => {
    wallets = list;
  }, browser);
  assert.equal(wallets.length, 0);
  browser.ethereum = first;
  browser.dispatchEvent(new Event('ethereum#initialized'));
  assert.equal(wallets.length, 1);
  announce(browser, first, 'EVM wallet', 'one');
  announce(browser, second, 'EVM wallet', 'two');
  announce(browser, { request: false }, 'Bad metadata', 'three');
  assert.deepEqual(
    wallets.map((w) => w.name),
    ['EVM wallet', 'EVM wallet (2)'],
  );
  assert.notEqual(wallets[0].id, wallets[1].id);
  assert.deepEqual(await connectWallet(wallets[1].provider), {
    account,
    chainId: 1213,
  });
  stop();
});

test('only the selected wallet is asked to add an unknown Popcateum network, then switch and reread accounts', async () => {
  const calls = [];
  const raw = {
    request: async ({ method, params }) => {
      calls.push(method);
      if (method === 'wallet_switchEthereumChain') {
        assert.deepEqual(params, [{ chainId: '0x4bd' }]);
        if (calls.length === 1)
          throw Object.assign(new Error('Unknown chain'), { code: 4902 });
      } else if (method === 'wallet_addEthereumChain') {
        assert.deepEqual(params, [
          {
            chainId: '0x4bd',
            chainName: 'Popcateum',
            rpcUrls: [pop.rpcUrl],
            nativeCurrency: { name: 'POP', symbol: 'POP', decimals: 18 },
          },
        ]);
      } else if (method === 'eth_accounts') return [account];
      else if (method === 'eth_chainId') return '0x4bd';
      else assert.fail(method);
    },
  };
  assert.deepEqual(await switchChain(raw, pop), { account, chainId: 1213 });
  assert.deepEqual(calls, [
    'wallet_switchEthereumChain',
    'wallet_addEthereumChain',
    'wallet_switchEthereumChain',
    'eth_accounts',
    'eth_chainId',
  ]);
});

test('a rejected network switch never triggers a second wallet prompt', async () => {
  let calls = 0;
  await assert.rejects(
    switchChain(
      {
        request: async () => {
          calls++;
          throw Object.assign(new Error('Cancelled'), { code: 4001 });
        },
      },
      pop,
    ),
    { code: 4001 },
  );
  assert.equal(calls, 1);
});
