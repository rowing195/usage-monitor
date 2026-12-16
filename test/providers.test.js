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
const { fetchAntigravity, parseQuotaSummary, readServer } = require('../src/main/providers');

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
// the Antigravity 2.x app; no live capture yet.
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
