import { test, expect } from '@playwright/test';
import { Contract, JsonRpcProvider, getAddress, parseEther } from 'ethers';
import { installLocalWallets, restrictBrowserToLocal } from './wallet.mjs';

async function fixture({ page, context, request }, legacyOnly = false) {
  await restrictBrowserToLocal(context);
  const response = await request.get('/api/config');
  expect(response.ok()).toBeTruthy();
  const config = await response.json();
  expect(config.mode).toBe('local');
  for (const network of config.networks) {
    const url = new URL(network.rpcUrl);
    expect(url.protocol).toBe('http:');
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(url.hostname);
    expect([31337, 31338]).toContain(network.chainId);
  }
  const pop = config.networks.find((network) => network.key === 'pop');
  const eth = config.networks.find((network) => network.key === 'eth');
  expect(pop?.chainId).toBe(31337);
  expect(eth?.chainId).toBe(31338);
  const popProvider = new JsonRpcProvider(pop.rpcUrl, undefined, {
    cacheTimeout: -1,
  });
  const ethProvider = new JsonRpcProvider(eth.rpcUrl, undefined, {
    cacheTimeout: -1,
  });
  const okxAccount = await (await popProvider.getSigner(4)).getAddress();
  const metamaskAccount = await (await popProvider.getSigner(5)).getAddress();
  const metamask = {
    id: 'metamask',
    kind: 'metamask',
    name: 'MetaMask',
    account: metamaskAccount,
    initialChainId: 31337,
    announce: !legacyOnly,
  };
  const wallets = legacyOnly
    ? [metamask]
    : [
        {
          id: 'okx',
          kind: 'okx',
          name: 'OKX Wallet',
          account: okxAccount,
          initialChainId: 31337,
          announce: true,
        },
        metamask,
      ];
  await installLocalWallets(page, {
    networks: config.networks,
    wallets,
    legacyProviderId: legacyOnly ? 'metamask' : 'okx',
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await expect(page.getByTestId('source-network')).toBeEnabled();
  return {
    pop,
    eth,
    popProvider,
    ethProvider,
    okxAccount,
    metamaskAccount,
    errors,
    close() {
      popProvider.destroy();
      ethProvider.destroy();
    },
  };
}

async function connect(page, label) {
  if (label) await page.locator('#wallet-select').selectOption({ label });
  await page.getByTestId('wallet-connect').click();
  await expect(page.getByTestId('wallet-connect')).toBeEnabled();
}

async function quoteNative(page, amount) {
  await page.getByTestId('source-network').selectOption('pop');
  await page.getByTestId('asset-select').selectOption('native');
  await page.getByTestId('amount').fill(amount);
  await page.getByTestId('delivery-mode').selectOption('self');
  await page.getByTestId('quote-button').click();
  await expect(page.getByTestId('send-button')).toBeEnabled();
}

test('EIP-6963-only MetaMask sends POP and self-claims while installed OKX receives no signing request', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    await expect(page.locator('#wallet-select')).toBeVisible();
    await expect(page.locator('#wallet-select')).toHaveValue('');
    expect(
      await page.evaluate(
        () =>
          window.ethereum === window.okxwallet && !window.ethereum.isMetaMask,
      ),
    ).toBe(true);
    await connect(page, 'MetaMask');
    await expect(page.getByTestId('recipient')).toHaveValue(f.metamaskAccount);
    const wrapped = new Contract(
      f.eth.wrapped.address,
      ['function balanceOf(address) view returns(uint256)'],
      f.ethProvider,
    );
    const before = await wrapped.balanceOf(f.metamaskAccount);
    await quoteNative(page, '0.16');
    await page.getByTestId('send-button').click();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            window.__walletTests.metamask.requests.find(
              (r) => r.method === 'eth_sendTransaction' && r.result,
            )?.result,
        ),
      )
      .toMatch(/^0x[0-9a-fA-F]{64}$/);
    const sourceHash = await page.evaluate(
      () =>
        window.__walletTests.metamask.requests.find(
          (r) => r.method === 'eth_sendTransaction' && r.result,
        ).result,
    );
    expect(
      getAddress((await f.popProvider.getTransaction(sourceHash)).from),
    ).toBe(getAddress(f.metamaskAccount));
    await expect
      .poll(async () => {
        const response = await request.get(`/api/transfers/pop/${sourceHash}`);
        expect(response.ok()).toBeTruthy();
        return (await response.json()).status;
      })
      .toBe('ready');
    const item = page.locator(`[data-transfer-id="${sourceHash}"]`);
    await item.locator('[data-action="status"]').click();
    await item.locator('[data-action="prepare-claim"]').click();
    await item.locator('[data-action="self-claim"]').click();
    await expect
      .poll(() => wrapped.balanceOf(f.metamaskAccount))
      .toBe(before + parseEther('0.16'));
    await expect(page.getByTestId('wallet-connect')).toBeEnabled();
    const requests = await page.evaluate(() => ({
      metamask: window.__walletTests.metamask.requests,
      okx: window.__walletTests.okx.requests,
      switches: window.__walletTests.metamask.switches,
    }));
    expect(requests.okx).toEqual([]);
    expect(requests.switches).toContain(31338);
    const signed = requests.metamask.filter(
      (r) => r.method === 'eth_sendTransaction',
    );
    expect(signed).toHaveLength(2);
    expect(signed.map((r) => r.chainId)).toEqual([31337, 31338]);
    expect(getAddress(signed[1].params[0].to)).toBe(
      getAddress(f.eth.mailbox.address),
    );
    expect(
      getAddress((await f.ethProvider.getTransaction(signed[1].result)).from),
    ).toBe(getAddress(f.metamaskAccount));
    await page.screenshot({
      path: 'browser/evidence/metamask-self-claim.png',
      fullPage: true,
    });
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});

