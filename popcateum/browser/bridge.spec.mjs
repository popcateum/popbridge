import { test, expect } from '@playwright/test';
import { Contract, JsonRpcProvider, getAddress, parseEther } from 'ethers';
import { installLocalWallet, restrictBrowserToLocal } from './wallet.mjs';

const erc20Abi = ['function balanceOf(address) view returns(uint256)'];
const mailboxAbi = ['function delivered(bytes32) view returns(bool)'];

async function fixture({ page, context, request }) {
  await restrictBrowserToLocal(context);
  const response = await request.get('/api/config');
  expect(response.ok()).toBeTruthy();
  const config = await response.json();
  expect(config.mode).toBe('local');
  for (const n of config.networks) {
    const endpoint = new URL(n.rpcUrl);
    expect(endpoint.protocol).toBe('http:');
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(endpoint.hostname);
    expect([31337, 31338]).toContain(n.chainId);
  }
  const pop = config.networks.find((n) => n.key === 'pop');
  const eth = config.networks.find((n) => n.key === 'eth');
  expect(pop?.chainId).toBe(31337);
  expect(eth?.chainId).toBe(31338);
  const providers = config.networks.map(
    (n) => new JsonRpcProvider(n.rpcUrl, undefined, { cacheTimeout: -1 }),
  );
  const popProvider = providers[config.networks.indexOf(pop)];
  const ethProvider = providers[config.networks.indexOf(eth)];
  const account = await (await popProvider.getSigner(4)).getAddress();
  await installLocalWallet(page, {
    networks: config.networks,
    account,
    initialChainId: pop.chainId,
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await page.getByTestId('wallet-connect').click();
  await expect(page.getByTestId('wallet-connect')).toBeEnabled();
  return {
    config,
    pop,
    eth,
    popProvider,
    ethProvider,
    account,
    errors,
    close() {
      providers.forEach((p) => p.destroy());
    },
  };
}

async function prepare(
  page,
  {
    source = 'pop',
    asset = 'native',
    amount = '1.25',
    recipient,
    mode = 'self',
  },
) {
  await page.getByTestId('source-network').selectOption(source);
  await page.getByTestId('asset-select').selectOption(asset);
  await page.getByTestId('amount').fill(amount);
  await page.getByTestId('recipient').fill(recipient);
  await page.getByTestId('delivery-mode').selectOption(mode);
  const switchButton = page.getByTestId('switch-source');
  if (await switchButton.isVisible()) await switchButton.click();
  await page.getByTestId('quote-button').click();
  const approveButton = page.getByTestId('approve-button');
  await expect
    .poll(
      async () =>
        (await page.getByTestId('send-button').isEnabled()) ||
        ((await approveButton.isVisible()) &&
          (await approveButton.isEnabled())),
    )
    .toBe(true);
  if ((await approveButton.isVisible()) && (await approveButton.isEnabled()))
    await approveButton.click();
  await expect(page.getByTestId('send-button')).toBeEnabled();
}

async function send(page, routerAddress) {
  const before = await page.evaluate(() => window.__walletTest.requests.length);
  await page.getByTestId('send-button').click();
  await expect
    .poll(async () =>
      page.evaluate(
        ({ start, router }) =>
          window.__walletTest.requests
            .slice(start)
            .filter(
              (r) =>
                r.method === 'eth_sendTransaction' &&
                r.params[0].to?.toLowerCase() === router.toLowerCase(),
            )
            .find((r) => r.result)?.result,
        { start: before, router: routerAddress },
      ),
    )
    .toMatch(/^0x[0-9a-fA-F]{64}$/);
  return page.evaluate(
    ({ start, router }) =>
      window.__walletTest.requests
        .slice(start)
        .find(
          (r) =>
            r.method === 'eth_sendTransaction' &&
            r.params[0].to?.toLowerCase() === router.toLowerCase() &&
            r.result,
        ).result,
    { start: before, router: routerAddress },
  );
}

async function observe(request, source, hash, wanted = ['ready', 'delivered']) {
  let result;
  await expect
    .poll(
      async () => {
        const response = await request.get(`/api/transfers/${source}/${hash}`);
        expect(response.ok()).toBeTruthy();
        result = await response.json();
        return result.status;
      },
      { timeout: 30_000 },
    )
    .toMatch(new RegExp(`^(${wanted.join('|')})$`));
  return result;
}

test('self claim switches chain, user pays delivery gas, wrapped POP can return with sponsor', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    const wrappedPop = new Contract(
      f.eth.wrapped.address,
      erc20Abi,
      f.ethProvider,
    );
    const before = await wrappedPop.balanceOf(f.account);
    await prepare(page, { recipient: f.account });
    const sourceHash = await send(page, f.pop.router.address);
    const ready = await observe(request, 'pop', sourceHash, ['ready']);
    await page.locator('[data-action="status"]').first().click();
    await page.locator('[data-action="prepare-claim"]').first().click();
    const claim = page.locator('[data-action="self-claim"]').first();
    await expect(claim).toBeEnabled();
    await claim.click();
    await expect
      .poll(() => wrappedPop.balanceOf(f.account))
      .toBe(before + parseEther('1.25'));
    const delivered = await observe(request, 'pop', sourceHash, ['delivered']);
    const mailbox = new Contract(
      f.eth.mailbox.address,
      mailboxAbi,
      f.ethProvider,
    );
    expect(await mailbox.delivered(ready.messageId)).toBe(true);
    const walletState = await page.evaluate(() => window.__walletTest);
    expect(walletState.switches).toContain(31338);
    const claims = walletState.requests.filter(
      (r) =>
        r.method === 'eth_sendTransaction' &&
        r.params[0].to.toLowerCase() === f.eth.mailbox.address.toLowerCase(),
    );
    expect(claims).toHaveLength(1);
    expect(claims[0].chainId).toBe(31338);
    const claimTx = await f.ethProvider.getTransaction(claims[0].result);
    expect(getAddress(claimTx.from)).toBe(getAddress(f.account));
    expect((await claimTx.wait()).fee).toBeGreaterThan(0n);
    expect(delivered.messageId).toBe(ready.messageId);

    // Return part of the actual representation minted above; sponsor pays destination gas.
    const nativeBefore = await f.popProvider.getBalance(f.account);
    await prepare(page, {
      source: 'eth',
      asset: 'wrapped',
      amount: '0.4',
      recipient: f.account,
      mode: 'sponsored',
    });
    const returnHash = await send(page, f.eth.router.address);
    const returned = await observe(request, 'eth', returnHash, ['delivered']);
    expect(await wrappedPop.balanceOf(f.account)).toBe(
      before + parseEther('0.85'),
    );
    expect(await f.popProvider.getBalance(f.account)).toBe(
      nativeBefore + parseEther('0.4'),
    );
    expect(returned.deliveryHash).toMatch(/^0x[0-9a-fA-F]{64}$/);
    const deliveryTx = await f.popProvider.getTransaction(
      returned.deliveryHash,
    );
    expect(getAddress(deliveryTx.from)).not.toBe(getAddress(f.account));
    expect((await deliveryTx.wait()).fee).toBeGreaterThan(0n);
    await page.locator('[data-action="status"]').first().click();
    await expect(page.getByTestId('wallet-connect')).toBeEnabled();
    await page.screenshot({
      path: 'browser/evidence/self-and-sponsored-desktop.png',
      fullPage: true,
    });
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});

test('sponsored external native ETH is represented on Popcateum without destination wallet request', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    const wrappedEth = new Contract(
      f.pop.wrapped.address,
      erc20Abi,
      f.popProvider,
    );
    const before = await wrappedEth.balanceOf(f.account);
    await prepare(page, {
      source: 'eth',
      amount: '0.35',
      recipient: f.account,
      mode: 'sponsored',
    });
    const marker = await page.evaluate(
      () => window.__walletTest.requests.length,
    );
    const hash = await send(page, f.eth.router.address);
    const status = await observe(request, 'eth', hash, ['delivered']);
    expect(await wrappedEth.balanceOf(f.account)).toBe(
      before + parseEther('0.35'),
    );
    const requests = await page.evaluate(
      (start) => window.__walletTest.requests.slice(start),
      marker,
    );
    expect(
      requests.filter(
        (r) => r.method === 'eth_sendTransaction' && r.chainId === 31337,
      ),
    ).toHaveLength(0);
    expect(
      await new Contract(
        f.pop.mailbox.address,
        mailboxAbi,
        f.popProvider,
      ).delivered(status.messageId),
    ).toBe(true);
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});

