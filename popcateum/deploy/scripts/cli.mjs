import assert from 'node:assert/strict';
import { forge } from './forge.mjs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BaseError } from 'viem';
import { execute } from './bridge.mjs';
import { connected, json, names, project, readJson } from './plan.mjs';

const usage =
  'npm run bridge -- plan|check|deploy|link|verify --config <operators.local.json> [--chain popcateum|ethereum --broadcast]';
async function main() {
  const { values, positionals } = parseArgs({
    options: {
      config: { type: 'string' },
      chain: { type: 'string' },
      broadcast: { type: 'boolean' },
      help: { type: 'boolean' },
    },
    allowPositionals: true,
  });
  if (values.help) return process.stdout.write(usage + '\n');
  const [command] = positionals;
  assert(
    positionals.length === 1 &&
      ['plan', 'check', 'deploy', 'link', 'verify'].includes(command) &&
      values.config,
    usage,
  );
  if (values.broadcast || values.chain || command === 'deploy') {
    assert(
      (command === 'deploy' || command === 'link') &&
        values.broadcast &&
        names.includes(values.chain),
      'Only deploy and link can send. Both --broadcast and an explicit --chain are required.',
    );
  }
  const config = resolve(values.config);
  const settings = await readJson(config);
  assert(settings, 'Missing operators file');
  // Always build from this checkout. Never forward RPC URLs or signing keys to the compiler.
  assert.equal(
    forge(['build', '--quiet'], {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
    }),
    0,
    'Foundry build failed',
  );
  const p = project(settings, join(dirname(config), 'deployments'));
  const result =
    command === 'plan'
      ? { planId: p.id, chains: p.plan }
      : await connected(p, () => execute(p, command, values.chain));
  process.stdout.write(json(result));
}

main().catch((error) => {
  // Provider exceptions can contain URLs, request bodies and signed transactions.
  const reason =
    error instanceof BaseError
      ? error.name
      : error instanceof assert.AssertionError || error.constructor === Error
        ? error.message
            .split('\n')[0]
            .replace(/https?:\/\/\S+/gi, '[RPC]')
            .slice(0, 200)
        : error.name;
  process.stderr.write('PopBridge: ' + reason + '\n');
  process.exitCode = 1;
});
