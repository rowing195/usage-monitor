'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// providers.js reaches Electron through resources.js; stub that out so the
// Antigravity logic can be tested under plain Node.
const resourcesPath = require.resolve(path.join(__dirname, '..', 'src', 'main', 'resources.js'));
require.cache[resourcesPath] = {
  id: resourcesPath, filename: resourcesPath, loaded: true,
  exports: { scriptPath: (name) => name },
};
const { fetchAntigravity, parseQuotaSummary, readServer, summarize } = require('../src/main/providers');

const now = () => 1_000;
const userStatus = {
  cascadeModelConfigData: {
    clientModelConfigs: [
      { label: 'Gemini 3 Pro', quotaInfo: { remainingFraction: 0.75, resetTime: '2026-12-16T05:00:00Z' } },
    ],
  },
};

test('reports a closed Antigravity instead of dropping it', async () => {
  const result = await fetchAntigravity({ discover: async () => [], now });
  assert.equal(result.ok, false);
  assert.equal(result.metrics.length, 1);
  assert.equal(result.metrics[0].key, 'ag:status');
  assert.equal(result.metrics[0].text, '請開啟 Antigravity');
});

test('says when discovery itself failed', async () => {
  const result = await fetchAntigravity({ discover: async () => null, now });
  assert.equal(result.metrics[0].text, '偵測 Antigravity 失敗');
});

test('names the HTTP status when every port refuses', async () => {
  const result = await fetchAntigravity({
    discover: async () => [{ csrf: 't', ports: [1, 2] }],
    query: async () => ({ status: null, code: 404 }),
    now,
  });
  assert.equal(result.ok, false);
  assert.equal(result.metrics[0].text, '讀不到額度（HTTP 404）');
});

test('says the server answered without quota data', async () => {
  const result = await fetchAntigravity({
    discover: async () => [{ csrf: 't', ports: [1] }],
    query: async () => ({ status: { cascadeModelConfigData: { clientModelConfigs: [] } }, code: 200 }),
    now,
  });
  assert.equal(result.metrics[0].text, '讀不到額度（沒有額度資料）');
});

test('returns quota from the first port that answers', async () => {
  const tried = [];
  const result = await fetchAntigravity({
    discover: async () => [{ csrf: 't', ports: [1, 2] }],
    query: async (port) => {
      tried.push(port);
      return port === 2 ? { status: userStatus, code: 200 } : { status: null, code: null };
    },
    now,
  });
  assert.deepEqual(tried, [1, 2]);
  assert.equal(result.ok, true);
  assert.equal(result.metrics[0].source, 'antigravity');
  assert.equal(result.metrics[0].usedPct, 25);
});

// Shaped after the RetrieveUserQuotaSummary payload other monitors document for
// the Antigravity 2.x app. liveSummary below is a live capture.
const summary = {
  groups: [
    {
      displayName: 'Gemini Models',
      buckets: [
        { bucketId: 'gemini-5h', remaining: { remainingFraction: 0.9 }, resetTime: '2026-12-16T10:00:00Z' },
        { bucketId: 'gemini-weekly', remaining: { remainingFraction: { case: 'remainingFraction', value: 0.6 } } },
      ],
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [{ bucketId: '3p-5h', remainingFraction: 0.5, resetTime: '2026-12-16T09:00:00Z' }],
    },
  ],
};

test('reads the 2.x quota summary, bare and oneof fractions alike', () => {
  const metrics = parseQuotaSummary(summary, 1_000);
  assert.deepEqual(metrics.map((m) => m.key), ['ag:gemini-5h', 'ag:gemini-weekly', 'ag:3p-5h']);
  assert.deepEqual(metrics.map((m) => Math.round(m.usedPct)), [10, 40, 50]);
  assert.deepEqual(metrics.map((m) => m.label), ['Gemini Models 5 小時', 'Gemini Models 7 天', 'Claude and GPT models 5 小時']);
  assert.equal(metrics[1].resetsAt, null);
  assert.equal(metrics[2].accent, 'antigravity-claude');
  assert.equal(metrics[0].accent, 'default');
});

