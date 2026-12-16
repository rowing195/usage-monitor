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
const { fetchAntigravity } = require('../src/main/providers');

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
