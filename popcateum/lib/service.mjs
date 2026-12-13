import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { engine } from './engine.mjs';
import { loadIdentity } from './peer-identity.mjs';
import { startSync } from './peer-sync.mjs';
import { publicConfig } from './networks.mjs';

export function endpoint(app, networks) {
  const config = publicConfig(networks);
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; connect-src 'self' " +
        config.networks.map((n) => new URL(n.rpcUrl).origin).join(' ') +
        "; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    );
    function json(status, value) {
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(JSON.stringify(value));
    }
    if (req.method !== 'GET') return json(405, { error: 'GET only' });
    const path = req.url.split('?')[0];
    if (path === '/api/config') return json(200, config);
    const transfer =
      /^\/api\/transfers\/(pop|eth)\/(0x[0-9a-fA-F]{64})(?:\/(0x[0-9a-fA-F]{64}))?$/.exec(
        path,
      );
    if (transfer)
      return json(
        200,
        app.lookup(
          transfer[1],
          transfer[2].toLowerCase(),
          transfer[3]?.toLowerCase(),
        ),
      );
    if (path.startsWith('/api/'))
      return json(400, { error: 'Invalid request' });
    const file = path === '/' ? '/index.html' : path;
    if (
      !/^\/(index\.html|[A-Za-z0-9_-]+\.svg|assets\/[A-Za-z0-9_.-]+\.(js|css|svg|woff2))$/.test(
        file,
      )
    )
      return json(404, { error: 'Not found' });
    try {
      const content = await readFile(
        new URL('../web/dist' + file, import.meta.url),
      );
      const mime = {
        html: 'text/html; charset=utf-8',
        css: 'text/css',
        js: 'text/javascript',
        svg: 'image/svg+xml',
        woff2: 'font/woff2',
      };
      res.writeHead(200, { 'Content-Type': mime[file.split('.').at(-1)] });
      res.end(content);
    } catch (error) {
      if (error.code !== 'ENOENT')
        console.error('Static file error', error.code);
      json(404, { error: 'Missing web build' });
    }
  });
}

export function checkpointOptions(env = process.env) {
  const peerConfig = env.POPBRIDGE_P2P;
  if (peerConfig === undefined)
    return {
      signatures: env.POPBRIDGE_SIGNATURES ?? '.local/signatures',
    };
  if (!peerConfig.trim() || env.POPBRIDGE_SIGNATURES !== undefined)
    throw new Error(
      'Set POPBRIDGE_P2P to the peer config path and unset POPBRIDGE_SIGNATURES',
    );
  return { peerConfig };
}

export async function run(options) {
  const { networks, validatorOnly, signal } = options;
  const identity = options.peerConfig
    ? await loadIdentity(options.peerConfig)
    : null;
  const app = engine({ ...options, p2p: Boolean(identity) });
  let stopSync;
  const server = validatorOnly ? null : endpoint(app, networks);
  try {
    if (identity) stopSync = await startSync(identity, app.archive);
    await app.tick();
    if (server) {
      const index = process.argv.indexOf('--port');
      const port = index >= 0 ? Number(process.argv[index + 1]) : 4180;
      server.listen(port, '127.0.0.1');
      await once(server, 'listening');
      console.log('PopBridge ready http://127.0.0.1:' + server.address().port);
    } else console.log('Checkpoint validator running');
    const interval = networks.every((n) => n.local) ? 600 : 6000;
    while (!signal.aborted) {
      await delay(interval, undefined, { signal }).catch((error) => {
        if (error.name !== 'AbortError') throw error;
      });
      if (signal.aborted) break;
      try {
        await app.tick();
      } catch (error) {
        console.error('Indexing paused, retrying', error.code ?? error.name);
      }
    }
  } finally {
    if (stopSync) await stopSync();
    if (server?.listening)
      await new Promise((resolve) => server.close(resolve));
    app.close();
  }
}

export function shutdown() {
  const controller = new AbortController();
  for (const name of ['SIGINT', 'SIGTERM'])
    process.on(name, () => controller.abort());
  return controller.signal;
}
