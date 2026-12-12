import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

/** Starts only explicit local test processes; environment variables are never logged. */
export function processHarness() {
  const children = new Set();
  const logs = () =>
    Array.from(children, (node) => `${node.name}: ${node.log}`).join('\n');

  async function until(check, label, timeout = 35000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      for (const node of children) {
        assert(
          node.child.exitCode === null && node.child.signalCode === null,
          `${node.name} exited unexpectedly: ${node.log}`,
        );
      }
      const result = await check();
      if (result) return result;
      await delay(100);
    }
    assert.fail(`Timed out: ${label}\n${logs()}`);
  }

  function spawnNode(name, script, args, options) {
    const child = spawn(process.execPath, [script, ...args], {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const node = {
      name,
      child,
      log: '',
      exit: new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      }),
    };
    children.add(node);
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        node.log += chunk;
      });
    return node;
  }

  async function stop(node) {
    children.delete(node);
    const running =
      node.child.exitCode === null && node.child.signalCode === null;
    if (running) node.child.kill('SIGTERM');
    const timer = setTimeout(() => node.child.kill('SIGKILL'), 10000);
    try {
      const { code, signal } = await node.exit;
      assert.equal(
        signal,
        null,
        `${node.name} required forced shutdown: ${node.log}`,
      );
      assert.equal(code, 0, `${node.name} failed: ${node.log}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function close() {
    const outcomes = await Promise.allSettled(Array.from(children, stop));
    const errors = outcomes
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length)
      throw new AggregateError(errors, 'Local process cleanup failed');
  }
  return { until, spawnNode, stop, close };
}
