import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Contract, ContractFactory, Interface, keccak256 } from 'ethers';
import { localChain } from '../../hyperlane/test/demo.mjs';
import { checkpointDir, loadConfig, pad } from '../../hyperlane/config.mjs';
import { verify } from '../../hyperlane/checkpoints.mjs';
import { claim } from '../../hyperlane/proof.mjs';
import { checkpointData, mailboxAbi } from '../../lib/proofs.mjs';
import {
  project,
  connected,
  reference,
  names,
  artifact,
  readJson,
} from '../scripts/plan.mjs';
import { execute } from '../scripts/bridge.mjs';

async function ethereumFixture(eth, cfg) {
  const { abi, bytecode } = artifact('Bridge.t', 'EthereumFixture');
  const fixture = await new ContractFactory(
    abi,
    bytecode,
    eth.keys[0].connect(eth.provider),
  ).deploy();
  cfg.startBlock = (await fixture.deploymentTransaction().wait()).blockNumber;
  for (const field of [
    'mailbox',
    'merkleTreeHook',
    'validatorAnnounce',
    'interchainGasPaymaster',
  ])
    cfg[field] = await fixture[field]();
}

// Exercise both endpoints of PopBridge's RPC pool over loopback.
async function mirror(url, t) {
  const s = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = await fetch(url, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
    });
    res.setHeader('content-type', 'application/json');
    res.end(await reply.text());
  });
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  t.after(() => {
    s.close();
    s.closeAllConnections();
  });
  return 'http://127.0.0.1:' + s.address().port;
}

async function transfer(cfg, from, to, router, value, native) {
  const src = cfg.chains.get(from.name);
  const sender = from.keys[0].connect(from.provider);
  const target = to.keys[0].address;
  const contract = new Contract(
    router,
    [
      'function transferRemote(uint32,bytes32,uint256) payable returns(bytes32)',
    ],
    sender,
  );
  const tx = await contract.transferRemote(to.chainId, pad(target), value, {
    value: native ? value : 0n,
  });
  const receipt = await tx.wait();
  const mailbox = new Interface(mailboxAbi);
  const event = receipt.logs
    .map((log) => mailbox.parseLog(log))
    .find((e) => e?.name === 'Dispatch');
  const messageId = keccak256(event.args.message);
  const tree = new Contract(
    src.merkleTreeHook,
    ['function latestCheckpoint() view returns(bytes32,uint32)'],
    from.provider,
  );
  const [root, i] = await tree.latestCheckpoint();
  const index = Number(i);
  await from.provider.send('evm_mine', []);
  for (const key of from.keys.slice(0, src.threshold)) {
    const signature = await key.signMessage(
      checkpointData({
        origin: src.domainId,
        hook: pad(src.merkleTreeHook),
        root,
        index,
        messageId,
      }),
    );
    const signed = verify(src, key.address, index, {
      root,
      messageId,
      signature,
    });
    const dir = join(cfg.state, checkpointDir(src, key.address));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, index + '_with_id.json'), JSON.stringify(signed));
    if (key === from.keys[0] && src.threshold > 1 && native)
      await assert.rejects(claim(cfg, src.name, tx.hash, messageId), /quorum/);
  }
  const proof = await claim(cfg, src.name, tx.hash, messageId);
  assert.equal(proof.chainId, to.chainId);
  const call = { to: proof.to, data: proof.data };
  const delivered = await to.gas.connect(to.provider).sendTransaction(call);
  assert.equal((await delivered.wait()).status, 1);
  await assert.rejects(to.provider.call(call), /revert/i);
}

