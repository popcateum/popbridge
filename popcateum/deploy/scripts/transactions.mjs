import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getAddress, getContractAddress, keccak256 } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { json, readJson, saveNew } from './plan.mjs';

function signer(chain, from, role) {
  const key = (chain.name === 'ethereum' ? 'ETH_' : 'POP_') + role + '_KEY';
  let account;
  try {
    account = privateKeyToAccount(process.env[key]);
  } catch {
    throw new Error('Missing or invalid ' + key);
  }
  assert.equal(account.address, from, 'Unexpected signer in ' + key);
  return account;
}

async function estimate(c, { from, to, data }) {
  const client = c.client;
  const [nonce, pending, block, gasEstimate, fees, balance] = await Promise.all(
    [
      client.getTransactionCount({ address: from }),
      client.getTransactionCount({ address: from, blockTag: 'pending' }),
      client.getBlock(),
      client.estimateGas({ account: from, to, data, value: 0n }),
      client.estimateFeesPerGas(),
      client.getBalance({ address: from }),
    ],
  );
  assert.equal(nonce, pending, 'Resolve pending signer transactions first');
  const gas = (gasEstimate * 115n + 99n) / 100n;
  assert(
    gas <= block.gasLimit && gas <= 16777216n,
    'Gas exceeds transaction or block limit',
  );
  const feeLimit = gas * fees.maxFeePerGas;
  return {
    request: {
      type: 'eip1559',
      chainId: c.chainId,
      nonce,
      to,
      data,
      value: 0n,
      gas,
      ...fees,
    },
    summary: {
      nonce,
      gas,
      feeLimitWei: feeLimit,
      balanceWei: balance,
      withinBudget: feeLimit <= c.maxFee,
      funded: balance >= feeLimit,
    },
  };
}

// The journal holds the signed transaction's hash, never its raw bytes or the key.
// A timeout or an interrupted send must be reconciled by hash before any retry.
export async function transact(c, step, { from, to, data }, broadcast) {
  const file = join(c.dir, c.name + '-' + step + '.json');
  const client = c.client;
  const receiptFile = join(c.dir, c.name + '-' + step + '.receipt.json');
  const intent = {
    planId: c.deploymentPlan.id,
    chainId: c.chainId,
    from,
    to: to ?? null,
    dataHash: keccak256(data),
  };
  let entry = await readJson(file);
  if (entry === undefined) {
    assert(
      !(await readJson(receiptFile)),
      'Missing journal for an existing receipt',
    );
    const { request, summary } = await estimate(c, { from, to, data });
    if (!broadcast) return { step, next: summary };
    assert(summary.withinBudget, 'Transaction exceeds maxTxFeeWei');
    assert(summary.funded, 'Insufficient balance for transaction fee cap');
    const account = signer(c, from, to ? 'OWNER' : 'DEPLOYER');
    const raw = await account.signTransaction(request);
    entry = { intent, nonce: request.nonce, hash: keccak256(raw) };
    await saveNew(join(c.dir, 'plan.json'), c.deploymentPlan);
    await writeFile(file, json(entry), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    });
    process.stderr.write(c.name + ' ' + step + ' ' + entry.hash + '\n');
    assert.equal(
      await client.sendRawTransaction({ serializedTransaction: raw }),
      entry.hash,
      'RPC hash mismatch',
    );
  }
  assert.deepEqual(
    entry.intent,
    intent,
    'Deployment plan or transaction changed',
  );
  const { hash, nonce } = entry;
  const receipt = await client.waitForTransactionReceipt({
    hash,
    confirmations: c.confirmations,
    timeout: Math.min(
      2147483647,
      Math.max(120000, c.blockTime * (c.confirmations + 10) * 2000),
    ),
    checkReplacement: false,
  });
  assert.equal(receipt.transactionHash, hash, 'Transaction replaced');
  assert.equal(
    receipt.status,
    'success',
    'Transaction reverted, review journal',
  );
  const tx = await client.getTransaction({ hash });
  assert(
    tx.chainId === c.chainId &&
      tx.nonce === nonce &&
      getAddress(tx.from) === from &&
      (tx.to ? getAddress(tx.to) : null) === intent.to &&
      keccak256(tx.input) === intent.dataHash &&
      tx.value === 0n &&
      tx.blockHash === receipt.blockHash,
    'Transaction does not match deployment intent',
  );
  assert.equal(
    (await client.getBlock({ blockNumber: receipt.blockNumber })).hash,
    receipt.blockHash,
    'Receipt no longer canonical',
  );
  const result = {
    step,
    hash,
    blockNumber: Number(receipt.blockNumber),
    blockHash: receipt.blockHash,
    gasUsed: receipt.gasUsed,
  };
  if (!to) {
    const address = getContractAddress({ from, nonce: BigInt(nonce) });
    assert(
      receipt.contractAddress &&
        getAddress(receipt.contractAddress) === address,
      'Wrong CREATE address',
    );
    result.address = address;
  }
  await saveNew(receiptFile, result);
  return result;
}