test('prefers the summary and keeps the credit balance from GetUserStatus', async () => {
  const result = await fetchAntigravity({
    discover: async () => [{ csrf: 't', ports: [1] }],
    query: async () => ({
      summary,
      status: { planStatus: { availablePromptCredits: 500 } },
      code: 200,
    }),
    now,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.metrics.map((m) => m.key), ['ag:gemini-5h', 'ag:gemini-weekly', 'ag:3p-5h', 'ag:prompt-credits']);
});

test('falls back to per-model quota when the summary is missing (older IDE)', async () => {
  const calls = [];
  const call = async (_port, _csrf, method) => {
    calls.push(method);
    return method === 'GetUserStatus' ? { body: { userStatus }, code: 200 } : { body: null, code: 404 };
  };
  const read = await readServer(1, 't', call);
  assert.deepEqual(calls, ['RetrieveUserQuotaSummary', 'GetUserStatus']);
  assert.equal(read.summary, null);
  const result = await fetchAntigravity({
    discover: async () => [{ csrf: 't', ports: [1] }],
    query: async () => read,
    now,
  });
  assert.equal(result.metrics[0].usedPct, 25);
});

test('unwraps the summary from its response envelope', async () => {
  const read = await readServer(1, 't', async (_p, _c, method) => (
    method === 'RetrieveUserQuotaSummary' ? { body: { response: summary }, code: 200 } : { body: null, code: 200 }
  ));
  assert.equal(read.summary, summary);
});

const { gateHints } = require('../src/main/seen');

function memorySeen(initial = {}) {
  const seen = { ...initial };
  return { has: (s) => seen[s] === true, mark: (s) => { seen[s] = true; }, seen };
}

test('a source never read shows no hint at all', () => {
  const store = memorySeen();
  const hint = [{ key: 'ag:status', hint: true, text: '請開啟 Antigravity' }];
  assert.deepEqual(gateHints('antigravity', hint, store), []);
  assert.equal(store.has('antigravity'), false);
});

test('a real reading marks the source, and later hints show', () => {
  const store = memorySeen();
  gateHints('openai', [{ key: 'openai:5h', usedPct: 10 }], store);
  assert.equal(store.has('openai'), true);
  const hint = [{ key: 'openai:status', hint: true, text: '找不到 Codex' }];
  assert.deepEqual(gateHints('openai', hint, store), hint);
});

test('remembers seen sources across restarts', () => {
  const fs = require('fs');
  const os = require('os');
  const { createSeen } = require('../src/main/seen');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'seen-')), 'seen.json');
  createSeen(file).mark('antigravity');
  assert.equal(createSeen(file).has('antigravity'), true);
  assert.equal(createSeen(file).has('openai'), false);
});

test('an open Antigravity without a token is reported as unreadable, not as closed', async () => {
  const result = await fetchAntigravity({
    discover: async () => [{ pid: 16560, csrf: null, named: true, ports: [1] }],
    query: async () => assert.fail('must not call the server without a token'),
    daemonDir: daemonDirWith({}),
    now,
  });
  assert.equal(result.ok, false);
  assert.equal(result.metrics[0].text, '讀不到額度（找不到 token）');
  assert.deepEqual(gateHints('antigravity', result.metrics, memorySeen()), result.metrics);
});

test('a failed read shows its reason only when the server is known to be Antigravity', async () => {
  const read = (named) => fetchAntigravity({
    discover: async () => [{ csrf: 't', named, ports: [1] }],
    query: async () => ({ status: null, summary: null, code: 401 }),
    now,
  });
  const known = (await read(true)).metrics;
  assert.deepEqual(gateHints('antigravity', known, memorySeen()), known);
  assert.deepEqual(gateHints('antigravity', (await read(false)).metrics, memorySeen()), []);
});