test(
  'two-chain deployment, resume, enrollment, node exports and POP/ETH round trips',
  { timeout: 120000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'popbridge-deploy-'));
    const children = [],
      local = [];
    t.after(async () => {
      for (const c of local) c.provider.destroy();
      for (const child of children) child.kill('SIGTERM');
      await rm(dir, { recursive: true, force: true });
    });
    const base = structuredClone(reference);
    const settings = {};
    for (const c of base.chains) {
      const prefix = c.name === 'popcateum' ? 'POP' : 'ETH';
      const chain = await localChain(c.name, prefix, c.chainId, children);
      local.push(chain);
      c.genesisHash = (await chain.provider.getBlock(0)).hash;
      if (c.name === 'ethereum') {
        await ethereumFixture(chain, c);
        await chain.provider.send('evm_mine', []);
        process.env.ETH_CHAINNODES_RPC = chain.url;
        process.env.ETH_BLOCKPI_RPC = await mirror(chain.url, t);
        for (const provider of c.rpcPool.providers) {
          provider.rps = 300;
          if (provider.ruPerSecond) provider.ruPerSecond = 500000;
        }
      } else process.env.POP_RPC = chain.url;
      process.env[prefix + '_DEPLOYER_KEY'] = chain.gas.privateKey;
      process.env[prefix + '_OWNER_KEY'] = chain.keys[1].privateKey;
      settings[c.name] = {
        owner: chain.keys[1].address,
        deployer: chain.gas.address,
        validators: chain.validators,
        threshold: chain.threshold,
        reorgPeriod: 1,
        confirmations: 1,
        maxTxFeeWei: '100000000000000000',
      };
    }
    const [pop, eth] = local;
    const bad = structuredClone(settings);
    bad.popcateum.validators[1] = bad.popcateum.validators[0];
    assert.throws(() => project(bad, dir, base), /Duplicate/);
    assert.throws(() =>
      project({ ...settings, privateKey: 'never' }, dir, base),
    );
    const configPath = join(dir, 'operators.json');
    await writeFile(configPath, JSON.stringify(settings));
    const cli = (...args) =>
      spawnSync(
        process.execPath,
        [
          fileURLToPath(new URL('../scripts/cli.mjs', import.meta.url)),
          ...args,
          '--config',
          configPath,
        ],
        {
          env: { HOME: process.env.HOME, PATH: process.env.PATH },
          encoding: 'utf8',
        },
      );
    const previewPlan = cli('plan');
    assert.equal(previewPlan.status, 0, previewPlan.stderr);
    assert.equal(
      JSON.parse(previewPlan.stdout).planId,
      project(settings, dir).id,
    );
    assert.match(cli('deploy', '--chain', 'ethereum').stderr, /--broadcast/);
    assert.match(cli('link', '--broadcast').stderr, /--chain/);
    const p = project(settings, dir, base);
    const wrong = project(settings, dir, base);
    wrong.chains.get('popcateum').genesisHash = reference.chains[0].genesisHash;
    await assert.rejects(
      connected(wrong, () => assert.fail('genesis bypass')),
      /genesis mismatch/,
    );
    await connected(p, async () => {
      const checked = await execute(p, 'check');
      for (const name of names)
        assert(checked.deployments[name].core.next.withinBudget);
      const pc = p.chains.get('popcateum');
      pc.maxFee = 1n;
      await assert.rejects(execute(p, 'deploy', 'popcateum'), /maxTxFeeWei/);
      pc.maxFee = BigInt(settings.popcateum.maxTxFeeWei);
      process.env.POP_DEPLOYER_KEY = pop.keys[1].privateKey;
      await assert.rejects(
        execute(p, 'deploy', 'popcateum'),
        /Unexpected signer/,
      );
      process.env.POP_DEPLOYER_KEY = pop.gas.privateKey;
      assert.equal(await pop.provider.getTransactionCount(pop.gas.address), 0);
      for (const name of names) {
        const result = await execute(p, 'deploy', name);
        const { core, routes } = result.deployments[name];
        t.diagnostic(
          name + ' gas: core ' + core.gasUsed + ', routes ' + routes.gasUsed,
        );
        assert.deepEqual(await execute(p, 'deploy', name), result);
      }
      assert.equal(await pop.provider.getTransactionCount(pop.gas.address), 2);
      await assert.rejects(execute(p, 'verify'), /Pending router/);
      const preview = await execute(p, 'link');
      assert.equal(preview.pending.length, 4);
      assert.deepEqual(
        (await execute(p, 'link', 'popcateum')).sent.map((x) => x.step),
        ['link-synthetic'],
      );
      assert.equal((await execute(p, 'link', 'ethereum')).sent.length, 2);
      assert.equal((await execute(p, 'link', 'popcateum')).pending.length, 0);
      assert.equal((await execute(p, 'link', 'ethereum')).sent.length, 0);
      assert((await execute(p, 'verify')).verified);
      const file = join(dir, 'node.json');
      const cfg = await loadConfig(file);
      cfg.chains.get('ethereum').rpcRuntime =
        p.chains.get('ethereum').rpcRuntime;
      assert.equal(cfg.routes.length, 4);
      const text = await readFile(file, 'utf8');
      assert(
        !text.includes(pop.url) &&
          !text.includes(eth.url) &&
          !text.includes(pop.gas.privateKey),
      );
      for (const route of await readJson(join(dir, 'routes.json'))) {
        const [a, b] = route.symbol === 'POP' ? [pop, eth] : [eth, pop];
        const token = new Contract(
          route.recipient,
          [
            'function balanceOf(address) view returns(uint256)',
            'function totalSupply() view returns(uint256)',
          ],
          b.provider,
        );
        const amount = 1000000000000000n;
        await transfer(cfg, a, b, route.sender, amount, true);
        assert.equal(await token.balanceOf(b.keys[0].address), amount);
        assert.equal(await a.provider.getBalance(route.sender), amount);
        const before = await a.provider.getBalance(a.keys[0].address);
        await transfer(cfg, b, a, route.recipient, amount, false);
        assert.equal(await token.totalSupply(), 0n);
        assert.equal(await a.provider.getBalance(route.sender), 0n);
        assert.equal(
          await a.provider.getBalance(a.keys[0].address),
          before + amount,
        );
      }
      const changed = project(
        { ...settings, ethereum: { ...settings.ethereum, threshold: 1 } },
        dir,
        base,
      );
      changed.chains.get('popcateum').client = pc.client;
      const ethChain = p.chains.get('ethereum');
      Object.assign(changed.chains.get('ethereum'), {
        client: ethChain.client,
        rpcRuntime: ethChain.rpcRuntime,
      });
      await assert.rejects(
        execute(changed, 'deploy', 'popcateum'),
        /plan or transaction changed/,
      );
    });
  },
);
