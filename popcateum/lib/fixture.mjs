import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Wallet } from 'ethers';
import { addrSort, deployNetworks, rpc } from './networks.mjs';
import { policyFor } from './budget.mjs';

const require = createRequire(import.meta.url);
async function anvil(chainId, children) {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const child = spawn(
    process.execPath,
    [
      require.resolve('@foundry-rs/anvil/bin.mjs'),
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--chain-id',
      String(chainId),
      '--hardfork',
      'london',
      '--silent',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let errors = '';
  child.stderr.on('data', (chunk) => {
    errors += chunk;
  });
  const rpcUrl = 'http://127.0.0.1:' + port;
  const entry = { child };
  children.push(entry);
  for (let i = 0; i < 100; i++) {
    await delay(50);
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error('Anvil exited ' + errors);
    try {
      const result = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'eth_chainId',
          params: [],
        }),
        signal: AbortSignal.timeout(300),
      });
      if (BigInt((await result.json()).result) === BigInt(chainId)) {
        entry.provider = rpc(rpcUrl);
        entry.provider.pollingInterval = 30;
        return { provider: entry.provider, rpcUrl };
      }
    } catch (error) {
      if (i === 99) throw error;
    }
  }
  throw new Error('Anvil startup timeout');
}

export async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'popbridge-'));
  const children = [];
  async function close() {
    for (const { child, provider } of children) {
      provider?.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill('SIGTERM');
        await exited;
      }
    }
    await rm(directory, { recursive: true, force: true });
  }
  try {
    const validators = Array.from({ length: 3 }, () =>
      Wallet.createRandom(),
    ).sort((a, b) => addrSort(a.address, b.address));
    const inputs = [];
    for (const [key, name, chainId, domain] of [
      ['pop', 'Popcateum', 31337, 1213],
      ['eth', 'Ethereum', 31338, 1],
    ]) {
      const { provider, rpcUrl } = await anvil(chainId, children);
      inputs.push({
        key,
        name,
        chainId,
        domain,
        rpcUrl,
        signer: await provider.getSigner(0),
        genesisHash: (await provider.getBlock(0)).hash,
        validators: validators.map((v) => v.address),
        threshold: 2,
        maxTransfer: '1000',
        dailyLimit: '5000',
      });
    }
    const networks = await deployNetworks(inputs);
    for (const net of networks) {
      net.local = true;
      net.relayer = await net.provider.getSigner(6);
      net.policy = policyFor({
        enabled: true,
        allowedSenders: [],
        openToAll: true,
        maxGas: 600000,
        maxGasPriceGwei: '50',
        dailyBudget: '1',
        maxCost: '0.03',
        minAmount: '0.000001',
        perSenderPerDay: 20,
      });
    }
    return { networks, validators, directory, close };
  } catch (error) {
    await close();
    throw error;
  }
}