test('sponsor minimum rejection preserves self claim and shows who pays destination gas', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    const amount = '0.0000001'; // Below the owned demo's 0.000001 sponsorship floor.
    const wrappedPop = new Contract(
      f.eth.wrapped.address,
      erc20Abi,
      f.ethProvider,
    );
    const before = await wrappedPop.balanceOf(f.account);
    await prepare(page, { amount, recipient: f.account, mode: 'sponsored' });
    const hash = await send(page, f.pop.router.address);
    const status = await observe(request, 'pop', hash, ['ready']);
    expect(status.sponsorReason).toBe('minimum');
    const item = page.locator('[data-transfer-id="' + hash + '"]');
    await item.locator('[data-action="status"]').click();
    await expect(item).toContainText('최소 금액');
    await item.locator('[data-action="prepare-claim"]').click();
    await expect(item).toContainText('ETH');
    await item.locator('[data-action="self-claim"]').click();
    await expect
      .poll(() => wrappedPop.balanceOf(f.account))
      .toBe(before + parseEther(amount));
    const delivery = await observe(request, 'pop', hash, ['delivered']);
    expect(
      getAddress(
        (await f.ethProvider.getTransaction(delivery.deliveryHash)).from,
      ),
    ).toBe(getAddress(f.account));
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});