test('switching MetaMask to OKX clears recipient and quote and detaches prior provider listeners', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    await connect(page, 'MetaMask');
    await expect(page.getByTestId('recipient')).toHaveValue(f.metamaskAccount);
    await quoteNative(page, '0.12');
    await page.locator('#wallet-select').selectOption({ label: 'OKX Wallet' });
    await expect(page.getByTestId('recipient')).toHaveValue('');
    await expect(page.getByTestId('send-button')).toBeDisabled();
    await expect(page.locator('#receive-amount')).toHaveText('—');
    await connect(page);
    await expect(page.getByTestId('recipient')).toHaveValue(f.okxAccount);
    const listeners = await page.evaluate(() => ({
      old: window.__walletTests.metamask.listenerCounts,
      selected: window.__walletTests.okx.listenerCounts,
    }));
    for (const event of ['accountsChanged', 'chainChanged', 'disconnect']) {
      expect(listeners.old[event]).toBe(0);
      expect(listeners.selected[event]).toBe(1);
    }
    await page.evaluate(() => {
      window.__walletTests.metamask.emit('accountsChanged', []);
      window.__walletTests.metamask.emit('chainChanged', '0x7a6a');
      window.__walletTests.metamask.emit('disconnect');
    });
    await expect(page.getByTestId('recipient')).toHaveValue(f.okxAccount);
    await quoteNative(page, '0.1');
    await page.evaluate(() =>
      window.__walletTests.okx.emit('accountsChanged', []),
    );
    await expect(page.getByTestId('send-button')).toBeDisabled();
    await expect(page.getByTestId('wallet-connect')).toContainText('연결');
    expect(
      await page.evaluate(
        () =>
          Object.values(window.__walletTests)
            .flatMap((state) => state.requests)
            .filter((r) => r.method === 'eth_sendTransaction').length,
      ),
    ).toBe(0);
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});

test('legacy MetaMask window.ethereum fallback connects without an EIP-6963 announcement', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request }, true);
  try {
    expect(
      await page.evaluate(
        () => window.ethereum.isMetaMask && !window.okxwallet,
      ),
    ).toBe(true);
    await expect(page.locator('#wallet-select')).toBeHidden();
    await expect(page.getByTestId('wallet-connect')).toHaveText(
      'MetaMask 연결',
    );
    await connect(page);
    await expect(page.getByTestId('recipient')).toHaveValue(f.metamaskAccount);
    await quoteNative(page, '0.05');
    const requests = await page.evaluate(
      () => window.__walletTests.metamask.requests,
    );
    expect(
      requests.filter((r) => r.method === 'eth_requestAccounts'),
    ).toHaveLength(1);
    expect(requests.some((r) => r.method === 'eth_estimateGas')).toBe(true);
    expect(
      requests.filter((r) => r.method === 'eth_sendTransaction'),
    ).toHaveLength(0);
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});
