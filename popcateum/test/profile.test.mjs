import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Wallet, ZeroHash, parseEther } from 'ethers';
import { fixture } from '../lib/fixture.mjs';
import { addrSort } from '../lib/networks.mjs';

const execFileAsync = promisify(execFile);
const deploymentScript = fileURLToPath(
  new URL('../scripts/deploy.mjs', import.meta.url),
);
const networksModule = new URL('../lib/networks.mjs', import.meta.url).href;
const proofsModule = new URL('../lib/proofs.mjs', import.meta.url).href;

// Failed load() calls are isolated in child processes so their partially created
// RPC providers cannot leak into another test. Only addresses/status leave them.
const loaderScript = `
  import {load} from ${JSON.stringify(networksModule)};
  import {finalizedHeight} from ${JSON.stringify(proofsModule)};
  let networks=[];
  try {
    networks=await load(process.argv[1],process.argv[2]==='validator');
    const summary=[];
    for(const network of networks) summary.push({
      key:network.config.key, local:network.local===true,
      relayer:network.relayer?.address??null, sponsor:Boolean(network.policy),
      finalized:await finalizedHeight(network)
    });
    console.log(JSON.stringify(summary));
  } catch(error) {
    console.error(error.message);
    process.exitCode=1;
  } finally {
    for(const network of networks) network.provider.destroy();
  }
  process.exit(process.exitCode??0);
`;

