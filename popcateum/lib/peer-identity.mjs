import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  mkdir,
  open,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createPrivateKey,
  randomBytes,
  randomUUID,
  X509Certificate,
} from 'node:crypto';
import { isIP } from 'node:net';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createSecureContext } from 'node:tls';

const execFileAsync = promisify(execFile);
const serverAuth = '1.3.6.1.5.5.7.3.1';
const clientAuth = '1.3.6.1.5.5.7.3.2';
const maxPeers = 32;

function object(value, allowed, label) {
  assert(
    value && typeof value === 'object' && !Array.isArray(value),
    `${label} must be an object`,
  );
  assert(
    Object.keys(value).every((key) => allowed.includes(key)),
    `${label} contains unsupported settings`,
  );
}

function relativeFile(base, value) {
  assert(
    typeof value === 'string' &&
      value.length > 0 &&
      !isAbsolute(value) &&
      !value.includes('\0'),
    'Identity file paths must be relative to the JSON config',
  );
  return resolve(base, value);
}

async function readTrustedFile(
  filename,
  { privateKey = false, limit = 64 * 1024 } = {},
) {
  const handle = await open(
    filename,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const stat = await handle.stat();
    assert(
      stat.isFile() && stat.size > 0 && stat.size <= limit,
      'Identity file must be a nonempty bounded regular file',
    );
    assert(
      (stat.mode & 0o022) === 0,
      'Identity files must not be group/world writable',
    );
    if (privateKey) {
      assert(
        (stat.mode & 0o077) === 0,
        'Node private key must not grant group/world permissions',
      );
      if (typeof process.getuid === 'function')
        assert.equal(
          stat.uid,
          process.getuid(),
          'Node private key must belong to the running user',
        );
    }
    const value = await handle.readFile();
    assert(value.length <= limit, 'Identity file exceeds its size limit');
    return value;
  } finally {
    await handle.close();
  }
}

function certificate(pem) {
  const encoded = pem.toString('ascii');
  assert(
    /^\s*-----BEGIN CERTIFICATE-----\r?\n(?:[A-Za-z0-9+/=]+\r?\n)+-----END CERTIFICATE-----\s*$/.test(
      encoded,
    ),
    'Expected exactly one PEM certificate',
  );
  let cert;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new Error('Invalid node certificate');
  }
  const now = Date.now();
  assert(
    Date.parse(cert.validFrom) <= now && now < Date.parse(cert.validTo),
    'Node certificate is expired or not yet valid',
  );
  assert(
    cert.subject === cert.issuer &&
      cert.checkIssued(cert) &&
      cert.verify(cert.publicKey),
    'Node certificate must be cryptographically self-signed',
  );
  assert(cert.ca, 'Node certificate must be a self-signed trust anchor');
  assert(
    cert.keyUsage?.includes(serverAuth) && cert.keyUsage.includes(clientAuth),
    'Node certificate must allow TLS server and client authentication',
  );
  assert(
    /^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(cert.fingerprint256),
    'Invalid node fingerprint',
  );
  return cert;
}