test('a reading past its reset keeps its figure and turns stale, whatever the source', () => {
  for (const source of ['claude', 'antigravity', 'openai']) {
    const reading = { key: `${source}:past-reset`, source, usedPct: 70, resetsAt: 2_000, updatedAt: 1_000 };
    const [m] = summarize([reading], 3_000).metrics;
    assert.equal(m.usedPct, 70, source);
    assert.equal(m.stale, true, source);
  }
});

test('a fresh reading outranks a higher one that is past its reset', () => {
  const { highest } = summarize([
    { key: 'claude:old', source: 'claude', usedPct: 70, resetsAt: 2_000, updatedAt: 1_000 },
    { key: 'openai:new', source: 'openai', usedPct: 0, resetsAt: 9_000, updatedAt: 3_000 },
  ], 3_000);
  assert.equal(highest.key, 'openai:new');
});

// Recorded from Antigravity 2.41.1 on Windows: the server listens on three ports,
// and its hub file sits among files left behind by earlier runs. Token replaced.
const liveServer = { pid: 16560, csrf: null, named: true, ports: [59559, 56747, 56746] };
const liveHub = { pid: 16560, httpsPort: 56746, httpPort: 56747, lsVersion: '2.41.1', csrfToken: 'live-token' };
const oldHub = { pid: 1716, httpsPort: 63354, httpPort: 63355, lsVersion: '2.39.0', csrfToken: 'old-token' };
// A pool that has not been touched comes without a resetTime.
const liveSummary = {
  groups: [
    {
      displayName: 'Gemini Models',
      buckets: [{ bucketId: 'gemini-5h', displayName: 'Five Hour Limit Remaining', window: '5h', remainingFraction: 0.9899333, resetTime: '2026-12-16T19:56:28Z' }],
    },
    {
      displayName: 'Claude and GPT models',
      buckets: [{ bucketId: '3p-weekly', displayName: 'Weekly Limit Remaining', window: 'weekly', remainingFraction: 1 }],
    },
  ],
};

function daemonDirWith(files) {
  const fs = require('fs');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'daemon-'));
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof content === 'string' ? content : JSON.stringify(content));
  }
  return dir;
}

async function readLive(files, server = liveServer) {
  const calls = [];
  const result = await fetchAntigravity({
    discover: async () => [server],
    query: async (port, csrf) => {
      calls.push([port, csrf]);
      return { summary: liveSummary, status: null, code: 200 };
    },
    daemonDir: daemonDirWith(files),
    now,
  });
  return { calls, result };
}

test('takes the token a 2.41 server left in its own hub file', async () => {
  const { calls, result } = await readLive({ 'hub_63355.json': oldHub, 'hub_56747.json': liveHub });
  assert.deepEqual(calls, [[56746, 'live-token']]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.metrics.map((m) => [m.label, Math.round(m.usedPct)]), [
    ['Gemini Models 5 小時', 1], ['Claude and GPT models 7 天', 0],
  ]);
});

test('ignores a leftover hub file whose pid was reused by the running server', async () => {
  const { calls, result } = await readLive({ 'hub_63355.json': { ...oldHub, pid: liveServer.pid } });
  assert.deepEqual(calls, []);
  assert.equal(result.metrics[0].text, '讀不到額度（找不到 token）');
});

test('a hub file that cannot be parsed does not hide the right one', async () => {
  const { calls } = await readLive({ 'hub_1.json': '{"pid":', 'hub_56747.json': liveHub });
  assert.deepEqual(calls, [[56746, 'live-token']]);
});

test('a missing hub folder is the same as having no token', async () => {
  const result = await fetchAntigravity({
    discover: async () => [liveServer],
    query: async () => assert.fail('must not call the server without a token'),
    daemonDir: path.join(daemonDirWith({}), 'missing'),
    now,
  });
  assert.equal(result.metrics[0].text, '讀不到額度（找不到 token）');
});

test('a token on the command line is used as before, without the hub files', async () => {
  const { calls } = await readLive({ 'hub_56747.json': liveHub }, { ...liveServer, csrf: 'cli-token', ports: [56746] });
  assert.deepEqual(calls, [[56746, 'cli-token']]);
});
