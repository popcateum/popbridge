import assert from 'node:assert/strict';
import { join } from 'node:path';
import { encodeDeployData, encodeFunctionData, parseAbi, zeroHash } from 'viem';
import { pad, preflight } from '../../hyperlane/config.mjs';
import { warpFiles } from '../../hyperlane/warp-registry.mjs';
import { names, peer, saveNew, readJson } from './plan.mjs';
import {
  inspectMailbox,
  inspectCore,
  inspectRoutes,
  read,
} from './inspect.mjs';
import { transact } from './transactions.mjs';

async function deploy(c, remote, broadcast) {
  const core = await transact(
    c,
    'core',
    { from: c.deployer, data: c.coreData },
    broadcast,
  );
  if (!core.address) return { core };
  await inspectCore(c, remote, core);
  const data = encodeDeployData({ ...c.routes, args: [core.address] });
  const routes = await transact(
    c,
    'routes',
    { from: c.deployer, data },
    broadcast,
  );
  if (!routes.address) return { core, routes };
  await inspectRoutes(c, routes, core.address);
  const {
    chainId,
    owner,
    mailbox,
    merkleTreeHook,
    validatorAnnounce,
    startBlock,
    ism,
    proxyAdmin,
    nativeImplementation,
    syntheticImplementation,
    nativeRouter,
    syntheticRouter,
  } = c;
  return {
    core,
    routes,
    chainId,
    owner,
    mailbox,
    merkleTreeHook,
    validatorAnnounce,
    startBlock,
    ism,
    proxyAdmin,
    nativeImplementation,
    syntheticImplementation,
    nativeRouter,
    syntheticRouter,
    mailboxImplementation: c.mailboxImplementation,
    defaultIsm: c.defaultIsm,
    protocolFee: c.protocolFee,
  };
}

const enroll = parseAbi(['function enrollRemoteRouter(uint32,bytes32)']);
async function linked(c, to, domain, target) {
  const domains = await read(c, to, 'domains');
  const current = await read(c, to, 'routers', [domain]);
  if (!domains.length && current === zeroHash) return false;
  assert(
    domains.length === 1 && domains[0] === domain && current === target,
    'Unexpected router enrollment at ' + to,
  );
  return true;
}

async function links(p) {
  const pending = [];
  // Register the receiving synthetic on each chain before native deposits can start.
  for (const type of ['synthetic', 'native'])
    for (const c of p.chains.values()) {
      const remote = p.chains.get(peer(c.name));
      const to = c[type + 'Router'];
      const target = pad(
        type === 'synthetic' ? remote.nativeRouter : remote.syntheticRouter,
      );
      const args = [remote.domainId, target];
      const call = { abi: enroll, functionName: 'enrollRemoteRouter', args };
      const step = 'link-' + type;
      const tx = { from: c.owner, to, data: encodeFunctionData(call) };
      const journal = await readJson(
        join(p.dir, c.name + '-' + step + '.json'),
      );
      if (journal) await transact(c, step, tx, false);
      if (await linked(c, to, ...args)) continue;
      assert(!journal, 'Previously enrolled router disconnected');
      await c.client.simulateContract({
        ...call,
        address: to,
        account: c.owner,
      });
      pending.push({
        chain: c.name,
        chainId: c.chainId,
        step,
        ...tx,
        value: '0',
        remoteDomain: remote.domainId,
        remoteRouter: target,
      });
    }
  return pending;
}

async function connectOwners(p, selected) {
  const pending = await links(p);
  if (!selected) return { pending };
  const sent = [];
  for (const call of pending) {
    if (selected !== call.chain) continue;
    const c = p.chains.get(call.chain);
    const remote = p.chains.get(peer(c.name));
    if (
      call.step === 'link-native' &&
      !(await linked(
        remote,
        remote.syntheticRouter,
        c.domainId,
        pad(c.nativeRouter),
      ))
    )
      continue;
    sent.push(await transact(c, call.step, call, true));
    assert(
      await linked(c, call.to, call.remoteDomain, call.remoteRouter),
      'Enrollment not visible',
    );
  }
  return { sent, pending: await links(p) };
}

async function verify(p) {
  assert.equal((await links(p)).length, 0, 'Pending router enrollments');
  const routes = names.map((origin) => {
    const destination = peer(origin);
    const pop = origin === 'popcateum';
    return {
      origin,
      sender: p.chains.get(origin).nativeRouter,
      destination,
      recipient: p.chains.get(destination).syntheticRouter,
      name: pop ? 'Popcateum' : 'Ether',
      symbol: pop ? 'POP' : 'ETH',
      decimals: 18,
    };
  });
  const node = structuredClone(p.node);
  node.routes = routes.flatMap(({ origin, sender, destination, recipient }) => [
    { origin, sender, destination, recipient },
    {
      origin: destination,
      sender: recipient,
      destination: origin,
      recipient: sender,
    },
  ]);
  const quotes = {};
  for (const entry of node.chains) {
    const c = p.chains.get(entry.name);
    const remote = p.chains.get(peer(c.name));
    const {
      mailbox,
      merkleTreeHook,
      validatorAnnounce,
      startBlock,
      nativeRouter,
      syntheticRouter,
    } = c;
    Object.assign(entry, {
      mailbox,
      merkleTreeHook,
      validatorAnnounce,
      startBlock,
    });
    for (const router of [nativeRouter, syntheticRouter]) {
      const quote = await read(c, router, 'quoteTransferRemote', [
        remote.domainId,
        pad(remote.owner),
        1n,
      ]);
      assert(
        quote[1].amount === 1n && quote[2].amount === 0n,
        'Unexpected transfer fee or scale',
      );
      quotes[c.name + '/' + router] = quote[0].amount;
    }
  }
  const checked = { chains: p.chains, routes: node.routes };
  await preflight(checked, names);
  await warpFiles(checked, routes);
  await saveNew(join(p.dir, 'routes.json'), routes);
  await saveNew(join(p.dir, 'node.json'), node);
  return { verified: true, output: p.dir, dispatchQuotesWei: quotes };
}

export async function execute(p, command, selected) {
  const previous = await readJson(join(p.dir, 'plan.json'));
  if (previous)
    assert.equal(previous.id, p.id, 'Deployment plan or transaction changed');
  const quote = await inspectMailbox(
    p.chains.get('ethereum'),
    p.chains.get('popcateum'),
  );
  const deployments = {};
  for (const name of names) {
    if (command === 'deploy' && name !== selected) continue;
    const c = p.chains.get(name);
    deployments[name] = await deploy(
      c,
      p.chains.get(peer(name)),
      command === 'deploy',
    );
  }
  if (names.every((name) => deployments[name]?.routes?.address))
    await saveNew(join(p.dir, 'addresses.json'), {
      planId: p.id,
      addresses: deployments,
    });
  if (command === 'check' || command === 'deploy')
    return { planId: p.id, ethereumDispatchQuoteWei: quote, deployments };
  for (const name of names)
    assert(
      deployments[name].routes?.address,
      'Deploy both chains before enrollment',
    );
  if (command === 'link') return connectOwners(p, selected);
  assert.equal(command, 'verify');
  return verify(p);
}