function host(value) {
  assert(
    typeof value === 'string' &&
      value.length > 0 &&
      value.length <= 253 &&
      !/[\s/\\@%?#]/.test(value),
    'Invalid peer host',
  );
  if (isIP(value)) return value;
  assert(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/.test(
      value,
    ),
    'Invalid peer host',
  );
  return value;
}

function endpoint(value, listening) {
  object(
    value,
    ['host', 'port'],
    listening ? 'Listen endpoint' : 'Peer endpoint',
  );
  const hostname = host(value.host);
  const ephemeral = listening && value.port === 0;
  assert(
    Number.isSafeInteger(value.port) &&
      value.port >= (ephemeral ? 0 : 1) &&
      value.port <= 65535,
    'Invalid peer port',
  );
  if (ephemeral)
    assert(
      ['127.0.0.1', '::1', 'localhost'].includes(hostname),
      'Ephemeral listeners must use loopback',
    );
  if (!listening)
    assert(
      !['0.0.0.0', '::'].includes(hostname),
      'Outbound peers need a reachable host',
    );
  return { host: hostname, port: value.port };
}

/** Self-signed TLS node identities are separate from bridge validator keys. */
export async function createIdentity(directory) {
  const target = resolve(directory);
  await mkdir(target, { mode: 0o700 }); // Exclusive: never reuse an existing directory.
  const temporaryKey = join(target, '.node.key.tmp');
  const temporaryCert = join(target, '.node.pem.tmp');
  const requestConfig = join(target, '.openssl.cnf');
  const keyPath = join(target, 'node.key');
  const certPath = join(target, 'node.pem');
  const configPath = join(target, 'peers.json');
  const created = [temporaryKey, temporaryCert, requestConfig];
  try {
    const config = `[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = node_tls\n[dn]\nCN = PopBridge-${randomUUID()}\n[node_tls]\nbasicConstraints = critical,CA:TRUE,pathlen:0\nkeyUsage = critical,digitalSignature,keyEncipherment,keyCertSign\nextendedKeyUsage = serverAuth,clientAuth\nsubjectKeyIdentifier = hash\nauthorityKeyIdentifier = keyid:always\n`;
    await writeFile(requestConfig, config, { flag: 'wx', mode: 0o600 });
    try {
      await execFileAsync(
        'openssl',
        [
          'req',
          '-new',
          '-x509',
          '-newkey',
          'rsa:3072',
          '-nodes',
          '-sha256',
          '-days',
          '365',
          '-set_serial',
          `0x${randomBytes(16).toString('hex')}`,
          '-config',
          requestConfig,
          '-keyout',
          temporaryKey,
          '-out',
          temporaryCert,
        ],
        { timeout: 60_000, maxBuffer: 1024 * 1024 },
      );
    } catch (error) {
      throw new Error(
        error.code === 'ENOENT'
          ? 'openssl is required to create a node identity'
          : 'OpenSSL could not create the node TLS identity',
      );
    }
    await chmod(temporaryKey, 0o600);
    await chmod(temporaryCert, 0o644);
    const cert = certificate(await readFile(temporaryCert));
    const key = createPrivateKey(await readFile(temporaryKey));
    assert(cert.checkPrivateKey(key), 'Generated TLS key/certificate mismatch');
    await copyFile(temporaryKey, keyPath, constants.COPYFILE_EXCL);
    created.push(keyPath);
    await copyFile(temporaryCert, certPath, constants.COPYFILE_EXCL);
    created.push(certPath);
    await writeFile(
      configPath,
      `${JSON.stringify(
        {
          key: 'node.key',
          cert: 'node.pem',
          listen: { host: '127.0.0.1', port: 9400 },
          peers: [],
        },
        null,
        2,
      )}\n`,
      { flag: 'wx', mode: 0o600 },
    );
    created.push(configPath);
    for (const file of [temporaryKey, temporaryCert, requestConfig])
      await unlink(file);
    return { directory: target, configPath, id: cert.fingerprint256 };
  } catch (error) {
    for (const file of created) {
      try {
        await unlink(file);
      } catch (cleanup) {
        if (cleanup.code !== 'ENOENT') throw cleanup;
      }
    }
    try {
      await rmdir(target);
    } catch (cleanup) {
      if (!['ENOENT', 'ENOTEMPTY'].includes(cleanup.code)) throw cleanup;
    }
    throw error;
  }
}

/** Load an explicit certificate allowlist. No public CAs, plaintext, or trust-on-first-use. */
export async function loadIdentity(filename) {
  const configPath = resolve(filename);
  const config = JSON.parse(
    (await readTrustedFile(configPath, { limit: 128 * 1024 })).toString('utf8'),
  );
  object(config, ['key', 'cert', 'listen', 'peers'], 'Peer config');
  const base = dirname(configPath);
  const key = await readTrustedFile(relativeFile(base, config.key), {
    privateKey: true,
  });
  const cert = await readTrustedFile(relativeFile(base, config.cert));
  const identity = certificate(cert);
  let privateKey;
  try {
    privateKey = createPrivateKey(key);
  } catch {
    throw new Error('Invalid unencrypted node private key');
  }
  assert(
    identity.checkPrivateKey(privateKey),
    'Node private key does not match its certificate',
  );
  // Also reject key/certificate combinations that the actual TLS stack cannot use.
  createSecureContext({
    key,
    cert,
    ca: [cert],
    minVersion: 'TLSv1.3',
    maxVersion: 'TLSv1.3',
  });
  assert(
    Array.isArray(config.peers) &&
      config.peers.length > 0 &&
      config.peers.length <= maxPeers,
    `Configure between 1 and ${maxPeers} trusted peers`,
  );
  const listen =
    config.listen === undefined ? undefined : endpoint(config.listen, true);
  const peers = [];
  const seen = new Set([identity.fingerprint256]);
  for (const peer of config.peers) {
    object(peer, ['cert', 'host', 'port'], 'Trusted peer');
    const peerCert = await readTrustedFile(relativeFile(base, peer.cert));
    const parsed = certificate(peerCert);
    assert(
      !seen.has(parsed.fingerprint256),
      'Duplicate or self peer certificate',
    );
    seen.add(parsed.fingerprint256);
    const outbound = Object.hasOwn(peer, 'host') || Object.hasOwn(peer, 'port');
    let connection;
    if (outbound) {
      assert(
        Object.hasOwn(peer, 'host') && Object.hasOwn(peer, 'port'),
        'Outbound peer requires both host and port',
      );
      connection = endpoint({ host: peer.host, port: peer.port }, false);
    } else assert(listen, 'Passive peers require a listen endpoint');
    peers.push({ id: parsed.fingerprint256, cert: peerCert, ...connection });
  }
  return { key, cert, id: identity.fingerprint256, listen, peers };
}
