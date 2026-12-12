import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Wallet, parseEther } from 'ethers';
import { fixture } from '../lib/fixture.mjs';

// Exercise the network-mode entry points with distinct keys, SQLite stores and
// processes. Only signed checkpoints cross the validator/relay filesystem boundary.
test(
  'separate validator and relay nodes wait for quorum, deliver both directions, and resume after restart',
  { timeout: 90000 },
  async (t) => {
    const f = await fixture();
    const [pop, eth] = f.networks;
    const children = new Set();
    async function stop(node) {
      if (node.child.exitCode === null && node.child.signalCode === null)
        node.child.kill('SIGTERM');
      const code = await node.exit;
      children.delete(node);
      assert.equal(code, 0, 'Node stopped unexpectedly: ' + node.log);
    }
    t.after(async () => {
      try {
        await Promise.all(Array.from(children, stop));
      } finally {
        await f.close();
      }
    });

    async function until(check, label) {
      const end = Date.now() + 25000;
      while (Date.now() < end) {
        for (const node of children) {
          assert(
            node.child.exitCode === null && !node.child.signalCode,
            'Node exited: ' + node.log,
          );
        }
        const value = await check();
        if (value) return value;
        await delay(100);
      }
      assert.fail(
        'Timed out: ' +
          label +
          ' ' +
          Array.from(children, (n) => n.log).join(' '),
      );
    }

    const manifest = join(f.directory, 'pair.json');
    const signatures = join(f.directory, 'published');
    const policy = join(f.directory, 'sponsor.json');
    const sponsor = Wallet.createRandom();
    const popUser = await pop.provider.getSigner(4);
    const ethUser = await eth.provider.getSigner(5);
    const fromPop = await popUser.getAddress(),
      fromEth = await ethUser.getAddress();
    const sample = JSON.parse(
      await readFile(
        new URL('../config/sponsor.example.json', import.meta.url),
        'utf8',
      ),
    );
    await writeFile(
      manifest,
      JSON.stringify({
        mode: 'network',
        networks: f.networks.map((n) => n.config),
      }),
    );
    await writeFile(
      policy,
      JSON.stringify({
        pop: sample.pop,
        eth: { ...sample.eth, enabled: true, allowedSenders: [fromPop] },
      }),
    );
    const funder = await eth.provider.getSigner(0);
    await (
      await funder.sendTransaction({
        to: sponsor.address,
        value: parseEther(sample.eth.dailyBudget),
      })
    ).wait();

    async function launch(role, index) {
      const validator = role === 'validator';
      const script = fileURLToPath(
        new URL('../scripts/' + role + '.mjs', import.meta.url),
      );
      const child = spawn(
        process.execPath,
        [script, ...(validator ? [] : ['--port', '0'])],
        {
          cwd: f.directory,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: {
            PATH: process.env.PATH,
            POPBRIDGE_MANIFEST: manifest,
            POPBRIDGE_SIGNATURES: signatures,
            POPBRIDGE_STATE: join(
              f.directory,
              validator ? 'signer-' + index : 'service',
            ),
            ...(validator
              ? { POPBRIDGE_VALIDATOR: f.validators[index].privateKey }
              : {
                  POPBRIDGE_RELAYER_ETH: sponsor.privateKey,
                  POPBRIDGE_SPONSOR_POLICY: policy,
                }),
          },
        },
      );
      const node = {
        child,
        log: '',
        exit: new Promise((resolve) => child.once('exit', resolve)),
      };
      children.add(node);
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          node.log += chunk;
        });
      if (validator)
        await until(
          () => node.log.includes('Checkpoint validator running'),
          'validator startup',
        );
      else
        node.url = await until(
          () => node.log.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0],
          'service startup',
        );
      return node;
    }

    // Anvil exposes a finalized head 64 blocks behind latest. Never override finality in the nodes.
    const finalize = () =>
      Promise.all(
        f.networks.map((n) => n.provider.send('anvil_mine', ['0x50'])),
      );
    const amount = parseEther('0.02');
    const send = async (n, wallet, recipient, sponsored) =>
      (
        await n.contracts.router
          .connect(wallet)
          .send(false, recipient, amount, sponsored, { value: amount })
      ).wait();
    const sent = await send(pop, popUser, fromEth, true);
    const reverse = await send(eth, ethUser, fromPop, false);
    await finalize();
    await launch('validator', 0);
    let relay = await launch('serve');
    async function status(chain, receipt) {
      const response = await fetch(
        relay.url + '/api/transfers/' + chain + '/' + receipt.hash,
        { signal: AbortSignal.timeout(3000) },
      );
      assert.equal(response.status, 200);
      return response.json();
    }
    const pending = await status('pop', sent);
    assert.equal(pending.status, 'pending');
    assert(pending.messageId && !pending.metadata);
    assert.equal(await eth.provider.getTransactionCount(sponsor.address), 0);
    await launch('validator', 1);
    const direct = await until(async () => {
      const view = await status('eth', reverse);
      return view.status === 'ready' && view;
    }, 'direct claim after quorum');
    const paid = await status('pop', sent);
    assert.equal(paid.status, 'submitting', paid.sponsorReason);
    const fundedTx = await eth.provider.getTransactionReceipt(
      paid.relayHash ?? paid.deliveryHash,
    );
    assert.equal(fundedTx.from, sponsor.address);
    assert.equal(fundedTx.status, 1);
    const claim = await (
      await pop.contracts.core.mailbox
        .connect(popUser)
        .process(direct.metadata, direct.message)
    ).wait();
    assert.equal(claim.from, fromPop);
    assert.equal(await eth.contracts.wrappedToken.balanceOf(fromEth), amount);
    assert.equal(await pop.contracts.wrappedToken.balanceOf(fromPop), amount);

    await stop(relay);
    relay = await launch('serve');
    assert.equal((await status('pop', sent)).status, 'submitting');
    assert.equal((await status('eth', reverse)).status, 'submitting');
    await finalize();
    await until(
      async () =>
        (await status('pop', sent)).status === 'delivered' &&
        (await status('eth', reverse)).status === 'delivered',
      'both finalized',
    );
    assert.equal((await status('pop', sent)).deliveryHash, fundedTx.hash);
    assert.equal((await status('eth', reverse)).deliveryHash, claim.hash);
    assert.equal(await eth.provider.getTransactionCount(sponsor.address), 1);
  },
);
