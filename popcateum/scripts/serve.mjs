import { resolve } from 'node:path';
import { load } from '../lib/networks.mjs';
import { checkpointOptions, run, shutdown } from '../lib/service.mjs';

const signal = shutdown();
const directory = resolve(process.env.POPBRIDGE_STATE ?? '.local/service');
const checkpoints = checkpointOptions();
const networks = await load(
  process.env.POPBRIDGE_MANIFEST ?? '.local/deployment.json',
);
try {
  await run({ networks, signal, directory, ...checkpoints });
} finally {
  for (const n of networks) n.provider.destroy();
}
