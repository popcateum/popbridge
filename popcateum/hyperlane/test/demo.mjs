import { log, error as logError } from 'node:console';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getCheckpoint } from '../checkpoints.mjs';
import { once } from 'node:events';
import { mkdtemp, writeFile, copyFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Wallet, JsonRpcProvider, parseEther, toBeHex } from 'ethers';
import { createIdentity } from '../../lib/peer-identity.mjs';
import { pad, loadConfig, preflight } from '../config.mjs';
import { compile, deploy, enroll, mined } from './contracts.mjs';

const cli = fileURLToPath(new URL('../cli.mjs', import.meta.url));
const require = createRequire(import.meta.url);
const basicEnv = { PATH: process.env.PATH, HOME: process.env.HOME };
export async function port() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

async function until(label, fn, timeout = 90000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await sleep(400);
  }
  throw new Error('Timeout: ' + label);
}

export async function localChain(name, token, chainId, children) {
  const p = await port();
  const url = `http://127.0.0.1:${p}`;
  const child = spawn(
    process.execPath,
    [
      require.resolve('@foundry-rs/anvil/bin.mjs'),
      '--host',
      '127.0.0.1',
      '--port',
      String(p),
      '--chain-id',
      String(chainId),
      '--hardfork',
      'cancun',
      '--silent',
    ],
    { env: basicEnv, stdio: ['ignore', 'ignore', 'inherit'] },
  );
  children.push(child);
  await until(
    'anvil',
    async () => {
      if (child.exitCode !== null) throw new Error('Anvil failed');
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'eth_chainId',
            params: [],
          }),
        });
        return Number((await res.json()).result) === chainId;
      } catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED') throw error;
      }
    },
    10000,
  );
  const provider = new JsonRpcProvider(url, chainId, {
    staticNetwork: true,
    cacheTimeout: -1,
  });
  provider.pollingInterval = 50;
  const keys = Array.from({ length: 3 }, () => Wallet.createRandom());
  const gas = Wallet.createRandom();
  for (const w of [keys[0], keys[1], gas])
    await provider.send('anvil_setBalance', [
      w.address,
      toBeHex(parseEther('1')),
    ]);
  return {
    name,
    token,
    chainId,
    url,
    provider,
    keys,
    gas,
    validators: keys.map((k) => k.address),
    threshold: 2,
  };
}

async function identities(dir) {
  const peers = [];
  for (const name of ['alice', 'bob', 'relay'])
    peers.push(await createIdentity(join(dir, name)));
  const hubPort = await port();
  for (const [i, peer] of peers.entries()) {
    const list = [];
    for (const [j, remote] of peers.entries()) {
      if (i === j || (i !== 0 && j !== 0)) continue;
      const cert = `peer-${j}.pem`;
      await copyFile(
        join(remote.directory, 'node.pem'),
        join(peer.directory, cert),
      );
      list.push(
        i === 0 ? { cert } : { cert, host: '127.0.0.1', port: hubPort },
      );
    }
    const cfg = { key: 'node.key', cert: 'node.pem', peers: list };
    if (i === 0) cfg.listen = { host: '127.0.0.1', port: hubPort };
    await writeFile(peer.configPath, JSON.stringify(cfg));
  }
  return peers;
}

