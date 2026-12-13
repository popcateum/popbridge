import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import solc from 'solc';

const require = createRequire(import.meta.url);
export const packageDirectory = fileURLToPath(new URL('../', import.meta.url));
const repositoryDirectory = path.resolve(packageDirectory, '..');
const artifactsDirectory = path.join(packageDirectory, 'artifacts');
const deliveredNames = new Set([
  'PopCore',
  'Mailbox',
  'MerkleTreeHook',
  'ZeroFeeHook',
  'DenyAllIsm',
  'PinnedMessageIdMultisigIsm',
  'PopRouter',
  'PopWrapped',
]);

export function readArtifact(name) {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(name))
    throw new Error('Invalid artifact name');
  return JSON.parse(
    readFileSync(path.join(artifactsDirectory, `${name}.json`), 'utf8'),
  );
}

export async function build() {
  const sources = Object.fromEntries(
    readdirSync(path.join(packageDirectory, 'contracts'))
      .filter((name) => name.endsWith('.sol'))
      .map((name) => [
        `popcateum/contracts/${name}`,
        {
          content: readFileSync(
            path.join(packageDirectory, 'contracts', name),
            'utf8',
          ),
        },
      ]),
  );
  const input = {
    language: 'Solidity',
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'london',
      outputSelection: {
        '*': {
          '*': [
            'abi',
            'evm.bytecode.object',
            'evm.deployedBytecode.object',
            'metadata',
          ],
        },
      },
    },
  };
  const output = JSON.parse(
    solc.compile(JSON.stringify(input), {
      import: (name) => {
        try {
          const resolved = name.startsWith('@')
            ? require.resolve(name)
            : path.resolve(repositoryDirectory, name);
          if (
            !name.startsWith('@') &&
            !resolved.startsWith(`${repositoryDirectory}${path.sep}`)
          )
            throw new Error('Import outside repository');
          return { contents: readFileSync(resolved, 'utf8') };
        } catch (error) {
          return { error: `${name}: ${error.message}` };
        }
      },
    }),
  );
  const errors = (output.errors ?? []).filter(
    (error) => error.severity === 'error',
  );
  if (errors.length)
    throw new Error(errors.map((error) => error.formattedMessage).join('\n'));
  mkdirSync(artifactsDirectory, { recursive: true });
  const names = [];
  for (const [sourceName, contracts] of Object.entries(output.contracts)) {
    for (const [contractName, contract] of Object.entries(contracts)) {
      if (
        !deliveredNames.has(contractName) &&
        !Object.hasOwn(sources, sourceName)
      )
        continue;
      const artifact = {
        contractName,
        sourceName,
        compiler: solc.version(),
        evmVersion: 'london',
        abi: contract.abi,
        bytecode: `0x${contract.evm.bytecode.object}`,
        deployedBytecode: `0x${contract.evm.deployedBytecode.object}`,
        metadata: JSON.parse(contract.metadata),
      };
      if (contract.evm.deployedBytecode.object.length / 2 > 24_576)
        throw new Error(`${contractName} exceeds EIP-170`);
      if (contract.evm.bytecode.object.length / 2 > 49_152)
        throw new Error(`${contractName} exceeds EIP-3860 initcode limit`);
      writeFileSync(
        path.join(artifactsDirectory, `${contractName}.json`),
        `${JSON.stringify(artifact, null, 2)}\n`,
      );
      names.push(contractName);
    }
  }
  return names;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  console.log(
    `Built actual Hyperlane and Popcateum contracts: ${(await build()).join(', ')}`,
  );
}
