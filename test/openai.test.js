'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { APP_SERVER_ARGS, killProcessTree, parseRateLimits, readRateLimits } = require('../src/main/openai');

const primary = { usedPercent: 46, windowDurationMins: 300, resetsAt: 2_000_000_000 };
const secondary = { usedPercent: 7, windowDurationMins: 10080, resetsAt: 2_000_010_000 };

test('multi-bucket view takes precedence without duplicating legacy quota', () => {
  const metrics = parseRateLimits({
    rateLimits: { primary: { ...primary, usedPercent: 99 } },
    rateLimitsByLimitId: {
      codex: { primary, secondary },
      other: { limitName: 'Other', primary: { ...primary, windowDurationMins: 15 }, secondary: null },
    },
  }, 123);
  assert.deepEqual(metrics.map((m) => m.usedPct), [46, 7, 46]);
  assert.deepEqual(metrics.map((m) => m.label), ['OpenAI Codex 5 小時', 'OpenAI Codex 7 天', 'OpenAI Other 15 分鐘']);
  assert.equal(metrics[0].resetsAt, 2_000_000_000_000);
  assert.equal(metrics[0].updatedAt, 123);
  assert.equal(new Set(metrics.map((m) => m.key)).size, 3);
});

test('legacy snapshots work; missing and invalid values never become zero', () => {
  assert.equal(parseRateLimits({ rateLimits: { primary } })[0].usedPct, 46);
  for (const result of [null, {}, { rateLimits: null }, { rateLimitsByLimitId: {} },
    { rateLimits: { primary: { usedPercent: null }, secondary: { usedPercent: '7' } } },
    { rateLimits: { primary: { usedPercent: NaN }, secondary: { usedPercent: Infinity } } }]) {
    assert.deepEqual(parseRateLimits(result), []);
  }
  assert.equal(parseRateLimits({ rateLimits: { primary: { usedPercent: 0 } } })[0].usedPct, 0);
});

function fakeServer(reply) {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.killed = false;
  child.kill = () => { child.killed = true; child.stdout.end(); };
  const requests = [];
  child.stdin.on('data', (chunk) => {
    const request = JSON.parse(String(chunk));
    requests.push(request);
    queueMicrotask(() => reply(request, child));
  });
  const spawned = [];
  return { child, requests, spawned, spawnProcess: (file, args) => { spawned.push({ file, args }); return child; } };
}

