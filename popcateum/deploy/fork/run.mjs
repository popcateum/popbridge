import assert from 'node:assert/strict';
import { createPublicClient, http } from 'viem';
import { forge } from '../scripts/forge.mjs';
import { reference } from '../scripts/plan.mjs';

// Load-balanced RPC backends can disagree briefly at the tip. Pin the exact
// state used for each fork and print the numbers for a repeatable run.
const env = {
  HOME: process.env.HOME,
  PATH: process.env.PATH,
  FOUNDRY_PROFILE: 'fork',
};
for (const [i, rpc, height] of [
  [0, 'POP_RPC', 'POP_FORK_BLOCK'],
  [1, 'ETH_CHAINNODES_RPC', 'ETH_FORK_BLOCK'],
]) {
  assert(process.env[rpc], 'Missing ' + rpc);
  env[rpc] = process.env[rpc];
  const client = createPublicClient({ transport: http(env[rpc]) });
  const chain = reference.chains[i];
  try {
    assert.equal(await client.getChainId(), chain.chainId);
    assert.equal(
      (await client.getBlock({ blockNumber: 0n })).hash,
      chain.genesisHash,
    );
    const number = process.env[height]
      ? BigInt(process.env[height])
      : (await client.getBlockNumber()) - 12n;
    const block = await client.getBlock({ blockNumber: number });
    env[height] = String(number);
    process.stdout.write(height + '=' + number + ' ' + block.hash + '\n');
  } catch {
    throw new Error('Could not verify chain or fork block using ' + rpc);
  }
}
process.exitCode = forge(['test'], env);
