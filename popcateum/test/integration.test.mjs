import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseEther, Wallet } from 'ethers';
import { fixture } from '../lib/fixture.mjs';
import { engine, openStore } from '../lib/engine.mjs';
import { reserve, policyFor } from '../lib/budget.mjs';
import {
  attest,
  observe,
  verifyChain,
  finalizedHeight,
} from '../lib/proofs.mjs';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';

test('Two real Hyperlane mailboxes, both origin assets and both gas modes', async (t) => {
  const f = await fixture();
  t.after(() => f.close());
  let service = engine(f);
  t.after(() => service.close());
  const [pop, eth] = f.networks;
  const user = await pop.provider.getSigner(4);
  const recipient = await user.getAddress();
  const amount = parseEther('2');
  const submit = async (src, wrapped, sponsored, value = amount) => {
    const wallet = await src.provider.getSigner(4);
    const { wrappedToken, router } = src.contracts;
    if (wrapped)
      await (
        await wrappedToken.connect(wallet).approve(router.target, value)
      ).wait();
    return (
      await router.connect(wallet).send(wrapped, recipient, value, sponsored, {
        value: wrapped ? 0 : value,
      })
    ).wait();
  };
  async function move(src, dst, wrapped, sponsored) {
    const destUser = await dst.provider.getSigner(4);
    const before = await dst.provider.getBalance(recipient);
    const relay = await dst.relayer.getAddress();
    const startGas = await dst.provider.getBalance(relay);
    const initial = await dst.contracts.wrappedToken.balanceOf(recipient);
    const receipt = await submit(src, wrapped, sponsored);
    await service.tick();
    let info = service.lookup(src.config.key, receipt.hash);
    const mailbox = dst.contracts.core.mailbox;
    assert(info.metadata, 'signatures missing');
    if (!sponsored) {
      assert.equal(info.status, 'ready');
      assert.equal(await mailbox.delivered(info.messageId), false);
      assert.equal(await dst.provider.getBalance(relay), startGas);
      await (
        await mailbox.connect(destUser).process(info.metadata, info.message)
      ).wait();
    }
    await service.tick();
    info = service.lookup(src.config.key, receipt.hash);
    assert.equal(info.status, 'delivered', info.sponsorReason);
    const delivery = await dst.provider.getTransactionReceipt(
      info.deliveryHash,
    );
    assert.equal(delivery.from, sponsored ? relay : recipient);
    assert.equal(
      await dst.provider.getBalance(relay),
      startGas - (sponsored ? delivery.fee : 0n),
    );
    assert.equal(
      await dst.provider.getBalance(recipient),
      before + (wrapped ? amount : 0n) - (sponsored ? 0n : delivery.fee),
    );
    assert.equal(
      await dst.contracts.wrappedToken.balanceOf(recipient),
      initial + (wrapped ? 0n : amount),
    );
    await assert.rejects(
      mailbox.process.staticCall(info.metadata, info.message),
    );
    assert.equal(
      await src.contracts.router.nativeLocked(),
      await dst.contracts.wrappedToken.totalSupply(),
    );
    assert.equal(
      await dst.contracts.router.nativeLocked(),
      await src.contracts.wrappedToken.totalSupply(),
    );
    return info;
  }
  await t.test(
    'POP lock, pay ETH to claim bPOP, sponsor pays POP on redemption',
    async () => {
      await move(pop, eth, false, false);
      await move(eth, pop, true, true);
    },
  );
  await t.test(
    'ETH lock, sponsor pays POP to mint bETH, pay ETH to redeem',
    async () => {
      await move(eth, pop, false, true);
      await move(pop, eth, true, false);
    },
  );
  await t.test(
    'unsupported sponsor cost retains full collateral and a working self claim after restart',
    async () => {
      const prev = eth.policy;
      eth.policy = { ...prev, maxPrice: 1n };
      const sent = await submit(pop, false, true);
      await service.tick();
      const info = service.lookup('pop', sent.hash);
      assert.equal(info.status, 'ready');
      assert.equal(info.sponsorReason, 'gas-price');
      service.close();
      service = engine(f);
      eth.policy = prev;
      await service.tick();
      assert.equal(service.lookup('pop', sent.hash).sponsorReason, 'gas-price');
      assert.equal(
        await eth.contracts.core.mailbox.delivered(info.messageId),
        false,
      );
      const wallet = await eth.provider.getSigner(4);
      await (
        await eth.contracts.core.mailbox
          .connect(wallet)
          .process(info.metadata, info.message)
      ).wait();
      await service.tick();
      assert.equal(service.lookup('pop', sent.hash).status, 'delivered');
      assert.equal(
        await eth.contracts.wrappedToken.balanceOf(recipient),
        amount,
      );
      assert.equal(await pop.contracts.router.nativeLocked(), amount);
    },
  );
  await t.test(
    'independent signature publishers, one signer never enough, no API call pays gas',
    async () => {
      service.close();
      service = engine({ ...f, validators: [] });
      const sent = await submit(eth, false, false);
      const item = await observe(
        eth,
        pop,
        sent.hash,
        await finalizedHeight(eth),
      );
      const folder = join(f.directory, 'signatures');
      await attest(item, f.validators[0], folder);
      await service.tick();
      assert.equal(service.lookup('eth', sent.hash).status, 'pending');
      const other = engine({
        ...f,
        validatorOnly: true,
        validators: [f.validators[2]],
        directory: join(f.directory, 'separate'),
        signatures: folder,
      });
      try {
        await other.tick();
      } finally {
        other.close();
      }
      await service.tick();
      assert.equal(service.lookup('eth', sent.hash).status, 'ready');
      assert(!(await pop.contracts.core.mailbox.delivered(item.messageId)));
    },
  );
  await t.test(
    'wrong genesis or contract code and an unfinalized receipt fail closed',
    async () => {
      await assert.rejects(
        verifyChain({ ...pop, config: { ...pop.config, genesisHash: '0x00' } }),
        /genesis/,
      );
      await assert.rejects(
        verifyChain({
          ...pop,
          config: {
            ...pop.config,
            router: { ...pop.config.router, codeHash: '0x00' },
          },
        }),
        /bytecode/,
      );
      const sent = await submit(pop, false, false);
      await assert.rejects(
        observe(pop, eth, sent.hash, sent.blockNumber - 1),
        /finalized/,
      );
      await assert.rejects(
        finalizedHeight({
          config: { chainId: 1213 },
          provider: {
            getBlock: async (tag) =>
              tag === 'finalized' ? null : { number: 99 },
          },
        }),
        /finalized/,
      );
    },
  );
});

