import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { getAddress, parseEther, ZeroAddress } from 'ethers';
import {
  addrSort,
  checkPair,
  deployNetworks,
  rpc,
  walletFor,
} from '../lib/networks.mjs';
import { finalizedHeight } from '../lib/proofs.mjs';

const file = process.argv[2];
assert(
  file && !file.startsWith('-'),
  'Usage: npm run deploy -- <profile.json> [--broadcast]',
);
const profile = JSON.parse(await readFile(file, 'utf8'));
for (const c of profile.networks)
  c.validators = c.validators.map(getAddress).sort(addrSort);
checkPair(profile);
const providers = [];
const output = resolve(
  process.env.POPBRIDGE_MANIFEST ?? '.local/deployment.json',
);
try {
  for (const c of profile.networks) {
    assert(!c.validators.includes(ZeroAddress));
    assert(
      parseEther(c.maxTransfer) > 0n &&
        parseEther(c.dailyLimit) >= parseEther(c.maxTransfer),
    );
    const owner = getAddress(c.deployer);
    assert(
      owner !== ZeroAddress &&
        !profile.networks.some((n) => n.validators.includes(owner)),
      'Separate deployer and validator keys',
    );
    const provider = rpc(c.rpcUrl);
    providers.push(provider);
    assert.equal(
      BigInt(await provider.send('eth_chainId', [])),
      BigInt(c.chainId),
    );
    assert.equal((await provider.getBlock(0))?.hash, c.genesisHash);
    const head = await finalizedHeight({ provider, config: c });
    console.log(
      c.name,
      'chain',
      c.chainId,
      'domain',
      c.domain,
      'finalized',
      head,
      'owner',
      c.deployer,
      'max / daily',
      c.maxTransfer,
      c.dailyLimit,
    );
  }
  if (process.argv.includes('--broadcast')) {
    for (const [i, c] of profile.networks.entries()) {
      c.signer = walletFor(
        'POPBRIDGE_DEPLOYER_' + c.key.toUpperCase(),
        providers[i],
      );
      assert.equal(
        c.signer.address,
        getAddress(c.deployer),
        'Unexpected deployer',
      );
    }
    await mkdir(dirname(output), { recursive: true });
    // Never overwrite an existing manifest or silently rerun a partially completed deployment.
    await writeFile(
      output,
      JSON.stringify({ mode: 'incomplete', created: new Date().toISOString() }),
      { flag: 'wx', mode: 0o600 },
    );
    const chains = await deployNetworks(profile.networks);
    await writeFile(
      output,
      JSON.stringify(
        { mode: 'network', networks: chains.map((n) => n.config) },
        null,
        2,
      ) + '\n',
    );
    console.log('Deployed and paired. Save the verified manifest:', output);
  } else
    console.log(
      'Read-only configuration checks passed. No transactions submitted.',
    );
} finally {
  for (const provider of providers) provider.destroy();
}
