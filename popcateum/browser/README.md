# Local browser verification

Start an owned local demo in one terminal:

```sh
npm run demo -- --port 4181
```

Then, from `popcateum/`:

```sh
npm run test:browser
```

`POPBRIDGE_TEST_URL` can select another loopback HTTP port. Remote hosts are rejected. Tests use simulated EIP-1193 providers forwarding to the demo's unlocked Anvil accounts: account 4 for OKX and account 5 for MetaMask. No private key is read or entered. Browser requests and wallet RPC destinations are restricted to loopback hosts. This does not verify the real wallet extensions or an external chain.

The suite checks actual chain balances and Mailbox delivery for self-claim and sponsored transfers, including wrapped POP redemption and native ETH import. It also checks sponsor rejection with self-claim fallback, wallet rejection, lost broadcast response recovery, invalid input blocking, and the 390 px mobile layout. Screenshots are written to `browser/evidence/`; failure traces and the HTML report remain under this directory.

Multi-wallet checks install OKX through the legacy globals while announcing MetaMask only through EIP-6963. They select MetaMask by its displayed label, send POP and self-claim on the destination chain, and verify that OKX receives no signing request. Switching to OKX must clear the previous recipient and quote, detach MetaMask's event listeners, and connect the distinct OKX account. A separate case verifies legacy MetaMask discovery through `window.ethereum` without an EIP-6963 announcement. The original single-wallet scenarios use the unchanged `installLocalWallet` entry point.

After running transactions in the suite, refresh desktop screenshots from the current UI without sending more transactions:

```sh
node browser/capture.mjs
```

The capture script imports existing transfer records and prepares a destination gas estimate if an unclaimed transfer exists. It asserts that no transaction was submitted.
