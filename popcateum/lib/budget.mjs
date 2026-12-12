import assert from 'node:assert/strict';
import { Contract, getAddress, parseEther, parseUnits } from 'ethers';
import { mailboxAbi } from './proofs.mjs';

export function policyFor(raw) {
  if (raw?.enabled !== true) return null;
  const p = {
    maxPrice: parseUnits(String(raw.maxGasPriceGwei), 'gwei'),
    maxGas: BigInt(raw.maxGas),
    daily: parseEther(String(raw.dailyBudget)),
    perTransfer: parseEther(String(raw.maxCost)),
    perSender: raw.perSenderPerDay,
    minAmount: parseEther(String(raw.minAmount)),
    allow: new Set(raw.allowedSenders.map(getAddress)),
  };
  assert(
    p.maxGas > 0n &&
      p.maxPrice > 0n &&
      p.daily >= p.perTransfer &&
      p.perTransfer > 0n &&
      p.minAmount > 0n,
    'Invalid sponsor limits',
  );
  assert(
    Number.isSafeInteger(p.perSender) && p.perSender > 0,
    'Invalid sender limit',
  );
  assert(
    p.allow.size > 0 || raw.openToAll === true,
    'Empty sponsor allowlist requires explicit openToAll',
  );
  return p;
}

// Keep full worst-case reservations even after reverts/timeouts. A lost RPC reply must never trigger a second paid submission.
export function reserve(db, chain, item, policy, cost, now = Date.now()) {
  const day = Math.floor(now / 86400000);
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = checkAndInsert();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  function checkAndInsert() {
    const existing = db
      .prepare('SELECT 1 FROM spend WHERE id=?')
      .get(item.messageId);
    if (existing) return 'already-attempted';
    const rows = db
      .prepare('SELECT sender,cost FROM spend WHERE chain=? AND day=?')
      .all(chain, day);
    if (
      rows.filter((row) => row.sender === item.sender).length >=
      policy.perSender
    )
      return 'sender-limit';
    const spent = rows.reduce((sum, row) => sum + BigInt(row.cost), 0n);
    if (cost <= 0n || cost > policy.perTransfer || spent + cost > policy.daily)
      return 'budget-limit';
    db.prepare(
      'INSERT INTO spend(id,chain,day,sender,cost) VALUES(?,?,?,?,?)',
    ).run(item.messageId, chain, day, item.sender, String(cost));
    return null;
  }
}

export async function sponsor(db, dest, item, metadata) {
  const { policy, relayer, config, provider } = dest;
  if (!item.sponsored) return {};
  if (!policy || !relayer) return { sponsorReason: 'disabled' };
  if (policy.allow.size && !policy.allow.has(item.sender))
    return { sponsorReason: 'not-eligible' };
  if (BigInt(item.amount) < policy.minAmount)
    return { sponsorReason: 'minimum' };
  const previous = db
    .prepare('SELECT hash FROM spend WHERE id=?')
    .get(item.messageId);
  if (previous) {
    if (previous.hash) {
      const tx = await provider.getTransaction(previous.hash);
      if (tx && tx.blockNumber === null)
        return { status: 'submitting', relayHash: previous.hash };
    }
    return { sponsorReason: 'already-attempted' };
  }
  const mb = new Contract(config.mailbox.address, mailboxAbi, relayer);
  const gasPrice = BigInt(await provider.send('eth_gasPrice', []));
  if (gasPrice <= 0n || gasPrice > policy.maxPrice)
    return { sponsorReason: 'gas-price' };
  const estimate = await mb.process.estimateGas(metadata, item.message);
  const gasLimit = (estimate * 120n + 99n) / 100n;
  if (gasLimit > policy.maxGas) return { sponsorReason: 'gas-limit' };
  const maxCost = gasLimit * gasPrice;
  if ((await provider.getBalance(await relayer.getAddress())) < maxCost)
    return { sponsorReason: 'low-balance' };
  const reason = reserve(db, config.key, item, policy, maxCost);
  if (reason) return { sponsorReason: reason };
  const tx = await mb.process(metadata, item.message, {
    gasLimit,
    gasPrice,
    type: 0,
    chainId: config.chainId,
  });
  db.prepare('UPDATE spend SET hash=? WHERE id=?').run(tx.hash, item.messageId);
  return { status: 'submitting', relayHash: tx.hash };
}
