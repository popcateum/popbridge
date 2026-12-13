// Isolated Anvil fixture only. No production keys or public RPC inputs.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import solc from 'solc';
import { ContractFactory, ZeroAddress } from 'ethers';
import { pad } from '../config.mjs';

const require = createRequire(import.meta.url);
const source = fileURLToPath(
  new URL('../../../solidity/contracts/', import.meta.url),
);
const sources = [
  'Mailbox',
  'isms/multisig/StorageMultisigIsm',
  'isms/multisig/ValidatorAnnounce',
  'hooks/MerkleTreeHook',
  'hooks/ProtocolFee',
  'hooks/igp/InterchainGasPaymaster',
  'token/HypNative',
  'token/HypERC20',
  'token/HypERC20Collateral',
];

export function compile(extraSources = []) {
  const input = {
    language: 'Solidity',
    sources: Object.fromEntries(
      [...sources, ...extraSources].map((name) => [
        name + '.sol',
        { content: readFileSync(resolve(source, name + '.sol'), 'utf8') },
      ]),
    ),
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: 'cancun',
      outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
    },
  };
  input.sources['CollateralFixture.sol'] = {
    content:
      'import "@openzeppelin/contracts/token/ERC20/presets/ERC20PresetFixedSupply.sol";',
  };
  const output = JSON.parse(
    solc.compile(JSON.stringify(input), {
      import(name) {
        try {
          return {
            contents: readFileSync(
              name.startsWith('@')
                ? require.resolve(name)
                : resolve(source, name),
              'utf8',
            ),
          };
        } catch {
          return { error: 'Missing source ' + name };
        }
      },
    }),
  );
  const errors = output.errors?.filter((e) => e.severity === 'error') ?? [];
  if (errors.length)
    throw new Error(errors.map((e) => e.formattedMessage).join('\n'));
  return Object.assign({}, ...Object.values(output.contracts));
}

export async function mined(tx) {
  return (await tx).wait();
}

export async function deploy(chain, remote, contracts) {
  const { provider } = chain;
  const owner = await provider.getSigner(0);
  async function create(name, ...args) {
    const artifact = contracts[name];
    const instance = await new ContractFactory(
      artifact.abi,
      artifact.evm.bytecode.object,
      owner,
    ).deploy(...args);
    await instance.waitForDeployment();
    return instance;
  }
  const mailbox = await create('Mailbox', chain.chainId);
  const merkleTreeHook = await create('MerkleTreeHook', mailbox.target);
  const validatorAnnounce = await create('ValidatorAnnounce', mailbox.target);
  const protocolFee = await create(
    'ProtocolFee',
    0,
    0,
    owner.address,
    owner.address,
  );
  const interchainGasPaymaster = await create('InterchainGasPaymaster');
  await mined(interchainGasPaymaster.initialize(owner.address, owner.address));
  const ism = await create(
    'StorageMessageIdMultisigIsm',
    remote.validators,
    remote.threshold,
  );
  await mined(
    mailbox.initialize(
      owner.address,
      ism.target,
      merkleTreeHook.target,
      protocolFee.target,
    ),
  );
  const native = await create('HypNative', 1, 1, mailbox.target);
  await mined(native.initialize(ZeroAddress, ism.target, owner.address));
  const synthetic = await create('HypERC20', 18, 1, 1, mailbox.target);
  await mined(
    synthetic.initialize(
      0,
      'Bridged ' + remote.token,
      'b' + remote.token,
      ZeroAddress,
      ism.target,
      owner.address,
    ),
  );
  if (chain.token === 'ETH') {
    chain.tokenContract = await create(
      'ERC20PresetFixedSupply',
      'Example Token',
      'TEST',
      10n ** 21n,
      owner.address,
    );
    chain.tokenRouter = await create(
      'HypERC20Collateral',
      chain.tokenContract.target,
      1,
      1,
      mailbox.target,
    );
    await mined(
      chain.tokenRouter.initialize(ZeroAddress, ism.target, owner.address),
    );
  } else {
    chain.tokenRouter = await create('HypERC20', 18, 1, 1, mailbox.target);
    await mined(
      chain.tokenRouter.initialize(
        0,
        'Bridged Example Token',
        'bTEST',
        ZeroAddress,
        ism.target,
        owner.address,
      ),
    );
  }
  Object.assign(chain, {
    native,
    synthetic,
    mailbox,
    validatorAnnounce,
    metadata: {
      name: chain.name,
      chainId: chain.chainId,
      domainId: chain.chainId,
      genesisHash: (await provider.getBlock(0)).hash,
      startBlock: (await mailbox.deploymentTransaction().wait()).blockNumber,
      blockTime: 0.5,
      reorgPeriod: 1,
      owner: owner.address,
      rpcEnv: chain.name.toUpperCase() + '_RPC',
      validators: chain.validators,
      threshold: chain.threshold,
      mailbox: mailbox.target,
      validatorAnnounce: validatorAnnounce.target,
      merkleTreeHook: merkleTreeHook.target,
      interchainGasPaymaster: interchainGasPaymaster.target,
    },
  });
}

export async function enroll(chain, remote) {
  const routes = [];
  for (const [local, foreign] of [
    [chain.native, remote.synthetic],
    [chain.synthetic, remote.native],
    [chain.tokenRouter, remote.tokenRouter],
  ]) {
    await mined(local.enrollRemoteRouter(remote.chainId, pad(foreign.target)));
    routes.push({
      origin: chain.name,
      sender: local.target,
      destination: remote.name,
      recipient: foreign.target,
    });
  }
  return routes;
}