export async function demo(release = false, registryPath) {
  const children = [],
    chains = [],
    logs = [];
  let mine;
  const directory = await mkdtemp(join(tmpdir(), 'popbridge-rust-'));
  const failure = Promise.withResolvers();
  const interrupt = () => failure.resolve('Interrupted');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    log('Compiling upstream Hyperlane core and Warp Routes (Cancun)');
    const contracts = compile();
    chains.push(await localChain('poptest', 'POP', 7142001, children));
    chains.push(await localChain('ethtest', 'ETH', 7142002, children));
    const [pop, eth] = chains;
    await Promise.all([
      deploy(pop, eth, contracts),
      deploy(eth, pop, contracts),
    ]);
    const routes = [...(await enroll(pop, eth)), ...(await enroll(eth, pop))];
    // The first self-hosted Popcateum deployment has no gas-token oracle.
    pop.metadata.interchainGasPaymaster = null;
    const peers = await identities(directory);
    const rpc = Object.fromEntries(
      chains.map((c) => [c.metadata.rpcEnv, c.url]),
    );
    const operators = [];
    for (const [i, peer] of peers.entries()) {
      const cfg = {
        version: 1,
        state: 'state',
        peers: 'peers.json',
        chains: structuredClone(chains.map((c) => c.metadata)),
        routes,
      };
      const env = { ...basicEnv, ...rpc };
      if (i === 2)
        cfg.relayer = {
          metricsPort: await port(),
          keyEnvs: {},
          mode: 'sponsored',
          sponsoredMessages: 'all-on-listed-routes',
          gasLimit: 650000,
        };
      for (const [j, c] of cfg.chains.entries()) {
        if (i === 2) {
          const key = `GAS_${j}`;
          cfg.relayer.keyEnvs[c.name] = key;
          env[key] = chains[j].gas.privateKey;
        } else {
          const key = `SIGN_${j}`;
          c.validator = { keyEnv: key, metricsPort: await port() };
          env[key] = chains[j].keys[i].privateKey;
        }
      }
      const path = join(peer.directory, 'node.json');
      await writeFile(path, JSON.stringify(cfg, null, 2));
      operators.push({ path, env, cfg });
    }
    const config = await loadConfig(operators[2].path);
    // Check the real contracts before starting any signing process.
    Object.assign(process.env, rpc);
    await preflight(config, config.chains.keys());
    const { testRegistry } = await import('./registry-demo.mjs');
    await testRegistry(config, pop, eth, directory, registryPath);
    const mismatch = structuredClone(config);
    mismatch.chains.get(eth.name).threshold = 1;
    await assert.rejects(
      preflight(mismatch, [pop.name]),
      /ISM threshold mismatch/,
    );
    log(
      'Deployed two Mailboxes, two 2-of-3 MessageId ISMs, ValidatorAnnounce and six routers',
    );
    let mining = false;
    mine = setInterval(async () => {
      if (mining) return;
      mining = true;
      try {
        await Promise.all(chains.map((c) => c.provider.send('evm_mine', [])));
      } catch (error) {
        failure.resolve(error.message);
      } finally {
        mining = false;
      }
    }, 500);

    const run = (role, op) => {
      const args = [cli, role, '--config', op.path];
      if (release) args.push('--release');
      const child = spawn(process.execPath, args, {
        env: op.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      children.push(child);
      const record = { role, text: '' };
      logs.push(record);
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          record.text = (record.text + chunk).slice(-32000);
          if (process.env.POPBRIDGE_DEMO_VERBOSE) process.stderr.write(chunk);
        });
      child.on('exit', (code, signal) => {
        if (!child.killed) failure.resolve(`${role} exited: ${signal ?? code}`);
      });
      return child;
    };
    const check = async (label, fn) =>
      Promise.race([
        until(label, fn),
        failure.promise.then((reason) => {
          throw new Error(reason);
        }),
      ]);
    const exec = promisify(execFile);
    async function selfClaim() {
      const src = pop,
        dst = eth;
      const amount = parseEther('0.25');
      const recipient = await dst.provider.getSigner(1);
      const receipt = await mined(
        src.native.transferRemote(dst.chainId, pad(recipient.address), amount, {
          value: amount,
        }),
      );
      const cfg = await loadConfig(operators[0].path);
      const origin = cfg.chains.get(src.name);
      await check('2-of-3 P2P checkpoint quorum', () =>
        origin.validators
          .slice(0, 2)
          .every((v) => getCheckpoint(cfg.state, origin, v, 0)),
      );
      await (
        await import('./public-demo.mjs')
      ).testPublicMirror(cfg, src, operators[0].env);
      const { stdout } = await exec(
        process.execPath,
        [
          cli,
          'proof',
          '--config',
          operators[0].path,
          '--chain',
          src.name,
          '--tx',
          receipt.hash,
        ],
        { env: { ...basicEnv, ...rpc } },
      );
      const { messageId, chainId, to, data, value } = JSON.parse(stdout);
      assert.equal(chainId, dst.chainId);
      assert.equal(to, dst.mailbox.target);
      await mined(recipient.sendTransaction({ to, data, value }));
      assert.equal(await dst.mailbox.processor(messageId), recipient.address);
      assert.equal(await dst.synthetic.balanceOf(recipient.address), amount);
      await assert.rejects(dst.mailbox.runner.call({ to, data, value }));
      log('Self-claim via P2P quorum, duplicate rejected', messageId);
    }
    function dispatchId(src, result) {
      const event = result.logs.find(
        (log) =>
          log.address === src.mailbox.target &&
          log.topics[0] ===
            src.mailbox.interface.getEvent('DispatchId').topicHash,
      );
      return src.mailbox.interface.parseLog(event).args.messageId;
    }
    async function transfer(src, dst, isReturn = false) {
      const amount = parseEther('0.25');
      const owner = await dst.provider.getSigner(0);
      const router = isReturn ? src.synthetic : src.native;
      const result = await mined(
        router.transferRemote(dst.chainId, pad(owner.address), amount, {
          value: isReturn ? 0n : amount,
        }),
      );
      const id = dispatchId(src, result);
      await check('process ' + src.token, () => dst.mailbox.delivered(id));
      assert.equal(await dst.mailbox.processor(id), dst.gas.address);
      if (!isReturn)
        assert.equal(await dst.synthetic.balanceOf(owner.address), amount);
      else {
        assert.equal(await src.synthetic.totalSupply(), 0n);
        assert.equal(await dst.provider.getBalance(dst.native.target), 0n);
      }
      log(
        `Rust relayer: ${src.name} -> ${dst.name} ${isReturn ? 'release' : 'mint'} ${id}`,
      );
    }
    run('validator', operators[0]);
    run('node', operators[1]);
    await check('on-chain announcements', async () => {
      for (const c of chains) {
        const locations =
          await c.validatorAnnounce.getAnnouncedStorageLocations(c.validators);
        if (!locations[0].length || !locations[1].length) return false;
      }
      return true;
    });
    log(
      'Four Rust validators announced. Checking direct delivery without a relayer.',
    );
    await selfClaim();
    const holder = await eth.provider.getSigner(1);
    const recipient = await pop.provider.getSigner(0);
    const requestRelease = async () =>
      dispatchId(
        eth,
        await mined(
          eth.synthetic
            .connect(holder)
            .transferRemote(
              pop.chainId,
              pad(recipient.address),
              parseEther('0.125'),
            ),
        ),
      );
    const withheld = await requestRelease();
    const approved = await requestRelease();
    const relay = operators[2];
    const limited = structuredClone(relay.cfg);
    limited.state = 'limited';
    limited.relayer.sponsoredMessages = [approved];
    await writeFile(relay.path, JSON.stringify(limited));
    const selective = run('relayer', relay);
    await check('ID-scoped sponsorship', () => pop.mailbox.delivered(approved));
    assert.equal(await pop.mailbox.processor(approved), pop.gas.address);
    assert.equal(await pop.mailbox.delivered(withheld), false);
    assert.equal(
      await pop.provider.getBalance(pop.native.target),
      parseEther('0.125'),
    );
    log('Selective sponsorship processed only the second, approved message.');
    const stopped = once(selective, 'exit');
    selective.kill('SIGTERM');
    await stopped;
    await writeFile(relay.path, JSON.stringify(relay.cfg));
    const automatic = run('relayer', relay);
    await check(
      'release after self-claim',
      async () => (await pop.provider.getBalance(pop.native.target)) === 0n,
    );
    log('Late relayer synchronized checkpoints and released initial deposit.');
    await transfer(pop, eth);
    await transfer(eth, pop, true);
    const drained = once(automatic, 'exit');
    automatic.kill('SIGTERM');
    await drained;
    run('relayer', relay);
    await transfer(eth, pop);
    log(
      'Restarted the Rust relayer with the same state and processed a new transfer.',
    );
    await transfer(pop, eth, true);
    const amount = parseEther('5');
    const owner = await eth.provider.getSigner(0);
    const original = await eth.tokenContract.balanceOf(owner.address);
    await mined(eth.tokenContract.approve(eth.tokenRouter.target, amount));
    await mined(
      eth.tokenRouter.transferRemote(
        pop.chainId,
        pad(recipient.address),
        amount,
      ),
    );
    await check(
      'ERC-20 mint',
      async () =>
        (await pop.tokenRouter.balanceOf(recipient.address)) === amount,
    );
    assert.equal(
      await eth.tokenContract.balanceOf(eth.tokenRouter.target),
      amount,
    );
    await mined(
      pop.tokenRouter.transferRemote(eth.chainId, pad(owner.address), amount),
    );
    await check(
      'ERC-20 release',
      async () =>
        (await eth.tokenContract.balanceOf(owner.address)) === original,
    );
    assert.equal(await pop.tokenRouter.totalSupply(), 0n);
    assert.equal(await eth.tokenContract.balanceOf(eth.tokenRouter.target), 0n);
    log('ERC-20 collateral: TEST -> bTEST -> TEST, original balance restored.');
    log('PASS: both native assets locked, minted, burned and fully released.');
  } catch (error) {
    for (const log of logs) logError(log.role, log.text.slice(-2200));
    throw error;
  } finally {
    clearInterval(mine);
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    await Promise.all(
      children.reverse().map(async (child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exit = once(child, 'exit');
        child.kill('SIGTERM');
        await exit;
      }),
    );
    for (const c of chains) c.provider.destroy();
    await rm(directory, { recursive: true, force: true });
  }
}
