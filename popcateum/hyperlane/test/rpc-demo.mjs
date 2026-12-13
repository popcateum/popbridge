// Local, disposable Anvil chains. The two RPC front ends deliberately disagree
// on one Merkle root, then recover. No third-party endpoints or keys.
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { id } from 'ethers';
import { getCheckpoint } from '../checkpoints.mjs';
import { loadConfig, pad } from '../config.mjs';
import { localChain, port } from './demo.mjs';
import { compile, deploy, enroll, mined } from './contracts.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const dir = await mkdtemp(join(tmpdir(), 'popbridge-dual-rpc-'));
const children = [],
  chains = [],
  servers = [];
let mining,
  output = '',
  fault = 'disagree';
const replies = [0, 0];
const env = { PATH: process.env.PATH, HOME: process.env.HOME };
async function mirror(chain, i) {
  const server = createServer(async (req, res) => {
    try {
      let data = '';
      for await (const part of req) data += part;
      const q = JSON.parse(data);
      const answer = await (
        await fetch(chain.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: data,
        })
      ).json();
      if (
        q.method === 'eth_call' &&
        q.params[0].data === id('latestCheckpoint()').slice(0, 10) &&
        answer.result
      ) {
        replies[i]++;
        if (i === 1 && fault === 'disagree')
          answer.result = '0x' + 'f'.repeat(64) + answer.result.slice(66);
        if (i === 1 && fault === 'down') {
          res.writeHead(503).end();
          return;
        }
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer));
    } catch {
      res.writeHead(502).end();
    }
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port + '/private-fake-key-' + i;
}
try {
  const contracts = compile();
  chains.push(await localChain('poptest', 'POP', 7142017, children));
  chains.push(await localChain('ethtest', 'ETH', 7142018, children));
  const [pop, eth] = chains;
  for (const c of chains) {
    c.validators = c.validators.slice(0, 1);
    c.threshold = 1;
  }
  await Promise.all([deploy(pop, eth, contracts), deploy(eth, pop, contracts)]);
  const routes = [
    ...(await enroll(pop, eth)).slice(0, 2),
    ...(await enroll(eth, pop)).slice(0, 2),
  ];
  pop.metadata.interchainGasPaymaster = null;
  const example = JSON.parse(
    await readFile(new URL('../node.example.json', import.meta.url)),
  );
  eth.metadata.rpcPool = example.chains[1].rpcPool;
  delete eth.metadata.rpcEnv;
  for (const [i, p] of eth.metadata.rpcPool.providers.entries())
    env[p.urlEnv] = await mirror(eth, i);
  env[pop.metadata.rpcEnv] = pop.url;
  const relayer = {
    keyEnvs: {},
    metricsPort: await port(),
    mode: 'sponsored',
    sponsoredMessages: 'all-on-listed-routes',
    gasLimit: 650000,
  };
  for (const [i, c] of chains.entries()) {
    c.metadata.validator = { keyEnv: 'SIGNER_' + i, metricsPort: await port() };
    env['SIGNER_' + i] = c.keys[0].privateKey;
    relayer.keyEnvs[c.name] = 'GAS_' + i;
    env['GAS_' + i] = c.gas.privateKey;
  }
  const file = join(dir, 'node.json');
  await writeFile(
    file,
    JSON.stringify({
      version: 1,
      state: 'state',
      chains: chains.map((c) => c.metadata),
      routes,
      relayer,
    }),
  );
  const config = await loadConfig(file);
  const origin = config.chains.get(eth.name);
  const args = ['--config', file];
  const exec = promisify(execFile);
  await exec(process.execPath, [cli, 'check', ...args], { env });
  const receiver = (await pop.provider.getSigner(1)).address;
  const transfer = () =>
    mined(
      eth.native.transferRemote(pop.chainId, pad(receiver), 123n, {
        value: 123n,
      }),
    );
  await transfer();
  await eth.provider.send('evm_mine', []);
  mining = setInterval(
    () =>
      Promise.all(chains.map((c) => c.provider.send('evm_mine', []))).catch(
        () => clearInterval(mining),
      ),
    500,
  );
  const agent = spawn(process.execPath, [cli, 'node', ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(agent);
  for (const s of [agent.stdout, agent.stderr])
    s.on('data', (chunk) => {
      output = (output + chunk).slice(-10000);
    });
  async function until(label, fn) {
    const deadline = Date.now() + 65000;
    while (Date.now() < deadline) {
      assert.equal(agent.exitCode, null, 'node exited');
      if (await fn()) return;
      await sleep(250);
    }
    throw new Error('Timeout ' + label + ' ' + replies.join(','));
  }
  const signed = (index) =>
    getCheckpoint(config.state, origin, origin.validators[0], index);
  await until('two distinct checkpoint votes', () =>
    replies.every((n) => n >= 2),
  );
  await sleep(1000);
  assert(!signed(0));
  console.log(
    'PASS: conflicting checkpoint responses blocked signature',
    replies,
  );
  fault = 'healthy';
  await until('first signature', () => signed(0));
  await until(
    'first relay',
    async () => (await pop.synthetic.balanceOf(receiver)) === 123n,
  );
  console.log('PASS: 2/2 RPC agreement restored signing and delivery');
  fault = 'down';
  const before = replies[1];
  await transfer();
  await until('failed vote', () => replies[1] > before);
  await sleep(3500);
  assert(!signed(1));
  fault = 'healthy';
  await until('second signature', () => signed(1));
  await until(
    'second relay',
    async () => (await pop.synthetic.balanceOf(receiver)) === 246n,
  );
  const receiverEth = (await eth.provider.getSigner(2)).address;
  await mined(
    pop.native.transferRemote(eth.chainId, pad(receiverEth), 321n, {
      value: 321n,
    }),
  );
  await until(
    'reverse transfer via dual RPC',
    async () => (await eth.synthetic.balanceOf(receiverEth)) === 321n,
  );
  console.log(
    'PASS: reverse transfer delivered via signed Ethereum transaction',
  );
  const { stdout } = await exec(
    process.execPath,
    [cli, 'rpc-status', ...args],
    { env: { PATH: env.PATH } },
  );
  assert(JSON.parse(stdout).providers.every((p) => p.requests > 0));
  assert(
    !stdout.includes('private-fake-key') &&
      !output.includes('private-fake-key'),
  );
  console.log(
    'PASS: unavailable voter did not lower threshold, restart-free recovery and live usage report',
  );
} catch (e) {
  console.error(output.slice(-3500));
  throw e;
} finally {
  clearInterval(mining);
  for (const c of children.reverse()) {
    if (c.exitCode !== null || c.signalCode !== null) continue;
    const done = once(c, 'exit');
    c.kill('SIGTERM');
    await done;
  }
  for (const c of chains) c.provider.destroy();
  for (const s of servers) {
    s.close();
    s.closeAllConnections();
  }
  await rm(dir, { recursive: true, force: true });
}
