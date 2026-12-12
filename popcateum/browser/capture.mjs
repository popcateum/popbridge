import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { JsonRpcProvider, id } from 'ethers';
import { installLocalWallet, restrictBrowserToLocal } from './wallet.mjs';

const origin = process.env.POPBRIDGE_TEST_URL ?? 'http://127.0.0.1:4181';
const url = new URL(origin);
assert.equal(url.protocol, 'http:');
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname));
const config = await (await fetch(new URL('/api/config', origin))).json();
assert.equal(config.mode, 'local');
const providers = [];
let browser;
try {
  for (const network of config.networks) {
    const rpc = new URL(network.rpcUrl);
    assert.equal(rpc.protocol, 'http:');
    assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(rpc.hostname));
    assert.ok([31337, 31338].includes(network.chainId));
    providers.push(
      new JsonRpcProvider(network.rpcUrl, undefined, { cacheTimeout: -1 }),
    );
  }
  const account = await (await providers[0].getSigner(4)).getAddress();
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1000 },
    timezoneId: 'Asia/Seoul',
  });
  await restrictBrowserToLocal(context);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await installLocalWallet(page, {
    networks: config.networks,
    account,
    initialChainId: config.networks[0].chainId,
  });
  await page.goto(origin);
  await page.getByTestId('wallet-connect').click();
  await page.waitForFunction(
    () => !document.querySelector('[data-testid="wallet-connect"]').disabled,
  );
  let readyTransfer;
  for (const [i, network] of config.networks.entries()) {
    const logs = await providers[i].getLogs({
      address: network.router.address,
      fromBlock: network.startBlock,
      toBlock: 'latest',
      topics: [
        id(
          'BridgeTransfer(bytes32,address,address,uint256,bool,bool,bytes32,uint32)',
        ),
      ],
    });
    let included = false;
    for (const log of logs.toReversed()) {
      const transfer = await (
        await fetch(
          new URL(
            `/api/transfers/${network.key}/${log.transactionHash}`,
            origin,
          ),
        )
      ).json();
      if (transfer.status === 'ready' && !readyTransfer)
        readyTransfer = {
          network: network.key,
          hash: log.transactionHash,
        };
      if (transfer.status !== 'delivered' || included) continue;
      await importTransfer(network.key, log.transactionHash);
      included = true;
    }
  }
  await page.getByTestId('delivery-mode').selectOption('sponsored');
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
    true,
  );
  await page.screenshot({
    path: 'browser/evidence/self-and-sponsored-desktop.png',
    fullPage: true,
  });
  if (readyTransfer) {
    await importTransfer(readyTransfer.network, readyTransfer.hash);
    const item = page.locator(`[data-transfer-id="${readyTransfer.hash}"]`);
    await item.locator('[data-action="prepare-claim"]').click();
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="wallet-connect"]').disabled,
    );
    assert.ok((await item.innerText()).includes('결제 지갑'));
    await page.screenshot({
      path: 'browser/evidence/self-claim-gas-review.png',
      fullPage: true,
    });
  }
  assert.equal(
    await page.evaluate(
      () =>
        window.__walletTest.requests.filter(
          (r) => r.method === 'eth_sendTransaction',
        ).length,
    ),
    0,
  );
  console.log(
    'Captured current desktop and gas-review UI using existing transactions; no transaction sent.',
  );

  async function importTransfer(network, hash) {
    await page.locator('details.lookup').evaluate((element) => {
      element.open = true;
    });
    await page.locator('#lookup-source').selectOption(network);
    await page.locator('#lookup-hash').fill(hash);
    await page.getByTestId('lookup-button').click();
    await page.locator(`[data-transfer-id="${hash}"]`).waitFor();
    await page.waitForFunction(
      () => !document.querySelector('[data-testid="wallet-connect"]').disabled,
    );
    await page.locator('details.lookup').evaluate((element) => {
      element.open = false;
    });
  }
} finally {
  if (browser) await browser.close();
  providers.forEach((provider) => provider.destroy());
}
