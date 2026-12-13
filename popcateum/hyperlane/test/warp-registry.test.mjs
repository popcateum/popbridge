import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { Wallet } from 'ethers';
import { warpFiles } from '../warp-registry.mjs';
import { compile, deploy, enroll, mined } from './contracts.mjs';
import { localChain } from './demo.mjs';

test('Warp export validates the public manifest before contacting an RPC', async () => {
  const config = {
    chains: new Map([
      ['pop', {}],
      ['eth', {}],
    ]),
    routes: [],
  };
  const route = {
    origin: 'pop',
    destination: 'eth',
    symbol: 'POP',
    name: 'Popcateum',
    decimals: 18,
    sender: Wallet.createRandom().address,
    recipient: Wallet.createRandom().address,
  };
  assert.equal((await warpFiles(config, [])).size, 0);
  config.routes.push(route);
  for (const [update, error] of [
    [{ symbol: '../../chains' }, /Warp token symbol/],
    [{ name: 'Name\nsecret' }, /Warp token name/],
    [{ token: route.sender }, /backing token/],
    [{ origin: 'unknown' }, /chain pair/],
    [{}, /Both Warp Route directions/],
  ])
    await assert.rejects(warpFiles(config, [{ ...route, ...update }]), error);
});

test('Anvil Warp configs reflect the actual collateral, synthetic and native routers', async (t) => {
  const children = [];
  const chains = new Map();
  t.after(async () => {
    for (const c of chains.values()) c.provider.destroy();
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exit = once(child, 'exit');
      child.kill('SIGTERM');
      await exit;
    }
  });
  const contracts = compile();
  async function local(name, symbol, id) {
    const c = await localChain(name, symbol, id, children);
    chains.set(name, c);
    const key = name.toUpperCase() + '_RPC';
    const old = process.env[key];
    process.env[key] = c.url;
    t.after(() => {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    });
    return c;
  }
  const pop = await local('poptest', 'POP', 7142001);
  const eth = await local('ethtest', 'ETH', 7142002);
  await Promise.all([deploy(pop, eth, contracts), deploy(eth, pop, contracts)]);
  const forward = await enroll(pop, eth);
  const reverse = await enroll(eth, pop);
  const config = {
    chains: new Map(Array.from(chains, ([name, c]) => [name, c.metadata])),
    routes: [...forward, ...reverse],
  };
  const native = {
    ...forward[0],
    symbol: 'POP',
    name: 'Popcateum',
    decimals: 18,
  };
  const collateral = {
    ...reverse[2],
    token: eth.tokenContract.target,
    name: 'Example Token',
    symbol: 'TEST',
    decimals: 18,
  };
  const files = await warpFiles(config, [native, collateral]);
  const file = (symbol, kind) =>
    files.get(`deployments/warp_routes/${symbol}/ethtest-poptest-${kind}.yaml`);
  assert.equal(files.size, 4);
  const [synthetic, backing] = file('POP', 'config').tokens;
  assert.equal(synthetic.symbol, 'bPOP');
  assert.equal(synthetic.standard, 'EvmHypSynthetic');
  assert.equal(backing.standard, 'EvmHypNative');
  assert.equal(
    backing.connections[0].token,
    'ethereum|ethtest|' + eth.synthetic.target,
  );
  assert.equal(
    file('TEST', 'config').tokens[0].collateralAddressOrDenom,
    eth.tokenContract.target,
  );
  assert.equal(file('TEST', 'deploy').ethtest.token, eth.tokenContract.target);
  assert.equal(
    file('TEST', 'deploy').poptest.owner,
    await pop.tokenRouter.owner(),
  );
  assert.equal(file('POP', 'deploy').poptest.mailbox, pop.mailbox.target);
  await assert.rejects(
    warpFiles(config, [native, native]),
    /Duplicate Warp router/,
  );
  await assert.rejects(
    warpFiles(config, [{ ...native, decimals: 6 }]),
    /decimals mismatch/,
  );
  await assert.rejects(
    warpFiles(config, [{ ...collateral, token: undefined }]),
    /Wrong Warp token/,
  );
  await assert.rejects(
    warpFiles(config, [{ ...collateral, symbol: 'USDT' }]),
    /metadata mismatch/,
  );
  await mined(pop.native.setFeeRecipient(await pop.native.owner()));
  await assert.rejects(warpFiles(config, [native]), /Custom Warp fees/);
});
