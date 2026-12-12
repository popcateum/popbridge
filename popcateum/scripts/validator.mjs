import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { load, walletFor } from '../lib/networks.mjs';
import { run, shutdown } from '../lib/service.mjs';

const signal = shutdown();
const wallet = walletFor('POPBRIDGE_VALIDATOR');
const directory = resolve(
  process.env.POPBRIDGE_STATE ?? '.local/validator-' + wallet.address,
);
const signatures = resolve(
  process.env.POPBRIDGE_SIGNATURES ?? '.local/signatures',
);
const networks = await load(
  process.env.POPBRIDGE_MANIFEST ?? '.local/deployment.json',
  true,
);
try {
  assert(
    networks.some((n) => n.config.validators.includes(wallet.address)),
    'Unregistered validator',
  );
  await run({
    networks,
    signal,
    directory,
    signatures,
    validators: [wallet],
    validatorOnly: true,
  });
} finally {
  for (const n of networks) n.provider.destroy();
}