test(
  'network profiles verify deployed runtime, signer separation and guarded CLI deployment on owned loopbacks',
  { timeout: 120_000 },
  async (t) => {
    const f = await fixture();
    t.after(f.close);
    const manifestPath = join(f.directory, 'profile-manifest.json');
    const cliProfilePath = join(f.directory, 'deployment-profile.json');
    const cliManifestPath = join(f.directory, 'cli-manifest.json');
    const cleanEnvironment = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) => !name.startsWith('POPBRIDGE_'),
      ),
    );

    async function child(args, env = {}) {
      try {
        const result = await execFileAsync(process.execPath, args, {
          cwd: f.directory,
          env: { ...cleanEnvironment, ...env },
          timeout: 45_000,
          maxBuffer: 1024 * 1024,
        });
        return { code: 0, stdout: result.stdout, stderr: result.stderr };
      } catch (error) {
        return {
          code: error.code,
          stdout: error.stdout ?? '',
          stderr: error.stderr ?? '',
        };
      }
    }
    async function writeManifest(manifest) {
      await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
        mode: 0o600,
      });
    }
    const loadProfile = (role = 'relay', env = {}) =>
      child(
        ['--input-type=module', '-e', loaderScript, manifestPath, role],
        env,
      );
    const assertSuccess = (result) =>
      assert.equal(result.code, 0, result.stderr || 'Child process failed');
    const assertRejected = (result, reason) => {
      assert.notEqual(result.code, 0, 'Invalid configuration was accepted');
      if (reason) assert.match(result.stderr, reason);
    };
    const baseManifest = {
      mode: 'network',
      networks: f.networks.map(({ config }) => ({
        ...config,
      })),
    };

    await t.test(
      'generated local addresses load as a verified network manifest without the local finality bypass',
      async () => {
        await writeManifest(baseManifest);
        const result = await loadProfile();
        assertSuccess(result);
        const summary = JSON.parse(result.stdout);
        assert.deepEqual(
          summary.map((network) => network.key),
          ['pop', 'eth'],
        );
        assert(
          summary.every(
            (network) =>
              network.local === false &&
              network.sponsor === false &&
              network.relayer === null,
          ),
        );
        assert(
          summary.every(
            (network) =>
              Number.isSafeInteger(network.finalized) && network.finalized >= 0,
          ),
        );
        const validator = await loadProfile('validator');
        assertSuccess(validator);
        assert(
          JSON.parse(validator.stdout).every(
            (network) => network.relayer === null,
          ),
        );
      },
    );

    await t.test(
      'wrong mode, chain identity, runtime and immutable origin configuration are rejected',
      async () => {
        const badMode = structuredClone(baseManifest);
        badMode.mode = 'local';
        await writeManifest(badMode);
        assertRejected(await loadProfile(), /Use npm run demo/);

        const cases = [
          (manifest) => {
            manifest.networks[0].chainId = 999_999;
          },
          (manifest) => {
            manifest.networks[0].genesisHash = ZeroHash;
          },
          (manifest) => {
            manifest.networks[0].router.codeHash = ZeroHash;
          },
          (manifest) => {
            manifest.networks[1].domain = 999_999;
          },
          (manifest) => {
            manifest.networks[1].threshold = 3;
          },
          (manifest) => {
            manifest.networks[1].validators = Array.from(
              { length: 3 },
              () => Wallet.createRandom().address,
            ).sort(addrSort);
          },
          (manifest) => {
            manifest.networks[0].nativeSymbol = 'ETH';
          },
        ];
        for (const mutate of cases) {
          const malformed = structuredClone(baseManifest);
          mutate(malformed);
          await writeManifest(malformed);
          assertRejected(await loadProfile());
        }
      },
    );

    const deployers = [Wallet.createRandom(), Wallet.createRandom()];
    const deployerEnvironment = {
      POPBRIDGE_MANIFEST: cliManifestPath,
      POPBRIDGE_DEPLOYER_POP: deployers[0].privateKey,
      POPBRIDGE_DEPLOYER_ETH: deployers[1].privateKey,
    };
    const cliProfile = {
      networks: f.networks.map(({ config }, index) => ({
        key: config.key,
        name: `${config.name} owned test node`,
        chainId: config.chainId,
        domain: config.domain,
        rpcUrl: config.rpcUrl,
        genesisHash: config.genesisHash,
        validators: config.validators,
        threshold: config.threshold,
        deployer: deployers[index].address,
        maxTransfer: '100',
        dailyLimit: '500',
      })),
    };

    await t.test(
      'CLI dry-run requires no keys and neither sends transactions nor creates a deployment manifest',
      async () => {
        await writeFile(cliProfilePath, JSON.stringify(cliProfile), {
          mode: 0o600,
        });
        const before = await Promise.all(
          f.networks.map((network) => network.provider.getBlockNumber()),
        );
        const result = await child([deploymentScript, cliProfilePath], {
          POPBRIDGE_MANIFEST: cliManifestPath,
        });
        assertSuccess(result);
        assert.match(result.stdout, /Read-only configuration checks passed/);
        await assert.rejects(
          access(cliManifestPath),
          (error) => error.code === 'ENOENT',
        );
        const after = await Promise.all(
          f.networks.map((network) => network.provider.getBlockNumber()),
        );
        assert.deepEqual(after, before);
      },
    );

    let deployedManifest;
    await t.test(
      'CLI broadcast deploys with fresh funded test keys and refuses to overwrite or repeat a deployment',
      async () => {
        for (const [index, network] of f.networks.entries()) {
          await (
            await network.contracts.router.runner.sendTransaction({
              to: deployers[index].address,
              value: parseEther('10'),
            })
          ).wait();
        }
        const result = await child(
          [deploymentScript, cliProfilePath, '--broadcast'],
          deployerEnvironment,
        );
        assertSuccess(result);
        assert.match(result.stdout, /Deployed and paired/);
        deployedManifest = JSON.parse(await readFile(cliManifestPath, 'utf8'));
        assert.equal(deployedManifest.mode, 'network');
        assert(
          deployedManifest.networks.every(
            (network) => !Object.hasOwn(network, 'sponsor'),
          ),
        );
        await writeManifest(deployedManifest);
        assertSuccess(await loadProfile());

        const before = await Promise.all(
          f.networks.map((network, index) =>
            network.provider.getTransactionCount(deployers[index].address),
          ),
        );
        const repeated = await child(
          [deploymentScript, cliProfilePath, '--broadcast'],
          deployerEnvironment,
        );
        assertRejected(repeated, /EEXIST/);
        const after = await Promise.all(
          f.networks.map((network, index) =>
            network.provider.getTransactionCount(deployers[index].address),
          ),
        );
        assert.deepEqual(after, before);
        assert.deepEqual(
          JSON.parse(await readFile(cliManifestPath, 'utf8')),
          deployedManifest,
        );
      },
    );

    await t.test(
      'relay keys remain separate from validators and owners; validator-only loading never instantiates a relayer',
      async () => {
        const sponsorPolicy = {
          enabled: true,
          allowedSenders: [deployers[0].address],
          maxGas: 600_000,
          maxGasPriceGwei: '50',
          dailyBudget: '1',
          maxCost: '0.03',
          minAmount: '0.000001',
          perSenderPerDay: 20,
        };
        await writeManifest(deployedManifest);
        const policyPath = join(f.directory, 'sponsor.json');
        await writeFile(
          policyPath,
          JSON.stringify({ pop: sponsorPolicy, eth: sponsorPolicy }),
        );
        const relayers = [Wallet.createRandom(), Wallet.createRandom()];
        const relayEnvironment = {
          POPBRIDGE_SPONSOR_POLICY: policyPath,
          POPBRIDGE_RELAYER_POP: relayers[0].privateKey,
          POPBRIDGE_RELAYER_ETH: relayers[1].privateKey,
        };
        const valid = await loadProfile('relay', relayEnvironment);
        assertSuccess(valid);
        assert.deepEqual(
          JSON.parse(valid.stdout).map((network) => network.relayer),
          relayers.map((wallet) => wallet.address),
        );
        assert(JSON.parse(valid.stdout).every((network) => network.sponsor));

        assertRejected(
          await loadProfile('relay', { POPBRIDGE_SPONSOR_POLICY: policyPath }),
          /32-byte key is required/,
        );
        const direct = await loadProfile();
        assertSuccess(direct);
        assert(JSON.parse(direct.stdout).every((network) => !network.sponsor));
        assertRejected(
          await loadProfile('relay', {
            ...relayEnvironment,
            POPBRIDGE_RELAYER_POP: f.validators[0].privateKey,
          }),
          /Keep validator and relay signers separate/,
        );
        assertRejected(
          await loadProfile('relay', {
            ...relayEnvironment,
            POPBRIDGE_RELAYER_POP: deployers[0].privateKey,
          }),
          /Keep relay and owner signers separate/,
        );

        await writeFile(
          policyPath,
          JSON.stringify({ pop: { enabled: false }, eth: sponsorPolicy }),
        );
        const oneWay = await loadProfile('relay', {
          POPBRIDGE_SPONSOR_POLICY: policyPath,
          POPBRIDGE_RELAYER_ETH: relayers[1].privateKey,
        });
        assertSuccess(oneWay);
        assert.deepEqual(
          JSON.parse(oneWay.stdout).map((n) => n.sponsor),
          [false, true],
        );

        // A validator process ignores absent or even malformed relay credentials.
        const validator = await loadProfile('validator', {
          POPBRIDGE_SPONSOR_POLICY: policyPath,
          POPBRIDGE_RELAYER_POP: 'invalid',
        });
        assertSuccess(validator);
        assert(
          JSON.parse(validator.stdout).every(
            (network) => !network.sponsor && network.relayer === null,
          ),
        );
      },
    );
  },
);