test('stdio handshake only reads limits and cleans up the server', async () => {
  const server = fakeServer((request, child) => {
    if (request.method === 'initialize') child.stdout.write('{"id":0,"result":{}}\n');
    if (request.method === 'account/rateLimits/read') {
      child.stdout.write('non-JSON diagnostic\n');
      child.stdout.write('{"method":"account/updated","params":{}}\n');
      child.stdout.write(JSON.stringify({ id: 1, result: { rateLimits: { primary } } }) + '\n');
    }
  });
  const result = await readRateLimits('fake', server);
  assert.equal(result.rateLimits.primary.usedPercent, 46);
  assert.deepEqual(server.requests.map((r) => r.method), ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.equal(server.child.killed, true);
});

test('unauthenticated server rejects instead of supplying an empty quota', async () => {
  const server = fakeServer((request, child) => {
    if (request.id === undefined) return;
    child.stdout.write(JSON.stringify(request.id === 0
      ? { id: 0, result: {} } : { id: 1, error: { message: 'unauthorized' } }) + '\n');
  });
  await assert.rejects(readRateLimits('fake', server), /unavailable/);
  assert.equal(server.child.killed, true);
});

test('timeout and cancellation both terminate the child', async () => {
  const server = fakeServer(() => {});
  await assert.rejects(readRateLimits('fake', { ...server, timeoutMs: 10 }), /timed out/);
  assert.equal(server.child.killed, true);
  const other = fakeServer(() => {});
  const controller = new AbortController();
  const pending = readRateLimits('fake', { ...other, signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, /cancelled/);
  assert.equal(other.child.killed, true);
});

test('app-server starts with plugins off so no marketplace clone is left behind', async () => {
  assert.deepEqual(APP_SERVER_ARGS, ['-c', 'features.plugins=false', 'app-server']);
  const server = fakeServer((request, child) => {
    if (request.method === 'initialize') child.stdout.write('{"id":0,"result":{}}\n');
    if (request.method === 'account/rateLimits/read') {
      child.stdout.write(JSON.stringify({ id: 1, result: { rateLimits: { primary } } }) + '\n');
    }
  });
  await readRateLimits('fake', server);
  assert.deepEqual(server.spawned, [{ file: 'fake', args: APP_SERVER_ARGS }]);
});

test('the process tree is ended before stdin is closed', async () => {
  const order = [];
  const server = fakeServer((request, child) => {
    if (request.method === 'initialize') child.stdout.write('{"id":0,"result":{}}\n');
    if (request.method === 'account/rateLimits/read') {
      child.stdout.write(JSON.stringify({ id: 1, result: { rateLimits: { primary } } }) + '\n');
    }
  });
  server.child.stdin.on('close', () => order.push('stdin closed'));
  await readRateLimits('fake', { ...server, killTree: () => order.push('tree killed') });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['tree killed', 'stdin closed']);
});

test('on Windows the whole tree is ended with taskkill, not just codex.exe', async () => {
  const calls = [];
  const killer = new EventEmitter();
  const child = { pid: 4321, killed: false, kill() { this.killed = true; } };
  const done = killProcessTree(child, { platform: 'win32', spawnProcess: (file, args) => { calls.push([file, args]); return killer; } });
  assert.deepEqual(calls, [['taskkill', ['/PID', '4321', '/T', '/F']]]);
  killer.emit('exit', 0);
  await done;
  assert.equal(child.killed, false);
});

test('a taskkill that cannot start falls back to a plain kill', async () => {
  const killer = new EventEmitter();
  const child = { pid: 4321, killed: false, kill() { this.killed = true; } };
  const done = killProcessTree(child, { platform: 'win32', spawnProcess: () => killer });
  killer.emit('error', new Error('taskkill missing'));
  await done;
  assert.equal(child.killed, true);
});

test('a taskkill that exits non-zero falls back to a plain kill', async () => {
  const killer = new EventEmitter();
  const child = { pid: 4321, killed: false, kill() { this.killed = true; } };
  const done = killProcessTree(child, { platform: 'win32', spawnProcess: () => killer });
  killer.emit('exit', 128);
  await done;
  assert.equal(child.killed, true);
});

test('a taskkill that never finishes falls back to a plain kill after the timeout', async () => {
  const killer = new EventEmitter();
  const child = { pid: 4321, killed: false, kill() { this.killed = true; } };
  await killProcessTree(child, { platform: 'win32', spawnProcess: () => killer, timeoutMs: 20 });
  assert.equal(child.killed, true);
});

test('elsewhere, or without a pid, a plain kill is used', async () => {
  const spawnProcess = () => { throw new Error('should not spawn'); };
  const linux = { pid: 1, killed: false, kill() { this.killed = true; } };
  await killProcessTree(linux, { platform: 'linux', spawnProcess });
  assert.equal(linux.killed, true);
  const noPid = { killed: false, kill() { this.killed = true; } };
  await killProcessTree(noPid, { platform: 'win32', spawnProcess });
  assert.equal(noPid.killed, true);
  await killProcessTree(undefined, { platform: 'win32', spawnProcess });
});

// Codex exits on its own once stdin closes. If stdin closed while taskkill was
// still running, taskkill would find no PID and the git children would stay.
function slowTaskkill(order) {
  let finishKill;
  const killTree = () => {
    order.push('taskkill started');
    return new Promise((resolve) => {
      finishKill = () => { order.push('taskkill finished'); resolve(); };
    });
  };
  return { killTree, finish: () => finishKill() };
}

test('stdin stays open until a slow taskkill has finished', async () => {
  const order = [];
  const slow = slowTaskkill(order);
  const server = fakeServer((request, child) => {
    if (request.method === 'initialize') child.stdout.write('{"id":0,"result":{}}\n');
    if (request.method === 'account/rateLimits/read') {
      child.stdout.write(JSON.stringify({ id: 1, result: { rateLimits: { primary } } }) + '\n');
    }
  });
  server.child.stdin.on('close', () => order.push('stdin closed'));
  let settled = false;
  const read = readRateLimits('fake', { ...server, killTree: slow.killTree }).then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(order, ['taskkill started']);
  assert.equal(server.child.stdin.destroyed, false);
  assert.equal(settled, false);
  slow.finish();
  await read;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['taskkill started', 'taskkill finished', 'stdin closed']);
});

test('cancelling a read (app quit) also waits for taskkill before closing stdin', async () => {
  const order = [];
  const slow = slowTaskkill(order);
  const server = fakeServer(() => {}); // never answers, like a read still in flight
  server.child.stdin.on('close', () => order.push('stdin closed'));
  const controller = new AbortController();
  const read = readRateLimits('fake', { ...server, killTree: slow.killTree, signal: controller.signal });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(server.child.stdin.destroyed, false);
  slow.finish();
  await assert.rejects(read, /cancelled/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['taskkill started', 'taskkill finished', 'stdin closed']);
});

test('missing executable rejects cleanly', async () => {
  await assert.rejects(readRateLimits('C:/nonexistent-usage-monitor/codex.exe'));
});

test('OpenAI participates in ranking and expired readings remain stale, not zero', () => {
  // providers only needs scriptPath; isolate Electron from this Node unit test.
  const resourcesPath = require.resolve('../src/main/resources');
  require.cache[resourcesPath] = { id: resourcesPath, filename: resourcesPath, loaded: true, exports: { scriptPath: (p) => p } };
  const { summarize } = require('../src/main/providers');
  const now = 1_900_000_000_000;
  const metrics = parseRateLimits({ rateLimits: { primary, secondary } }, now);
  assert.equal(summarize(metrics, now).highest.source, 'openai');
  const stale = summarize(metrics, now + 181_000).metrics;
  assert.ok(stale.every((m) => m.stale));
  const expired = summarize(metrics, primary.resetsAt * 1000 + 1).metrics[0];
  assert.equal(expired.stale, true);
  assert.equal(expired.usedPct, 46);
});
