import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ZeroAddress, getAddress, isHexString } from 'ethers';
import { matchChain, saveNew, yaml } from './registry.mjs';

function signer(value) {
  assert(
    isHexString(value, 20) && value !== ZeroAddress,
    'Expected a public, nonzero EVM address',
  );
  return getAddress(value);
}

function committee(chain) {
  const validators = chain.validators.map(signer);
  assert(new Set(validators).size === validators.length, 'Duplicate validator');
  const { threshold } = chain;
  assert(
    Number.isInteger(threshold) &&
      threshold > 0 &&
      threshold <= Math.min(255, validators.length),
    'Invalid threshold',
  );
  return { type: 'storageMessageIdMultisigIsm', threshold, validators };
}

// Before any contracts exist, read only the public ownership and committee
// choices. Each receiving router verifies the OTHER chain's signatures.
export function planFiles(input, reference) {
  assert(
    input.version === 1 && input.chains.length === 2,
    'Expected two mainnet chains',
  );
  const chains = new Map(input.chains.map((chain) => [chain.name, chain]));
  for (const expected of reference.chains) {
    const actual = chains.get(expected.name);
    matchChain(
      actual,
      { ...expected, protocol: 'ethereum' },
      expected.name === 'ethereum' ? expected : undefined,
    );
    assert.equal(
      actual.genesisHash,
      expected.genesisHash,
      'Unexpected mainnet genesis',
    );
  }
  const pop = chains.get('popcateum'),
    eth = chains.get('ethereum');
  assert(
    pop.interchainGasPaymaster === null && input.relayer?.mode !== 'igp',
    'Initial plan is for self-claim or sponsorship without a Popcateum IGP',
  );
  const owner = signer(pop.owner);
  const ethereumOwner = signer(eth.owner);
  const inbound = committee(eth),
    outbound = committee(pop);
  const files = new Map([
    [
      'popcateum-core.yaml',
      yaml({
        owner,
        proxyAdmin: { owner },
        defaultIsm: {
          type: 'domainRoutingIsm',
          owner,
          domains: { ethereum: inbound },
        },
        defaultHook: { type: 'merkleTreeHook' },
        requiredHook: {
          type: 'protocolFee',
          maxProtocolFee: '0',
          protocolFee: '0',
          beneficiary: owner,
          owner,
        },
      }),
    ],
  ]);
  for (const [symbol, name, origin] of [
    ['POP', 'Popcateum', pop],
    ['ETH', 'Ether', eth],
  ]) {
    const route = {};
    for (const chain of [pop, eth]) {
      const native = chain === origin;
      route[chain.name] = {
        type: native ? 'native' : 'synthetic',
        name: native ? name : 'Bridged ' + symbol,
        symbol: native ? symbol : 'b' + symbol,
        decimals: 18,
        owner: chain === pop ? owner : ethereumOwner,
        interchainSecurityModule: chain === pop ? inbound : outbound,
        ...(chain === eth && { mailbox: eth.mailbox }),
      };
    }
    files.set(
      'deployments/warp_routes/' + symbol + '/ethereum-popcateum-deploy.yaml',
      yaml(route),
    );
  }
  return files;
}

export async function writePlan(config, out) {
  const parse = async (path) => JSON.parse(await readFile(path, 'utf8'));
  const files = planFiles(
    await parse(config),
    await parse(new URL('./node.example.json', import.meta.url)),
  );
  await mkdir(resolve(out), { mode: 0o700 });
  await saveNew(resolve(out), files, true);
}
