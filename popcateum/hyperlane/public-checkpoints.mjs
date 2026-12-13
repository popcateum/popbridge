import assert from 'node:assert/strict';
import { log } from 'node:console';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import {
  Contract,
  Signature,
  Wallet,
  getAddress,
  getBytes,
  hashMessage,
  solidityPackedKeccak256,
  verifyMessage,
} from 'ethers';
import { getCheckpoint, verify } from './checkpoints.mjs';
import {
  checkpointDir,
  pad,
  plans,
  preflight,
  providerFor,
} from './config.mjs';
import { s3Store } from './public-s3.mjs';

const announcement = 'announcement.json';
const latest = 'checkpoint_latest_index.json';
const flag = 'reorg_flag.json';
const checkpoint = (i) => `checkpoint_${i}_with_id.json`;

function announcementData(chain, location) {
  const domain = solidityPackedKeccak256(
    ['uint32', 'bytes32', 'string'],
    [chain.domainId, pad(chain.mailbox), 'HYPERLANE_ANNOUNCEMENT'],
  );
  return getBytes(
    solidityPackedKeccak256(['bytes32', 'string'], [domain, location]),
  );
}

function checkAnnouncement(chain, address, location, record) {
  const { value, signature, serialized_signature: signed } = record;
  assert(
    value.mailbox_address === pad(chain.mailbox) &&
      value.mailbox_domain === chain.domainId &&
      getAddress(value.validator) === address &&
      value.storage_location === location &&
      Signature.from(signature).serialized === signed &&
      verifyMessage(announcementData(chain, location), signed) === address,
    'Wrong validator, mailbox or storage announcement',
  );
}

// Signing permits *any* payer to submit announce(). Never send a transaction.
async function authorize(config, chain, address, location) {
  const [agent] = plans(config, 'validator', chain.name);
  const wallet = new Wallet(agent.secrets.HYP_VALIDATOR_KEY);
  assert(wallet.address === address, 'Wrong publicAddress for validator key');
  await preflight(config, [chain.name]);
  const provider = providerFor(chain);
  try {
    const contract = new Contract(
      chain.validatorAnnounce,
      [
        'function getAnnouncementDigest(string) view returns (bytes32)',
        'function getAnnouncedStorageLocations(address[]) view returns (string[][])',
        'function announce(address,string,bytes) returns (bool)',
      ],
      provider,
    );
    const bytes = announcementData(chain, location);
    assert.equal(
      await contract.getAnnouncementDigest(location),
      hashMessage(bytes),
      'Wrong announcement digest',
    );
    const signed = await wallet.signMessage(bytes);
    const { r, s, v } = Signature.from(signed);
    const record = {
      value: {
        validator: address.toLowerCase(),
        mailbox_address: pad(chain.mailbox),
        mailbox_domain: chain.domainId,
        storage_location: location,
      },
      signature: { r, s, v },
      serialized_signature: signed,
    };
    const [locations] = await contract.getAnnouncedStorageLocations([address]);
    if (locations.includes(location)) return { record, transaction: null };
    const args = [address, location, signed];
    assert(
      await contract.announce.staticCall(...args),
      'Announcement simulation failed',
    );
    return {
      record,
      transaction: {
        chainId: chain.chainId,
        to: chain.validatorAnnounce,
        data: contract.interface.encodeFunctionData('announce', args),
        value: '0x0',
      },
    };
  } catch (error) {
    if (error.code === 'ERR_ASSERTION') throw error;
    throw new Error('Check origin RPC and ValidatorAnnounce compatibility');
  } finally {
    provider.destroy();
  }
}

function index(value) {
  assert(
    Number.isInteger(value) && value >= 0 && value <= 0xffffffff,
    'Invalid checkpoint index',
  );
  return value;
}

// Local files are read-only. Never upload a raw file, replay a peer's feed,
// publish RPC logs, or advance the public index across a hole.
export async function openPublisher(config, options, storage) {
  const chain = config.chains.get(options.chain);
  assert(
    chain?.validator?.publicAddress,
    'Specify --chain and validator.publicAddress',
  );
  assert(!options.announce || options.once, 'Use --announce with --once');
  const address = getAddress(chain.validator.publicAddress);
  assert(chain.validators.includes(address), 'Unregistered validator');
  const location = chain.validator.publicLocation;
  const s3 = storage ?? s3Store(location);
  const path = checkpointDir(chain, address);
  const dir = join(config.state, path);
  const local = async (file) =>
    JSON.parse(await readFile(join(dir, file), 'utf8'));
  checkAnnouncement(
    chain,
    address,
    'file://' + path,
    await local(announcement),
  );
  let current = await s3.get(announcement);
  if (current) checkAnnouncement(chain, address, location, current.value);
  else
    assert(
      options.announce,
      'Run --once --announce to initialize this location',
    );
  assert(!(await s3.get(flag)), 'Public reorg flag set');
  async function checkReorg() {
    if (!existsSync(join(dir, flag))) return;
    if (current) {
      // A flag's presence alone blocks Hyperlane checkpoint readers. Do not
      // copy local diagnostics, which may contain private RPC URLs.
      await s3.put(flag, { reorg: true });
    }
    throw new Error('Validator has a reorg flag');
  }
  await checkReorg();
  const frontier = await s3.get(latest);
  let last = frontier ? index(frontier.value) : -1;
  let etag = frontier?.etag;
  const signedCheckpoint = (position) => {
    const item = getCheckpoint(config.state, chain, address, position);
    assert(item, 'Missing signed checkpoint');
    return verify(chain, address, position, item);
  };
  if (last >= 0) {
    assert(current, 'Refusing to adopt existing S3 checkpoints');
    const old = await s3.get(checkpoint(last));
    assert(
      isDeepStrictEqual(old?.value, signedCheckpoint(last)),
      'Public checkpoint mismatch',
    );
  }
  let transaction;
  if (options.announce) {
    const auth = await authorize(config, chain, address, location);
    transaction = auth.transaction;
    if (!current) {
      await checkReorg();
      await s3.put(announcement, auth.record);
      current = await s3.get(announcement);
      assert(current, 'Announcement not publicly readable');
      checkAnnouncement(chain, address, location, current.value);
    }
  }
  return async function sync() {
    await checkReorg();
    const end = existsSync(join(dir, 'index.json'))
      ? index(await local('index.json'))
      : -1;
    assert(end >= last, 'Local checkpoint index regressed');
    if (end > last) {
      assert(!(await s3.get(flag)), 'Public reorg flag set');
      for (let i = last + 1; i <= end; i++) {
        const key = checkpoint(i);
        const old = await s3.get(key);
        await checkReorg();
        const value = signedCheckpoint(i);
        if (old)
          assert(
            isDeepStrictEqual(old.value, value),
            'Conflicting public checkpoint',
          );
        else await s3.put(key, value);
        if (i === end || i - last >= 32) {
          await checkReorg();
          etag = await s3.put(latest, i, etag);
          assert(etag, 'Missing S3 ETag');
          last = i;
        }
      }
    }
    return {
      address,
      location,
      latestIndex: last < 0 ? null : last,
      transaction,
    };
  };
}

export async function publish(config, options) {
  const sync = await openPublisher(config, options);
  let previous;
  for (;;) {
    const result = await sync();
    if (previous !== result.latestIndex) log(JSON.stringify(result));
    previous = result.latestIndex;
    if (options.once) return;
    await sleep(5000);
  }
}
