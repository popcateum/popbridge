import { log, error as logError } from 'node:console';
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createIdentity, loadIdentity } from '../lib/peer-identity.mjs';
import { loadConfig, plans, preflight } from './config.mjs';
import { startPeers } from './checkpoints.mjs';

const usage = `PopBridge • Hyperlane Rust agents
  ./popbridge build [--release]
  ./popbridge peer-init --dir <new-directory>
  ./popbridge check --config <node.json>
  ./popbridge validator --config <node.json> [--chain <origin>]
  ./popbridge relayer --config <node.json>
  ./popbridge node --config <node.json>
  ./popbridge proof --config <node.json> --chain <origin> --tx <hash> [--id <messageId>]
  ./popbridge demo
Use --release to run release binaries. See popcateum/hyperlane/README.md.`;

async function lock(config, agents) {
  const { state, networkId } = config;
  await mkdir(state, { recursive: true, mode: 0o700 });
  const stat = await lstat(state);
  assert(
    stat.isDirectory() && !(stat.mode & 0o077) && stat.uid === process.getuid(),
    'Use a private, owner-only state directory',
  );
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(state, 'node.sqlite'));
  try {
    db.exec(
      'PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS binding (id INTEGER PRIMARY KEY, data TEXT);',
    );
    const binding = JSON.stringify([
      networkId,
      agents.map((a) => a.label).sort(),
    ]);
    db.prepare('INSERT OR IGNORE INTO binding VALUES (1,?)').run(binding);
    assert.equal(
      db.prepare('SELECT data FROM binding WHERE id=1').get().data,
      binding,
      'Use a separate state directory for this deployment or role',
    );
    db.exec('COMMIT');
    await mkdir(join(state, 'config'), { recursive: true });
    assert(
      (await readdir(join(state, 'config'))).length === 0,
      'Agent default config directory must be empty',
    );
    await mkdir(join(state, 'db'), { recursive: true });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function launch(agent, state, bin) {
  const child = spawn(join(bin, agent.kind), [], {
    cwd: state,
    stdio: ['ignore', 'inherit', 'inherit'],
    env: {
      PATH: process.env.PATH,
      POPBRIDGE_NODE: '1',
      CONFIG_FILES: `${agent.label}.json`,
      ...agent.secrets,
    },
  });
  const exit = new Promise((resolve) => {
    child.once('error', (err) =>
      resolve(`${agent.label} spawn error: ${err.code}`),
    );
    child.once('exit', (code, signal) =>
      resolve(`${agent.label} exited: ${signal ?? code}`),
    );
  });
  log(
    `PopBridge ${agent.label} pid=${child.pid} http://127.0.0.1:${agent.settings.metricsPort}/metrics`,
  );
  return { child, exit };
}

async function supervise(config, agents, bin, identity) {
  for (const agent of agents)
    await access(join(bin, agent.kind), constants.X_OK);
  const db = await lock(config, agents);
  const children = [];
  let stopPeers;
  const shutdown = Promise.withResolvers();
  const stop = () => shutdown.resolve();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    for (const agent of agents) {
      const path = join(config.state, agent.label + '.json');
      await writeFile(path, JSON.stringify(agent.settings, null, 2) + '\n', {
        mode: 0o600,
      });
    }
    if (identity) stopPeers = await startPeers(identity, config, agents);
    for (const agent of agents) children.push(launch(agent, config.state, bin));
    const failure = await Promise.race([
      shutdown.promise,
      ...children.map((c) => c.exit),
    ]);
    if (failure) throw new Error(failure);
  } finally {
    const terminate = (signal) => {
      for (const { child } of children)
        if (child.exitCode === null && child.signalCode === null)
          child.kill(signal);
    };
    terminate('SIGTERM');
    const timeout = setTimeout(() => terminate('SIGKILL'), 8000);
    try {
      await Promise.all([stopPeers?.(), ...children.map((c) => c.exit)]);
    } finally {
      clearTimeout(timeout);
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      db.close();
    }
  }
}

async function main() {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || command === 'help') return log(usage);
  const allowed = {
    'peer-init': ['dir'],
    check: ['config'],
    node: ['config', 'release'],
    demo: ['release'],
    validator: ['config', 'chain', 'release'],
    relayer: ['config', 'release'],
    proof: ['config', 'chain', 'tx', 'id'],
  };
  assert(Object.hasOwn(allowed, command), usage);
  const { values: options } = parseArgs({
    args,
    options: Object.fromEntries(
      allowed[command].map((k) => [
        k,
        { type: k === 'release' ? 'boolean' : 'string' },
      ]),
    ),
  });
  if (command === 'peer-init') {
    assert(options.dir, usage);
    const identity = await createIdentity(options.dir);
    log(identity.configPath, identity.id);
    return;
  }
  const bin = resolve(
    fileURLToPath(new URL('../../rust/main/target/', import.meta.url)),
    options.release ? 'release' : 'debug',
  );
  if (command === 'demo') {
    const { demo } = await import('./test/demo.mjs');
    return demo(options.release);
  }
  assert(options.config, usage);
  const config = await loadConfig(options.config);
  if (command === 'proof') {
    const { claim } = await import('./proof.mjs');
    assert(config.chains.has(options.chain) && options.tx, usage);
    log(
      JSON.stringify(
        await claim(config, options.chain, options.tx, options.id),
        null,
        2,
      ),
    );
    return;
  }
  const agents = plans(
    config,
    command === 'check' ? 'node' : command,
    options.chain,
  );
  const identity = config.peers ? await loadIdentity(config.peers) : undefined;
  const names = new Set(agents.flatMap((a) => Object.keys(a.settings.chains)));
  await preflight(config, names);
  log(
    'PopBridge verified',
    config.networkId,
    agents.map((a) => a.label).join(', '),
  );
  if (command === 'check') return;
  await supervise(config, agents, bin, identity);
}

main().catch((error) => {
  logError('PopBridge:', error.message);
  process.exitCode = 1;
});
