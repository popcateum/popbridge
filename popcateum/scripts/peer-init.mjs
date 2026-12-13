import assert from 'node:assert/strict';
import { createIdentity } from '../lib/peer-identity.mjs';

try {
  const args = process.argv.slice(2);
  assert(
    args.length === 1 && args[0] && !args[0].startsWith('-'),
    'Usage: node scripts/peer-init.mjs <new-directory>',
  );
  const identity = await createIdentity(args[0]);
  console.log(`Created node TLS identity: ${identity.id}`);
  console.log(`Configuration: ${identity.configPath}`);
  console.log(
    "Copy trusted peers' public node.pem certificates and configure peers.json before starting. Keep node.key private; it is separate from validator keys.",
  );
} catch (error) {
  console.error(`Peer identity initialization failed: ${error.message}`);
  process.exitCode = 1;
}
