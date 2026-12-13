import assert from 'node:assert/strict';
import { log } from 'node:console';
import { join } from 'node:path';
import { parse } from 'yaml';
import { deploymentFiles, saveNew, validateFiles, yaml } from '../registry.mjs';

// Only write to the ephemeral Anvil fixture. The optional real Registry
// checkout supplies its JSON schemas and never receives test addresses.
export async function testRegistry(config, pop, eth, dir, registryPath) {
  const tokens = {
    [pop.name]: { name: 'Popcateum', symbol: 'POP', decimals: 18 },
    [eth.name]: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  };
  const routes = [
    {
      origin: pop.name,
      destination: eth.name,
      sender: pop.native.target,
      recipient: eth.synthetic.target,
      ...tokens[pop.name],
    },
    {
      origin: eth.name,
      destination: pop.name,
      sender: eth.native.target,
      recipient: pop.synthetic.target,
      ...tokens[eth.name],
    },
    {
      origin: eth.name,
      destination: pop.name,
      sender: eth.tokenRouter.target,
      recipient: pop.tokenRouter.target,
      token: eth.tokenContract.target,
      name: 'Example Token',
      symbol: 'TEST',
      decimals: 18,
    },
  ];
  const metadata = {
    name: pop.name,
    chainId: pop.chainId,
    domainId: pop.chainId,
    protocol: 'ethereum',
    nativeToken: tokens[pop.name],
    blocks: { confirmations: 1, estimateBlockTime: pop.metadata.blockTime },
    rpcUrls: [{ http: 'https://poptest.example.org' }],
    isTestnet: true,
  };
  const files = await deploymentFiles(config, metadata, routes, tokens);
  assert.equal(files.size, 8);
  const addresses = parse(files.get('chains/poptest/addresses.yaml'));
  assert.equal(addresses.mailbox, pop.mailbox.target);
  assert(!('interchainGasPaymaster' in addresses));
  assert.equal(
    parse(files.get('chains/poptest/metadata.yaml')).index.from,
    pop.metadata.startBlock,
  );
  for (const [path, data] of files) {
    assert(
      !data.includes('127.0.0.1') &&
        !data.includes('keyEnv') &&
        !data.includes('GAS_'),
    );
    assert.equal(data.replace(/^#.*\n/, ''), yaml(parse(data)), path);
  }
  if (registryPath) await validateFiles(registryPath, files);
  const dest = join(dir, 'test-registry');
  await saveNew(dest, files, true);
  assert.deepEqual(await saveNew(dest, files, false), []);
  log(
    'Verified local Registry export for POP, ETH and TEST' +
      (registryPath ? ' against checkout schemas' : ''),
  );
}
