import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ZeroAddress,
  ZeroHash,
  Wallet,
  concat,
  getBytes,
  hexlify,
  parseEther,
  solidityPacked,
  zeroPadValue,
} from 'ethers';
import { fixture } from '../lib/fixture.mjs';
import { deployContract } from '../lib/deploy.mjs';
import { checkpointData, observe } from '../lib/proofs.mjs';

const mined = async (transaction) => (await transaction).wait();
async function rejectsContract(call) {
  await assert.rejects(
    async () => {
      const result = await call();
      if (result?.wait) await result.wait();
    },
    (error) => error.code === 'CALL_EXCEPTION',
  );
}

test(
  'actual Hyperlane core and native routers reject invalid transfers and unsafe delivery',
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture();
    t.after(f.close);
    const [pop, eth] = f.networks;
    const popRouter = pop.contracts.router;
    const ethRouter = eth.contracts.router;
    const sender = await popRouter.runner.getAddress();
    const recipient = await (await eth.provider.getSigner(1)).getAddress();
    const unauthorized = await pop.provider.getSigner(1);

    async function dispatch(
      source,
      target,
      {
        wrapped = false,
        amount = parseEther('1'),
        to = recipient,
        sponsored = false,
      } = {},
    ) {
      const receipt = await mined(
        source.contracts.router.send(wrapped, to, amount, sponsored, {
          value: wrapped ? 0 : amount,
        }),
      );
      return observe(
        source,
        target,
        receipt.hash,
        await source.provider.getBlockNumber(),
      );
    }
    async function metadata(item, validators = f.validators.slice(0, 2)) {
      const signatures = await Promise.all(
        validators.map((v) => v.signMessage(checkpointData(item))),
      );
      return concat([
        item.hook,
        item.root,
        solidityPacked(['uint32'], [item.index]),
        ...signatures,
      ]);
    }
    const process = (target, item, proof) =>
      target.contracts.core.mailbox.process(proof, item.message);

    await t.test(
      'Mailbox initialization is atomic, owners are dropped, and peer pairing is permanent',
      async () => {
        for (const network of f.networks) {
          const { core, router, ism } = network.contracts;
          assert.equal(await core.mailbox.owner(), ZeroAddress);
          assert.equal(await core.merkleHook.owner(), ZeroAddress);
          await rejectsContract(() =>
            core.mailbox.initialize(
              sender,
              ism.target,
              core.zeroFeeHook.target,
              core.merkleHook.target,
            ),
          );
          await rejectsContract(() => core.mailbox.setDefaultIsm(ism.target));
          await rejectsContract(() =>
            core.mailbox.setRequiredHook(core.zeroFeeHook.target),
          );
          await rejectsContract(() =>
            core.merkleHook.setHook(core.zeroFeeHook.target),
          );
          await rejectsContract(() => router.pairPeer(recipient));
        }
        await rejectsContract(() =>
          popRouter.handle(
            eth.config.domain,
            zeroPadValue(eth.config.router.address, 32),
            '0x',
          ),
        );
        await rejectsContract(() => popRouter.connect(unauthorized).pause());
      },
    );

    await t.test(
      'zero amount, excess amount, wrong value, zero recipient and unapproved wrapped burns do not change custody',
      async () => {
        const nonce = await pop.contracts.core.mailbox.nonce();
        const max = await popRouter.nativeMax();
        await rejectsContract(() => popRouter.send(false, recipient, 0, false));
        await rejectsContract(() =>
          popRouter.send(false, ZeroAddress, 1, false, { value: 1 }),
        );
        await rejectsContract(() =>
          popRouter.send(false, ethRouter.target, 1, false, { value: 1 }),
        );
        await rejectsContract(() =>
          popRouter.send(false, recipient, 1, false, { value: 2 }),
        );
        await rejectsContract(() =>
          popRouter.send(false, recipient, max + 1n, false, {
            value: max + 1n,
          }),
        );
        await rejectsContract(() => popRouter.send(true, recipient, 1, false));
        await rejectsContract(() =>
          popRouter.send(true, recipient, 1, false, { value: 1 }),
        );
        assert.equal(await popRouter.nativeLocked(), 0n);
        assert.equal(await pop.provider.getBalance(popRouter.target), 0n);
        assert.equal(await pop.contracts.core.mailbox.nonce(), nonce);
      },
    );

    await t.test(
      'invalid quorum, duplicate validators and unsupported pinned origin are rejected at deployment',
      async () => {
        const validators = f.validators.map((v) => v.address);
        const args = [
          eth.config.domain,
          zeroPadValue(eth.config.hook.address, 32),
          validators,
        ];
        await rejectsContract(() =>
          deployContract(popRouter.runner, 'PinnedMessageIdMultisigIsm', [
            ...args,
            1,
          ]),
        );
        await rejectsContract(() =>
          deployContract(popRouter.runner, 'PinnedMessageIdMultisigIsm', [
            ...args,
            4,
          ]),
        );
        await rejectsContract(() =>
          deployContract(popRouter.runner, 'PinnedMessageIdMultisigIsm', [
            eth.config.domain,
            args[1],
            [validators[0], validators[0], validators[2]],
            2,
          ]),
        );
        await rejectsContract(() =>
          deployContract(popRouter.runner, 'PinnedMessageIdMultisigIsm', [
            0,
            args[1],
            validators,
            2,
          ]),
        );
        await rejectsContract(() =>
          deployContract(popRouter.runner, 'PinnedMessageIdMultisigIsm', [
            eth.config.domain,
            ZeroHash,
            validators,
            2,
          ]),
        );
      },
    );

    let item;
    let proof;
    await t.test(
      'pause stops deposits and defers already signed delivery without marking it delivered',
      async () => {
        await mined(popRouter.pause());
        await rejectsContract(() =>
          popRouter.send(false, recipient, 1, false, { value: 1 }),
        );
        await mined(popRouter.unpause());
        item = await dispatch(pop, eth, { to: sender, sponsored: true });
        proof = await metadata(item);
        await mined(ethRouter.pause());
        await rejectsContract(() => process(eth, item, proof));
        assert.equal(
          await eth.contracts.core.mailbox.delivered(item.messageId),
          false,
        );
        assert.equal(await eth.contracts.wrappedToken.totalSupply(), 0n);
        await mined(ethRouter.unpause());
      },
    );

    await t.test(
      'insufficient, duplicate, reordered and foreign signatures, wrong hook and message tampering fail',
      async () => {
        const insufficient = await metadata(item, f.validators.slice(0, 1));
        const duplicate = await metadata(item, [
          f.validators[0],
          f.validators[0],
        ]);
        const reversed = await metadata(item, [
          f.validators[1],
          f.validators[0],
        ]);
        const foreign = await metadata(item, [
          Wallet.createRandom(),
          Wallet.createRandom(),
        ]);
        for (const invalid of [
          insufficient,
          duplicate,
          reversed,
          foreign,
          concat([ZeroHash, '0x' + proof.slice(66)]),
        ]) {
          await rejectsContract(() => process(eth, item, invalid));
        }
        const altered = getBytes(item.message);
        altered[altered.length - 1] ^= 1; // Signed sponsored preference is part of the message ID.
        await rejectsContract(() =>
          eth.contracts.core.mailbox.process(proof, hexlify(altered)),
        );
        const wrongOrigin = getBytes(item.message);
        wrongOrigin[8] ^= 1;
        await rejectsContract(() =>
          eth.contracts.core.mailbox.process(proof, hexlify(wrongOrigin)),
        );
        await rejectsContract(() =>
          pop.contracts.core.mailbox.process(proof, item.message),
        );
        assert.equal(
          await eth.contracts.core.mailbox.delivered(item.messageId),
          false,
        );
        assert.equal(await eth.contracts.wrappedToken.totalSupply(), 0n);
        await mined(process(eth, item, proof));
        assert.equal(
          await eth.contracts.wrappedToken.balanceOf(sender),
          parseEther('1'),
        );
      },
    );

    await t.test(
      'delivered messages cannot replay with an alternative valid validator subset',
      async () => {
        await rejectsContract(() => process(eth, item, proof));
        const alternative = await metadata(item, f.validators.slice(1));
        await rejectsContract(() => process(eth, item, alternative));
        assert.equal(
          await eth.contracts.wrappedToken.totalSupply(),
          parseEther('1'),
        );
      },
    );

    await t.test(
      'wrapper mint is router-only and returns consume explicit router allowances',
      async () => {
        const token = eth.contracts.wrappedToken;
        await rejectsContract(() => token.mint(sender, 1));
        await rejectsContract(() => token.burnFrom(sender, 1));
        await rejectsContract(() =>
          ethRouter.send(true, sender, parseEther('0.25'), false),
        );
        await mined(token.approve(ethRouter.target, parseEther('0.25')));
        const returning = await dispatch(eth, pop, {
          wrapped: true,
          amount: parseEther('0.25'),
          to: sender,
        });
        assert.equal(await token.allowance(sender, ethRouter.target), 0n);
        assert.equal(await token.totalSupply(), parseEther('0.75'));
        await mined(process(pop, returning, await metadata(returning)));
        assert.equal(await popRouter.nativeLocked(), parseEther('0.75'));
      },
    );

    await t.test(
      'rejected native recipient restores Mailbox delivery marker, custody and daily volume',
      async () => {
        // PopCore has no payable receiver, so this valid peer message cannot be paid.
        await mined(
          eth.contracts.wrappedToken.approve(
            ethRouter.target,
            parseEther('0.1'),
          ),
        );
        const returning = await dispatch(eth, pop, {
          wrapped: true,
          amount: parseEther('0.1'),
          to: pop.contracts.core.bootstrap.target,
        });
        const returnProof = await metadata(returning);
        const locked = await popRouter.nativeLocked();
        const volume = (await popRouter.nativeInbound()).amount;
        await rejectsContract(() => process(pop, returning, returnProof));
        assert.equal(
          await pop.contracts.core.mailbox.delivered(returning.messageId),
          false,
        );
        assert.equal(await popRouter.nativeLocked(), locked);
        assert.equal((await popRouter.nativeInbound()).amount, volume);
        assert.equal(await pop.provider.getBalance(popRouter.target), locked);
      },
    );
  },
);
