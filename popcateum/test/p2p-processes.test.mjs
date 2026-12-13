import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Wallet, parseEther } from 'ethers';
import { fixture } from '../lib/fixture.mjs';
import { createIdentity } from '../lib/peer-identity.mjs';
import { processHarness } from './helpers/processes.mjs';

// Independent, real CLI processes. No shared signature directory, transport key,
// validator key, database, or application state. The only common files are copies
// of public deployment metadata and each node's directly trusted public certs.
test(
  'P2P A-B-relay multihop exchanges both origins, waits for quorum and backfills after process restarts',
  { timeout: 240000 },
  async (t) => {
    const f = await fixture();
    const processes = processHarness();
    t.after(async () => {
      try {
        await processes.close();
      } finally {
        await f.close();
      }
    });
    const [pop, eth] = f.networks;
    const popUser = await pop.provider.getSigner(4);
    const ethUser = await eth.provider.getSigner(5);
    const popAccount = await popUser.getAddress();
    const ethAccount = await ethUser.getAddress();
    const sponsor = Wallet.createRandom();
    const policy = JSON.parse(
      await readFile(
        new URL('../config/sponsor.example.json', import.meta.url),
        'utf8',
      ),
    );
    policy.eth = {
      ...policy.eth,
      enabled: true,
      allowedSenders: [popAccount],
      perSenderPerDay: 5,
    };
    await (
      await (await eth.provider.getSigner(0)).sendTransaction({
        to: sponsor.address,
        value: parseEther(policy.eth.dailyBudget),
      })
    ).wait();

    const manifest = JSON.stringify({
      mode: 'network',
      networks: f.networks.map((network) => network.config),
    });
    const nodes = {};
    for (const name of ['a', 'b', 'relay', 'c']) {
      const directory = join(f.directory, 'node-' + name);
      const identity = await createIdentity(directory);
      const node = {
        name,
        directory,
        identity,
        state: join(directory, 'state'),
        manifest: join(directory, 'pair.json'),
        config: join(directory, 'peers.json'),
      };
      await writeFile(node.manifest, manifest);
      nodes[name] = node;
    }
    assert.equal(
      new Set(Object.values(nodes).map((node) => node.identity.id)).size,
      4,
      'Every process has a distinct transport identity',
    );
    assert.equal(
      new Set(Object.values(nodes).map((node) => node.state)).size,
      4,
    );
    await writeFile(
      join(nodes.relay.directory, 'sponsor.json'),
      JSON.stringify(policy),
    );

    // A -> B <- relay <- C. B and relay accept only directly adjacent pinned certs.
    // Checkpoint zero traverses A-B-relay; checkpoint one traverses C-relay-B-A.
    async function configure(node, peers, listen = false) {
      const entries = [];
      for (const { peer, port } of peers) {
        const cert = 'peer-' + peer.name + '.pem';
        await copyFile(
          join(peer.directory, 'node.pem'),
          join(node.directory, cert),
        );
        entries.push({
          cert,
          ...(port === undefined ? {} : { host: '127.0.0.1', port }),
        });
      }
      await writeFile(
        node.config,
        JSON.stringify({
          key: 'node.key',
          cert: 'node.pem',
          ...(listen ? { listen: { host: '127.0.0.1', port: 0 } } : {}),
          peers: entries,
        }),
      );
    }

    async function launch(node, validatorIndex) {
      const role = validatorIndex === undefined ? 'serve' : 'validator';
      const env = {
        PATH: process.env.PATH,
        POPBRIDGE_MANIFEST: node.manifest,
        POPBRIDGE_STATE: node.state,
        POPBRIDGE_P2P: node.config,
        ...(validatorIndex === undefined
          ? {}
          : { POPBRIDGE_VALIDATOR: f.validators[validatorIndex].privateKey }),
        ...(node.name === 'relay'
          ? {
              POPBRIDGE_RELAYER_ETH: sponsor.privateKey,
              POPBRIDGE_SPONSOR_POLICY: join(node.directory, 'sponsor.json'),
            }
          : {}),
      };
      assert.equal('POPBRIDGE_SIGNATURES' in env, false);
      const child = processes.spawnNode(
        node.name,
        fileURLToPath(new URL('../scripts/' + role + '.mjs', import.meta.url)),
        role === 'serve' ? ['--port', '0'] : [],
        { cwd: node.directory, env },
      );
      if (role === 'serve')
        child.url = await processes.until(
          () =>
            child.log.match(/PopBridge ready (http:\/\/127\.0\.0\.1:\d+)/)?.[1],
          node.name + ' HTTP startup',
        );
      else
        await processes.until(
          () => child.log.includes('Checkpoint validator running'),
          node.name + ' validator startup',
        );
      const config = JSON.parse(await readFile(node.config, 'utf8'));
      if (config.listen)
        child.p2pPort = Number(
          await processes.until(
            () =>
              child.log.match(
                /PopBridge P2P listening 127\.0\.0\.1:(\d+)/,
              )?.[1],
            node.name + ' P2P startup',
          ),
        );
      return child;
    }

    function signers(node, id) {
      const db = new DatabaseSync(join(node.state, 'bridge.sqlite'), {
        readOnly: true,
      });
      try {
        return db
          .prepare(
            'SELECT signer FROM peer_signatures WHERE id=? ORDER BY signer',
          )
          .all(id)
          .map((row) => row.signer);
      } finally {
        db.close();
      }
    }

    function cursorHeight(node, source) {
      const db = new DatabaseSync(join(node.state, 'bridge.sqlite'), {
        readOnly: true,
      });
      try {
        return db
          .prepare('SELECT height FROM cursors WHERE source=?')
          .get(source)?.height;
      } finally {
        db.close();
      }
    }

    await configure(nodes.b, [{ peer: nodes.a }, { peer: nodes.relay }], true);
    const b = await launch(nodes.b);
    await configure(
      nodes.relay,
      [{ peer: nodes.b, port: b.p2pPort }, { peer: nodes.c }],
      true,
    );
    let relay = await launch(nodes.relay);
    await configure(nodes.a, [{ peer: nodes.b, port: b.p2pPort }]);
    await launch(nodes.a, 0);

    const finalize = () =>
      Promise.all(
        f.networks.map((network) =>
          network.provider.send('anvil_mine', ['0x50']),
        ),
      );
    const send = async (network, wallet, recipient, amount, sponsored) =>
      (
        await network.contracts.router
          .connect(wallet)
          .send(false, recipient, amount, sponsored, { value: amount })
      ).wait();
    async function status(chain, receipt) {
      const response = await fetch(
        `${relay.url}/api/transfers/${chain}/${receipt.hash}`,
        { signal: AbortSignal.timeout(3000) },
      );
      assert.equal(response.status, 200);
      return response.json();
    }
    async function indexed(chain, receipt) {
      return processes.until(async () => {
        const result = await status(chain, receipt);
        return result.messageId && result;
      }, 'index ' + chain);
    }
    async function waitSignature(node, id, signer) {
      await processes.until(
        () => signers(node, id).includes(signer),
        `${node.name} received checkpoint ${id} from ${signer}`,
      );
    }
    const firstPopAmount = parseEther('0.02'),
      firstEthAmount = parseEther('0.03');
    const firstPop = await send(pop, popUser, ethAccount, firstPopAmount, true);
    const firstEth = await send(
      eth,
      ethUser,
      popAccount,
      firstEthAmount,
      false,
    );
    await finalize();
    const firstPopView = await indexed('pop', firstPop),
      firstEthView = await indexed('eth', firstEth);
    for (const view of [firstPopView, firstEthView]) {
      await waitSignature(nodes.relay, view.messageId, f.validators[0].address);
      assert.deepEqual(signers(nodes.relay, view.messageId), [
        f.validators[0].address,
      ]);
    }
    for (const [chain, receipt] of [
      ['pop', firstPop],
      ['eth', firstEth],
    ]) {
      const pending = await status(chain, receipt);
      assert.equal(pending.status, 'pending');
      assert.equal(pending.metadata, undefined);
    }
    assert.equal(await eth.provider.getTransactionCount(sponsor.address), 0);
    assert.equal(await eth.contracts.wrappedToken.balanceOf(ethAccount), 0n);
    assert.equal(await pop.contracts.wrappedToken.balanceOf(popAccount), 0n);

    await configure(nodes.c, [{ peer: nodes.relay, port: relay.p2pPort }]);
    let c = await launch(nodes.c, 1);
    for (const view of [firstPopView, firstEthView])
      await waitSignature(nodes.a, view.messageId, f.validators[1].address);
    const direct = await processes.until(async () => {
      const result = await status('eth', firstEth);
      return result.status === 'ready' && result;
    }, 'two-of-three direct claim');
    const paid = await processes.until(async () => {
      const result = await status('pop', firstPop);
      return (result.relayHash || result.deliveryHash) && result;
    }, 'two-of-three sponsored claim');
    const paidReceipt = await eth.provider.getTransactionReceipt(
      paid.relayHash ?? paid.deliveryHash,
    );
    assert.equal(paidReceipt?.status, 1);
    assert.equal(paidReceipt.from, sponsor.address);
    const directReceipt = await (
      await pop.contracts.core.mailbox
        .connect(popUser)
        .process(direct.metadata, direct.message)
    ).wait();
    assert.equal(directReceipt.from, popAccount);
    assert.equal(
      await eth.contracts.wrappedToken.balanceOf(ethAccount),
      firstPopAmount,
    );
    assert.equal(
      await pop.contracts.wrappedToken.balanceOf(popAccount),
      firstEthAmount,
    );

    // Relay is disconnected while both independent validators commit new checkpoints.
    // Restart C as well: its scan cursor already passed these events, so cached P2P
    // backfill (not a fresh signature directory or replayed cursor) must restore quorum.
    await processes.stop(relay);
    const secondPopAmount = parseEther('0.04'),
      secondEthAmount = parseEther('0.05');
    const secondPop = await send(
      pop,
      popUser,
      ethAccount,
      secondPopAmount,
      true,
    );
    const secondEth = await send(
      eth,
      ethUser,
      popAccount,
      secondEthAmount,
      false,
    );
    await finalize();
    const messageId = (network, receipt) => {
      const log = receipt.logs.find(
        (log) =>
          log.address.toLowerCase() ===
            network.config.router.address.toLowerCase() &&
          log.topics[0] ===
            network.contracts.router.interface.getEvent('BridgeTransfer')
              .topicHash,
      );
      assert(log);
      return network.contracts.router.interface.parseLog(log).args.messageId;
    };
    const secondIds = [messageId(pop, secondPop), messageId(eth, secondEth)];
    for (const id of secondIds) {
      await waitSignature(nodes.a, id, f.validators[0].address);
      await waitSignature(nodes.b, id, f.validators[0].address);
      await waitSignature(nodes.c, id, f.validators[1].address);
    }
    await processes.until(
      () =>
        cursorHeight(nodes.c, 'pop') > secondPop.blockNumber &&
        cursorHeight(nodes.c, 'eth') > secondEth.blockNumber,
      'validator persisted both finalized scan cursors before restart',
    );
    await processes.stop(c);
    relay = await launch(nodes.relay);
    for (const id of secondIds)
      await waitSignature(nodes.relay, id, f.validators[0].address);
    assert.equal((await status('pop', secondPop)).status, 'pending');
    assert.equal((await status('eth', secondEth)).status, 'pending');
    assert.equal(await eth.provider.getTransactionCount(sponsor.address), 1);

    await configure(nodes.c, [{ peer: nodes.relay, port: relay.p2pPort }]);
    c = await launch(nodes.c, 1);
    const secondDirect = await processes.until(async () => {
      const result = await status('eth', secondEth);
      return result.status === 'ready' && result;
    }, 'backfilled direct claim');
    const secondPaid = await processes.until(async () => {
      const result = await status('pop', secondPop);
      return (result.relayHash || result.deliveryHash) && result;
    }, 'backfilled sponsored claim');
    const secondPaidReceipt = await eth.provider.getTransactionReceipt(
      secondPaid.relayHash ?? secondPaid.deliveryHash,
    );
    assert.equal(secondPaidReceipt?.status, 1);
    assert.equal(secondPaidReceipt.from, sponsor.address);
    const secondDirectReceipt = await (
      await pop.contracts.core.mailbox
        .connect(popUser)
        .process(secondDirect.metadata, secondDirect.message)
    ).wait();
    await finalize();
    const transfers = [
      ['pop', firstPop, paidReceipt, eth],
      ['eth', firstEth, directReceipt, pop],
      ['pop', secondPop, secondPaidReceipt, eth],
      ['eth', secondEth, secondDirectReceipt, pop],
    ];
    for (const [
      chain,
      sourceReceipt,
      destinationReceipt,
      destination,
    ] of transfers) {
      const complete = await processes.until(async () => {
        const result = await status(chain, sourceReceipt);
        return result.status === 'delivered' && result;
      }, 'finalized P2P delivery');
      assert.equal(complete.deliveryHash, destinationReceipt.hash);
      const logs = await destination.contracts.core.mailbox.queryFilter(
        destination.contracts.core.mailbox.filters.ProcessId(
          complete.messageId,
        ),
        destination.config.startBlock,
        'latest',
      );
      assert.equal(logs.length, 1, 'Only one processing event per message');
    }
    await delay(6500); // One additional network-mode scan after reconnect must not pay twice.
    assert.equal(await eth.provider.getTransactionCount(sponsor.address), 2);
    assert.equal(
      await eth.contracts.wrappedToken.balanceOf(ethAccount),
      firstPopAmount + secondPopAmount,
    );
    assert.equal(
      await pop.contracts.wrappedToken.balanceOf(popAccount),
      firstEthAmount + secondEthAmount,
    );
  },
);
