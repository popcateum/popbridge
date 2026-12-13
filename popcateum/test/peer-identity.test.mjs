import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { createServer, connect } from 'node:tls';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  chmod,
  copyFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIdentity, loadIdentity } from '../lib/peer-identity.mjs';

const execFileAsync = promisify(execFile);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

test(
  'node identities are unique, private, explicit trust configurations that interoperate over mutual TLS 1.3',
  { timeout: 120_000 },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'popbridge-peer-identity-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const [a, b, c] = await Promise.all(
      ['a', 'b', 'c'].map((name) => createIdentity(join(directory, name))),
    );

    async function configure(
      identity,
      peers,
      listen = { host: '127.0.0.1', port: 0 },
    ) {
      const config = { key: 'node.key', cert: 'node.pem', peers };
      if (listen !== undefined) config.listen = listen;
      await writeFile(identity.configPath, `${JSON.stringify(config)}\n`, {
        mode: 0o600,
      });
      return config;
    }
    await copyFile(join(b.directory, 'node.pem'), join(a.directory, 'b.pem'));
    await copyFile(join(c.directory, 'node.pem'), join(a.directory, 'c.pem'));
    for (const identity of [b, c])
      await copyFile(
        join(a.directory, 'node.pem'),
        join(identity.directory, 'a.pem'),
      );

    await t.test(
      'generation uses independent keys, restrictive modes, safe templates and refuses any overwrite',
      async () => {
        assert.equal(new Set([a.id, b.id, c.id]).size, 3);
        const pem = await readFile(join(a.directory, 'node.pem'));
        const key = await readFile(join(a.directory, 'node.key'));
        const cert = new X509Certificate(pem);
        assert.equal(a.id, cert.fingerprint256);
        assert(cert.checkPrivateKey(createPrivateKey(key)));
        assert.equal(cert.publicKey.asymmetricKeyType, 'rsa');
        assert(cert.publicKey.asymmetricKeyDetails.modulusLength >= 3072);
        assert.equal((await stat(a.directory)).mode & 0o777, 0o700);
        assert.equal(
          (await stat(join(a.directory, 'node.key'))).mode & 0o777,
          0o600,
        );
        assert.equal((await stat(a.configPath)).mode & 0o777, 0o600);
        assert(
          !(await readdir(a.directory)).some((name) => name.startsWith('.')),
        );
        const before = digest(key);
        await assert.rejects(
          createIdentity(a.directory),
          (error) => error.code === 'EEXIST',
        );
        assert.equal(
          digest(await readFile(join(a.directory, 'node.key'))),
          before,
        );
        await assert.rejects(
          loadIdentity(a.configPath),
          /Configure between 1 and 32 trusted peers/,
        );

        const cliDirectory = join(directory, 'cli');
        const script = fileURLToPath(
          new URL('../scripts/peer-init.mjs', import.meta.url),
        );
        const result = await execFileAsync(
          process.execPath,
          [script, cliDirectory],
          { timeout: 60_000 },
        );
        assert.match(result.stdout, /Created node TLS identity/);
        assert.doesNotMatch(result.stdout, /BEGIN.*PRIVATE KEY/);
        assert.deepEqual(
          JSON.parse(await readFile(join(cliDirectory, 'peers.json'), 'utf8'))
            .peers,
          [],
        );
      },
    );

    await t.test(
      'loading returns TLS buffers and pinned fingerprint identities for passive or outbound peers',
      async () => {
        await configure(a, [{ cert: 'b.pem' }]);
        const identity = await loadIdentity(a.configPath);
        assert(Buffer.isBuffer(identity.key) && Buffer.isBuffer(identity.cert));
        assert.equal(identity.id, a.id);
        assert.deepEqual(identity.listen, { host: '127.0.0.1', port: 0 });
        assert.equal(identity.peers[0].id, b.id);
        assert(Buffer.isBuffer(identity.peers[0].cert));
        assert.equal(identity.peers[0].host, undefined);
        await writeFile(
          a.configPath,
          JSON.stringify({
            key: 'node.key',
            cert: 'node.pem',
            peers: [{ cert: 'b.pem', host: '127.0.0.1', port: 9401 }],
          }),
        );
        const outbound = await loadIdentity(a.configPath);
        assert.equal(outbound.listen, undefined);
        assert.equal(outbound.peers[0].host, '127.0.0.1');
        assert.equal(outbound.peers[0].port, 9401);
      },
    );

    await t.test(
      'isolated, duplicate, self, plaintext and malformed endpoint configurations are rejected',
      async () => {
        const base = {
          key: 'node.key',
          cert: 'node.pem',
          listen: { host: '127.0.0.1', port: 0 },
          peers: [{ cert: 'b.pem' }],
        };
        const cases = [
          [{ ...base, peers: [] }, /trusted peers/],
          [
            {
              ...base,
              peers: Array.from({ length: 33 }, () => ({ cert: 'b.pem' })),
            },
            /trusted peers/,
          ],
          [{ ...base, peers: [{ cert: 'node.pem' }] }, /Duplicate or self/],
          [
            { ...base, peers: [{ cert: 'b.pem' }, { cert: 'b.pem' }] },
            /Duplicate or self/,
          ],
          [
            { key: 'node.key', cert: 'node.pem', peers: [{ cert: 'b.pem' }] },
            /Passive peers require/,
          ],
          [{ ...base, plaintext: true }, /unsupported settings/],
          [
            { ...base, peers: [{ cert: 'b.pem', host: '127.0.0.1' }] },
            /both host and port/,
          ],
          [
            {
              ...base,
              peers: [{ cert: 'b.pem', host: 'tls:\/\/127.0.0.1', port: 9401 }],
            },
            /Invalid peer host/,
          ],
          [
            {
              ...base,
              peers: [{ cert: 'b.pem', host: '0.0.0.0', port: 9401 }],
            },
            /reachable host/,
          ],
          [
            { ...base, peers: [{ cert: 'b.pem', host: '127.0.0.1', port: 0 }] },
            /Invalid peer port/,
          ],
          [
            { ...base, listen: { host: '0.0.0.0', port: 0 } },
            /Ephemeral listeners/,
          ],
          [
            { ...base, listen: { host: '127.0.0.1', port: 65536 } },
            /Invalid peer port/,
          ],
          [
            { ...base, peers: [{ cert: join(b.directory, 'node.pem') }] },
            /paths must be relative/,
          ],
        ];
        for (const [config, reason] of cases) {
          await writeFile(a.configPath, JSON.stringify(config));
          await assert.rejects(loadIdentity(a.configPath), reason);
        }
      },
    );

    await t.test(
      'private permissions, key pairing, valid time windows and cryptographic self-signatures are required',
      async () => {
        const base = await configure(a, [{ cert: 'b.pem' }]);
        const keyPath = join(a.directory, 'node.key');
        await chmod(keyPath, 0o644);
        try {
          await assert.rejects(
            loadIdentity(a.configPath),
            /private key must not grant group\/world/,
          );
        } finally {
          await chmod(keyPath, 0o600);
        }
        await chmod(a.configPath, 0o666);
        try {
          await assert.rejects(
            loadIdentity(a.configPath),
            /not be group\/world writable/,
          );
        } finally {
          await chmod(a.configPath, 0o600);
        }
        await writeFile(
          a.configPath,
          JSON.stringify({ ...base, key: '../b/node.key' }),
        );
        await assert.rejects(loadIdentity(a.configPath), /does not match/);
        await symlink('node.key', join(a.directory, 'linked.key'));
        await writeFile(
          a.configPath,
          JSON.stringify({ ...base, key: 'linked.key' }),
        );
        await assert.rejects(
          loadIdentity(a.configPath),
          (error) => error.code === 'ELOOP',
        );
        await writeFile(a.configPath, JSON.stringify(base));

        const originalNow = Date.now;
        try {
          Date.now = () => originalNow() + 400 * 24 * 60 * 60 * 1000;
          await assert.rejects(
            loadIdentity(a.configPath),
            /expired or not yet valid/,
          );
          const cert = new X509Certificate(
            await readFile(join(a.directory, 'node.pem')),
          );
          Date.now = () => Date.parse(cert.validFrom) - 1000;
          await assert.rejects(
            loadIdentity(a.configPath),
            /expired or not yet valid/,
          );
        } finally {
          Date.now = originalNow;
        }

        const originalPeer = await readFile(join(a.directory, 'b.pem'));
        const corrupted = Buffer.from(new X509Certificate(originalPeer).raw);
        corrupted[corrupted.length - 1] ^= 1;
        const encoded = corrupted
          .toString('base64')
          .match(/.{1,64}/g)
          .join('\n');
        await writeFile(
          join(a.directory, 'invalid.pem'),
          `-----BEGIN CERTIFICATE-----\n${encoded}\n-----END CERTIFICATE-----\n`,
        );
        await writeFile(
          a.configPath,
          JSON.stringify({ ...base, peers: [{ cert: 'invalid.pem' }] }),
        );
        await assert.rejects(
          loadIdentity(a.configPath),
          /cryptographically self-signed/,
        );
        await writeFile(
          join(a.directory, 'bundle.pem'),
          Buffer.concat([originalPeer, originalPeer]),
        );
        await writeFile(
          a.configPath,
          JSON.stringify({ ...base, peers: [{ cert: 'bundle.pem' }] }),
        );
        await assert.rejects(
          loadIdentity(a.configPath),
          /exactly one PEM certificate/,
        );
      },
    );

    await t.test(
      'standard mutual TLS 1.3 accepts pinned peers and rejects an unknown node, wrong pin or TLS 1.2',
      async () => {
        await configure(a, [{ cert: 'b.pem' }]);
        await configure(b, [{ cert: 'a.pem' }]);
        await configure(c, [{ cert: 'a.pem' }]);
        const [aIdentity, bIdentity, cIdentity] = await Promise.all(
          [a, b, c].map((identity) => loadIdentity(identity.configPath)),
        );
        const sockets = new Set();
        const server = createServer(
          {
            key: aIdentity.key,
            cert: aIdentity.cert,
            ca: aIdentity.peers.map((peer) => peer.cert),
            requestCert: true,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.3',
            maxVersion: 'TLSv1.3',
          },
          (socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            assert(socket.authorized);
            assert.equal(
              socket.getPeerCertificate().fingerprint256,
              bIdentity.id,
            );
            assert.equal(socket.getProtocol(), 'TLSv1.3');
            socket.end('trusted');
          },
        );
        server.on('tlsClientError', () => {}); // Expected for rejected authentication attempts.
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const port = server.address().port;

        function exchange(identity, pin = aIdentity.id, version = 'TLSv1.3') {
          return new Promise((resolve, reject) => {
            let body = '';
            const client = connect({
              host: '127.0.0.1',
              port,
              key: identity.key,
              cert: identity.cert,
              ca: [aIdentity.cert],
              rejectUnauthorized: true,
              minVersion: version,
              maxVersion: version,
              checkServerIdentity: (_host, certificate) =>
                certificate.fingerprint256 === pin
                  ? undefined
                  : new Error('Untrusted node fingerprint'),
            });
            client.setTimeout(5000, () =>
              client.destroy(new Error('TLS test timed out')),
            );
            client.on('data', (chunk) => {
              body += chunk;
            });
            client.once('error', reject);
            client.once('end', () =>
              body === 'trusted'
                ? resolve(body)
                : reject(new Error('Peer did not authorize the client')),
            );
            client.once('close', () => {
              if (body !== 'trusted')
                reject(new Error('TLS peer closed without authorizing'));
            });
          });
        }
        try {
          assert.equal(await exchange(bIdentity), 'trusted');
          await assert.rejects(exchange(cIdentity));
          await assert.rejects(
            exchange(bIdentity, bIdentity.id),
            /Untrusted node fingerprint/,
          );
          await assert.rejects(exchange(bIdentity, aIdentity.id, 'TLSv1.2'));
        } finally {
          for (const socket of sockets) socket.destroy();
          await new Promise((resolve) => server.close(resolve));
        }
      },
    );
  },
);
