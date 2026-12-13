import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { Wallet, ZeroHash, parseEther, toQuantity } from 'ethers';
import { fixture } from '../lib/fixture.mjs';
import { publicConfig } from '../lib/networks.mjs';
import { fundDemo } from '../scripts/fund-demo.mjs';

const execFileAsync = promisify(execFile);

test(
  'demo funding uses only verified local Anvil nodes and preserves existing balances',
  { timeout: 60_000 },
  async (t) => {
    const f = await fixture();
    t.after(f.close);
    const initial = publicConfig(f.networks);
    let config = structuredClone(initial);
    let redirect = false;
    const server = createServer((request, response) => {
      if (request.url !== '/api/config') {
        response.writeHead(404);
        response.end();
        return;
      }
      if (redirect) {
        response.writeHead(302, { location: '/redirected' });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(config));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = server.address().port;
    t.after(() => new Promise((resolve) => server.close(resolve)));

    const balances = (address) =>
      Promise.all(
        f.networks.map((network) => network.provider.getBalance(address)),
      );

    await t.test(
      'fresh public address receives 10 test POP and ETH without a private key',
      async () => {
        const address = Wallet.createRandom().address;
        assert.deepEqual(await balances(address), [0n, 0n]);
        const result = await fundDemo(address, { port });
        assert.equal(result.address, address);
        assert.deepEqual(
          result.networks.map((network) => network.funded),
          [true, true],
        );
        assert.deepEqual(await balances(address), [
          parseEther('10'),
          parseEther('10'),
        ]);
      },
    );

    await t.test(
      'repeat funding and CLI usage preserve balances already at or above 10',
      async () => {
        const address = Wallet.createRandom().address;
        await fundDemo(address, { port });
        await f.networks[1].provider.send('anvil_setBalance', [
          address,
          toQuantity(parseEther('15')),
        ]);
        const repeated = await fundDemo(address, { port });
        assert.deepEqual(
          repeated.networks.map((network) => network.funded),
          [false, false],
        );
        assert.deepEqual(await balances(address), [
          parseEther('10'),
          parseEther('15'),
        ]);
        const script = fileURLToPath(
          new URL('../scripts/fund-demo.mjs', import.meta.url),
        );
        const result = await execFileAsync(
          process.execPath,
          [script, address, '--port', String(port)],
          { cwd: f.directory, timeout: 10_000 },
        );
        assert.match(result.stdout, /31337: 10\.0 test POP \(already funded\)/);
        assert.match(result.stdout, /31338: 15\.0 test ETH \(already funded\)/);
        assert.deepEqual(await balances(address), [
          parseEther('10'),
          parseEther('15'),
        ]);
      },
    );

    await t.test(
      'network mode and RPC targets other than literal HTTP loopback are rejected',
      async () => {
        const address = Wallet.createRandom().address;
        config = structuredClone(initial);
        config.mode = 'network';
        await assert.rejects(
          fundDemo(address, { port }),
          /only for a running local demo/,
        );
        config = structuredClone(initial);
        config.networks[1].rpcUrl = config.networks[1].rpcUrl.replace(
          '127.0.0.1',
          'localhost',
        );
        await assert.rejects(fundDemo(address, { port }), /Demo RPC must be/);
        config = structuredClone(initial);
        config.networks[1].rpcUrl += '/api';
        await assert.rejects(fundDemo(address, { port }), /Demo RPC must be/);
        config = structuredClone(initial);
        config.networks[1].rpcUrl = config.networks[1].rpcUrl.replace(
          'http:',
          'https:',
        );
        await assert.rejects(fundDemo(address, { port }), /Demo RPC must be/);
        assert.deepEqual(await balances(address), [0n, 0n]);
      },
    );

    await t.test(
      'both live chain identities must match before either receives a top-up',
      async () => {
        const address = Wallet.createRandom().address;
        config = structuredClone(initial);
        config.networks[1].rpcUrl = config.networks[0].rpcUrl;
        await assert.rejects(
          fundDemo(address, { port }),
          /Connected demo chain ID mismatch/,
        );
        config = structuredClone(initial);
        config.networks[1].genesisHash = ZeroHash;
        await assert.rejects(
          fundDemo(address, { port }),
          /Connected demo genesis mismatch/,
        );
        config = structuredClone(initial);
        config.networks[1].chainId = 1;
        await assert.rejects(
          fundDemo(address, { port }),
          /Unexpected demo chain ID/,
        );
        assert.deepEqual(await balances(address), [0n, 0n]);
      },
    );

    await t.test(
      'a non-Anvil local node and HTTP redirects never trigger a balance mutation',
      async () => {
        const address = Wallet.createRandom().address;
        let mutations = 0;
        const fakeNode = createServer(async (request, response) => {
          let raw = '';
          for await (const chunk of request) raw += chunk;
          const { id, method } = JSON.parse(raw);
          if (method === 'anvil_setBalance') ++mutations;
          const replies = {
            eth_chainId: toQuantity(31338),
            eth_getBlockByNumber: { hash: initial.networks[1].genesisHash },
            web3_clientVersion: 'Geth/development',
            eth_getBalance: '0x0',
          };
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              jsonrpc: '2.0',
              id,
              result: replies[method] ?? null,
            }),
          );
        });
        fakeNode.listen(0, '127.0.0.1');
        await once(fakeNode, 'listening');
        try {
          config = structuredClone(initial);
          config.networks[1].rpcUrl = `http://127.0.0.1:${fakeNode.address().port}`;
          await assert.rejects(
            fundDemo(address, { port }),
            /Connected demo client must be Anvil/,
          );
          assert.equal(mutations, 0);
          assert.deepEqual(await balances(address), [0n, 0n]);
        } finally {
          await new Promise((resolve) => fakeNode.close(resolve));
        }

        config = structuredClone(initial);
        redirect = true;
        try {
          await assert.rejects(fundDemo(address, { port }), /fetch failed/);
        } finally {
          redirect = false;
        }
        assert.deepEqual(await balances(address), [0n, 0n]);
      },
    );
  },
);