test('pilot policy sponsors only the approved origin wallet and uses the funded destination signing key once per day', async (t) => {
  const f = await fixture();
  t.after(f.close);
  const [pop, eth] = f.networks;
  const pilot = JSON.parse(
    await readFile(
      new URL('../config/sponsor.example.json', import.meta.url),
      'utf8',
    ),
  );
  const approved = await pop.provider.getSigner(2);
  const other = await pop.provider.getSigner(3);
  const receiver = Wallet.createRandom().address;
  assert.equal(policyFor(pilot.eth), null);
  eth.policy = policyFor({
    ...pilot.eth,
    enabled: true,
    allowedSenders: [await approved.getAddress()],
  });
  eth.relayer = Wallet.createRandom().connect(eth.provider);
  const app = engine(f);
  t.after(() => app.close());
  const amount = parseEther('0.01');
  async function send(sender) {
    const tx = await pop.contracts.router
      .connect(sender)
      .send(false, receiver, amount, true, { value: amount });
    await tx.wait();
    await app.tick();
    await app.tick();
    return app.lookup('pop', tx.hash);
  }
  assert.equal((await send(other)).sponsorReason, 'not-eligible');
  assert.equal((await send(approved)).sponsorReason, 'low-balance');
  const funding = parseEther(pilot.eth.dailyBudget);
  const depositor = await eth.provider.getSigner(0);
  await (
    await depositor.sendTransaction({ to: eth.relayer.address, value: funding })
  ).wait();
  const success = await send(approved);
  assert.equal(success.status, 'delivered', success.sponsorReason);
  const receipt = await eth.provider.getTransactionReceipt(
    success.deliveryHash,
  );
  assert.equal(receipt.from, eth.relayer.address);
  assert.equal((await send(approved)).sponsorReason, 'sender-limit');
  assert.equal(
    await eth.provider.getBalance(eth.relayer.address),
    funding - receipt.fee,
  );
  assert.equal(await eth.provider.getTransactionCount(eth.relayer.address), 1);
  assert.equal(await eth.contracts.wrappedToken.balanceOf(receiver), amount);
  assert.equal(await eth.provider.getBalance(receiver), 0n);
});

test('sponsorship is opt-in and the daily and sender ceilings are checked atomically', () => {
  const db = openStore(':memory:');
  try {
    assert.equal(policyFor({}), null);
    assert.throws(
      () =>
        policyFor({
          enabled: true,
          allowedSenders: [],
          maxGas: 500000,
          maxGasPriceGwei: '5',
          dailyBudget: '0.1',
          maxCost: '0.01',
          perSenderPerDay: 2,
          minAmount: '0.01',
        }),
      /allowlist/,
    );
    const p = { perSender: 1, perTransfer: 10n, daily: 15n };
    const item = { messageId: 'a', sender: Wallet.createRandom().address };
    const second = { messageId: 'b', sender: Wallet.createRandom().address };
    assert.equal(reserve(db, 'pop', item, p, 10n, 0), null);
    assert.equal(reserve(db, 'pop', item, p, 10n, 0), 'already-attempted');
    assert.equal(
      reserve(db, 'pop', { ...item, messageId: 'c' }, p, 1n, 0),
      'sender-limit',
    );
    assert.equal(reserve(db, 'pop', second, p, 8n, 0), 'budget-limit');
    assert.equal(reserve(db, 'pop', second, p, 8n, 86400000), null);
  } finally {
    db.close();
  }
});