test('invalid recipient and zero amount cannot submit a transaction', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    await page.getByTestId('amount').fill('1');
    await page
      .getByTestId('recipient')
      .fill('0x0000000000000000000000000000000000000000');
    const quote = page.getByTestId('quote-button');
    if (await quote.isEnabled()) await quote.click();
    await expect(page.getByTestId('send-button')).toBeDisabled();
    await page.getByTestId('recipient').fill(f.account);
    await page.getByTestId('amount').fill('0');
    if (await quote.isEnabled()) await quote.click();
    await expect(page.getByTestId('send-button')).toBeDisabled();
    expect(
      await page.evaluate(
        () =>
          window.__walletTest.requests.filter(
            (r) => r.method === 'eth_sendTransaction',
          ).length,
      ),
    ).toBe(0);
  } finally {
    f.close();
  }
});

test('wallet rejection spends no gas and an edited amount invalidates the quote', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    await prepare(page, { amount: '0.08', recipient: f.account });
    await page.getByTestId('amount').fill('0.09');
    await expect(page.getByTestId('send-button')).toBeDisabled();
    await prepare(page, { amount: '0.08', recipient: f.account });
    const nonceBefore = await f.popProvider.getTransactionCount(f.account);
    await page.evaluate(() => {
      window.__walletTest.rejectNextTransaction = true;
    });
    await page.getByTestId('send-button').click();
    await expect(page.getByRole('alert')).toContainText('취소');
    expect(await f.popProvider.getTransactionCount(f.account)).toBe(
      nonceBefore,
    );
    expect(
      await page.evaluate(
        () =>
          window.__walletTest.requests.filter(
            (r) => r.method === 'eth_sendTransaction' && r.result,
          ).length,
      ),
    ).toBe(0);
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});

test('lost broadcast response blocks duplicates and recovers the exact source transaction', async ({
  page,
  context,
  request,
}) => {
  const f = await fixture({ page, context, request });
  try {
    await prepare(page, { amount: '0.07', recipient: f.account });
    await page.evaluate(() => {
      window.__walletTest.loseNextResponse = true;
    });
    await page.getByTestId('send-button').click();
    await expect
      .poll(() => page.evaluate(() => window.__walletTest.lostTransactionHash))
      .toMatch(/^0x[0-9a-fA-F]{64}$/);
    const hash = await page.evaluate(
      () => window.__walletTest.lostTransactionHash,
    );
    await expect(page.getByTestId('send-button')).toBeDisabled();
    await page.locator('[data-recovery]').first().fill(hash);
    await page.locator('[data-action="recover"]').first().click();
    const ready = await observe(request, 'pop', hash, ['ready']);
    await page
      .locator('[data-transfer-id="' + hash + '"] [data-action="status"]')
      .click();
    await expect(
      page.locator(
        '[data-transfer-id="' + hash + '"] [data-action="prepare-claim"]',
      ),
    ).toBeEnabled();
    expect(ready.recipient.toLowerCase()).toBe(f.account.toLowerCase());
    expect(ready.amount).toBe(String(parseEther('0.07')));
    expect(
      await page.evaluate(
        () =>
          window.__walletTest.requests.filter(
            (r) => r.method === 'eth_sendTransaction',
          ).length,
      ),
    ).toBe(1);
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});

test('mobile form has no horizontal overflow and keeps signing controls visible', async ({
  page,
  context,
  request,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await fixture({ page, context, request });
  try {
    await expect(page.getByTestId('amount')).toBeVisible();
    await expect(page.getByTestId('recipient')).toBeVisible();
    await expect(page.getByTestId('delivery-mode')).toBeVisible();
    await expect(page.getByTestId('send-button')).toBeDisabled();
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    await page.screenshot({
      path: 'browser/evidence/mobile-390.png',
      fullPage: true,
    });
    expect(f.errors).toEqual([]);
  } finally {
    f.close();
  }
});
