import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  BINARY_NAME,
  PLATFORM_SPECIFIC_PACKAGE_NAME,
} from '@foundry-rs/forge/const.mjs';

// The pinned npm launcher exits successfully even if its Forge child fails.
// Execute that same platform binary directly so a failed build stops signing.
const require = createRequire(import.meta.url);
const binary = require.resolve(
  PLATFORM_SPECIFIC_PACKAGE_NAME('forge') + '/bin/' + BINARY_NAME('forge'),
);

export function forge(args, env) {
  const result = spawnSync(binary, args, {
    cwd: new URL('../', import.meta.url),
    stdio: 'inherit',
    env,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  process.exitCode = forge(process.argv.slice(2), process.env);
