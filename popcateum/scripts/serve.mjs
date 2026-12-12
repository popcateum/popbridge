import { resolve } from 'node:path';
import { load } from '../lib/networks.mjs';
import { run, shutdown } from '../lib/service.mjs';

const signal = shutdown();
const directory = resolve(process.env.POPBRIDGE_STATE ?? '.local/service');
const signatures = resolve(
  process.env.POPBRIDGE_SIGNATURES ?? '.local/signatures',
);
const networks = await load(
  process.env.POPBRIDGE_MANIFEST ?? '.local/deployment.json',
);
try {
  await run({ networks, signal, directory, signatures });
} finally {
  for (const n of networks) n.provider.destroy();
}
