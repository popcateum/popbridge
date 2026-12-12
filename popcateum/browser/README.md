# Local browser verification

Start an owned local demo in one terminal:

```sh
npm run demo -- --port 4181
```

Then, from `popcateum/`:

```sh
npm run test:browser
```

`POPBRIDGE_TEST_URL` can select another loopback HTTP port. Remote hosts are rejected. Tests use a test-only OKX-shaped EIP-1193 provider forwarding to the demo's unlocked Anvil account 4; no private key is read or entered. Browser requests and wallet RPC destinations are restricted to loopback hosts. This does not verify the real OKX extension or an external chain.

The suite checks actual chain balances and Mailbox delivery for self-claim and sponsored transfers, including wrapped POP redemption and native ETH import. It also checks sponsor rejection with self-claim fallback, wallet rejection, lost broadcast response recovery, invalid input blocking, and the 390 px mobile layout. Screenshots are written to `browser/evidence/`; failure traces and the HTML report remain under this directory.

After running transactions in the suite, refresh desktop screenshots from the current UI without sending more transactions:

```sh
node browser/capture.mjs
```

The capture script imports existing transfer records and prepares a destination gas estimate if an unclaimed transfer exists. It asserts that no transaction was submitted.
