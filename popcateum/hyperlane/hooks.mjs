import assert from 'node:assert/strict';
import { Contract, ZeroAddress } from 'ethers';

// solidity/contracts/interfaces/hooks/IPostDispatchHook.sol
const AGGREGATION = 2n;
const MERKLE_TREE = 3n;
const IGP = 4n;
const FALLBACK_ROUTING = 5n;
const PAUSABLE = 7n;
const PROTOCOL_FEE = 8n;
const MAILBOX_DEFAULT = 13n;
const abi = [
  'function hookType() view returns (uint8)',
  'function hooks(bytes) view returns (address[])',
  'function hooks(uint32) view returns (address)',
  'function fallbackHook() view returns (address)',
  'function mailbox() view returns (address)',
];

// Mailbox dispatch runs the required hook and the router's configured hook
// (the Mailbox default only when the router opts in). Check each distinct path.
export async function dispatchChecker(chain, mailbox, requireIgp = false) {
  const required = await mailbox.requiredHook();
  const standard = await mailbox.defaultHook();
  const verified = new Set();

  return async (domain, override) => {
    if (domain === undefined) {
      // Incoming-only configurations lack a destination to resolve routing.
      assert(
        [required, standard].includes(chain.merkleTreeHook),
        'hook not attached to mailbox',
      );
      return;
    }
    const selected = override === ZeroAddress ? standard : override;
    const key = `${domain}/${selected}`;
    if (verified.has(key)) return;
    let insertions = 0;
    const paymasters = [];
    let remaining = 32;
    const path = new Set();
    async function inspect(address) {
      assert(address !== ZeroAddress, 'missing dispatch hook');
      assert(!path.has(address), 'cyclic dispatch hooks');
      assert(remaining-- > 0, 'dispatch hook graph too large');
      path.add(address);
      const hook = new Contract(address, abi, mailbox.runner);
      const type = await hook.hookType();
      if (address === chain.merkleTreeHook) {
        assert.equal(type, MERKLE_TREE, 'invalid MerkleTreeHook type');
        insertions++;
      } else if (type === IGP) {
        paymasters.push(address);
      } else if (type === AGGREGATION) {
        // StaticAggregationHook ignores its message argument.
        const children = await hook['hooks(bytes)']('0x');
        for (const child of children) await inspect(child);
      } else if (type === FALLBACK_ROUTING || type === MAILBOX_DEFAULT) {
        assert.equal(await hook.mailbox(), chain.mailbox, 'wrong hook mailbox');
        if (type === MAILBOX_DEFAULT) await inspect(standard);
        else {
          const route = await hook['hooks(uint32)'](domain);
          await inspect(
            route === ZeroAddress ? await hook.fallbackHook() : route,
          );
        }
      } else {
        assert(
          [PAUSABLE, PROTOCOL_FEE].includes(type),
          `unexpected dispatch hook type ${type} at ${address}`,
        );
      }
      path.delete(address);
    }

    await inspect(required);
    await inspect(selected);
    assert.equal(
      insertions,
      1,
      `expected one Merkle insertion for domain ${domain}`,
    );
    if (requireIgp)
      assert.deepEqual(
        paymasters,
        [chain.interchainGasPaymaster],
        `expected exactly one configured IGP for domain ${domain}`,
      );
    verified.add(key);
  };
}
