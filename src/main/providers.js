'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFile } = require('child_process');
const { scriptPath } = require('./resources');
const { startOpenAI } = require('./openai');
const { createSeen, gateHints } = require('./seen');

// Claude's status line reports used_percentage on a 0-100 scale; Antigravity
// reports remaining as a 0-1 fraction. Everything below this line is 0-100, so
// the orb can rank the two against each other.
const CLAUDE_STATUSLINE_FILE = path.join(os.homedir(), '.usage-monitor', 'claude-statusline.json');

// How long a reading stays trustworthy, per source. Claude only refreshes when a
// new assistant message arrives, so a working session can legitimately go quiet
// for a while; Antigravity is polled on a timer and should never lag far behind.
const STALE_MS = {
  claude: 15 * 60 * 1000,
  antigravity: 3 * 60 * 1000,
  openai: 3 * 60 * 1000,
};

const ANTIGRAVITY_POLL_MS = 60 * 1000;
const DISCOVERY_TIMEOUT_MS = 15 * 1000;
const RPC_TIMEOUT_MS = 5 * 1000;
const RPC_SERVICE = '/exa.language_server_pb.LanguageServerService';
const ANTIGRAVITY_DAEMON_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'daemon');

// `accent` drives the colour a metric is drawn in, independent of severity.
function metric(key, label, source, usedPct, resetsAt, updatedAt, text = null, accent = 'default') {
  return { key, label, source, usedPct, resetsAt, updatedAt, text, accent };
}

/* ---------- Claude ---------- */

function readClaudeFile() {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(CLAUDE_STATUSLINE_FILE, 'utf8'));
  } catch {
    return [];
  }

  const updatedAt = Date.parse(parsed.writtenAt);
  if (!Number.isFinite(updatedAt)) return [];

  return [
    ['claude:5h', 'Claude 5 小時', parsed.rate_limits?.five_hour],
    ['claude:7d', 'Claude 7 天', parsed.rate_limits?.seven_day],
  ]
    .filter(([, , w]) => w && typeof w.used_percentage === 'number')
    .map(([key, label, w]) =>
      metric(key, label, 'claude', w.used_percentage, w.resets_at ? w.resets_at * 1000 : null, updatedAt, null, 'claude')
    );
}

function watchClaude(onChange) {
  const dir = path.dirname(CLAUDE_STATUSLINE_FILE);
  fs.mkdirSync(dir, { recursive: true });

  // Watch the directory, not the file, so the very first write is seen too.
  fs.watch(dir, (_event, filename) => {
    if (filename === path.basename(CLAUDE_STATUSLINE_FILE)) onChange(readClaudeFile());
  });

  onChange(readClaudeFile());
}

/* ---------- Antigravity ---------- */

// Each running language server exposes a Connect RPC endpoint on localhost. Older
// versions carry their CSRF token on the command line; 2.41 no longer does, and
// is then listed with a null `csrf` for addDaemonToken to fill in. `named` says
// the command line identifies the server as Antigravity's, since other editors
// ship a language_server too.
function discoverServers() {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptPath('discover-antigravity.ps1'),
      ],
      { timeout: DISCOVERY_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        // null means discovery itself failed, as opposed to finding nothing.
        if (err) return resolve(null);
        try {
          const servers = JSON.parse(stdout);
          resolve(Array.isArray(servers) ? servers : null);
        } catch {
          resolve(null);
        }
      }
    );
  });
}

// Antigravity 2.x leaves its token in hub_<port>.json instead. This is internal to
// Antigravity and undocumented, so it may move again. The files outlive their
// server and Windows reuses pids, so one counts only if its port is also among
// those the running server listens on.
function readDaemonFiles(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    try {
      return [JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))];
    } catch {
      return [];
    }
  });
}

function addDaemonToken(server, dir) {
  if (server.csrf) return server;
  const own = readDaemonFiles(dir).find((d) => d.pid === server.pid && server.ports.includes(d.httpsPort));
  return own ? { ...server, csrf: own.csrfToken, ports: [own.httpsPort] } : server;
}

function rpc(port, csrf, method) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        hostname: '127.0.0.1',
        port,
        path: `${RPC_SERVICE}/${method}`,
        method: 'POST',
        timeout: RPC_TIMEOUT_MS,
        rejectUnauthorized: false, // The language server uses a self-signed cert.
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': csrf,
        },
      },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          if (res.statusCode !== 200) return resolve({ body: null, code: res.statusCode });
          try {
            resolve({ body: JSON.parse(body), code: res.statusCode });
          } catch {
            resolve({ body: null, code: res.statusCode });
          }
        });
      }
    );

    req.on('error', () => resolve({ body: null, code: null }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ body: null, code: null });
    });
    req.write(JSON.stringify({ metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en' } }));
    req.end();
  });
}

// The Antigravity 2.x app reports its 5-hour and weekly pools through
// RetrieveUserQuotaSummary. The older IDE has no such method (404) and gives
// per-model quota in GetUserStatus instead, which the app no longer fills in.
// Ask for both: the summary wins when it has buckets, and GetUserStatus still
// supplies the credit balances.
async function readServer(port, csrf, call = rpc) {
  const summary = await call(port, csrf, 'RetrieveUserQuotaSummary');
  const user = await call(port, csrf, 'GetUserStatus');
  return {
    summary: summary.body?.response ?? summary.body ?? null,
    status: user.body?.userStatus ?? null,
    code: user.code ?? summary.code,
  };
}

// Without a row of its own, a missing Antigravity reading simply vanished from
// the panel, and nothing said whether the app was closed or the read failed.
function antigravityStatus(text, now = Date.now()) {
  return { ...metric('ag:status', 'Antigravity', 'antigravity', null, null, now, text), hint: true };
}

async function fetchAntigravity({
  discover = discoverServers, query = readServer, daemonDir = ANTIGRAVITY_DAEMON_DIR, now = () => Date.now(),
} = {}) {
  const servers = await discover();
  if (servers === null) return { metrics: [antigravityStatus('偵測 Antigravity 失敗', now())], ok: false };
  if (servers.length === 0) return { metrics: [antigravityStatus('請開啟 Antigravity', now())], ok: false };

  const running = servers.some((s) => s.named);
  const unreadable = (why) => ({
    metrics: [{ ...antigravityStatus(`讀不到額度（${why}）`, now()), running }], ok: false,
  });
  const readable = servers.map((s) => addDaemonToken(s, daemonDir)).filter((s) => s.csrf);
  if (readable.length === 0) return unreadable('找不到 token');

  let lastCode = null;
  let answered = false;
  for (const server of readable) {
    for (const port of server.ports ?? []) {
      const { status, summary, code } = await query(port, server.csrf);
      if (code !== null && code !== undefined) lastCode = code;
      if (!status && !summary) continue;
      answered = true;
      const pools = summary ? parseQuotaSummary(summary, now()) : [];
      const metrics = pools.length
        ? [...pools, ...(status ? parseCredits(status, now()) : [])]
        : status ? parseUserStatus(status, now()) : [];
      if (metrics.length) return { metrics, ok: true };
    }
  }

  return unreadable(answered ? '沒有額度資料' : lastCode ? `HTTP ${lastCode}` : '連不上');
}

function isClaudeModel(label) {
  return /claude/i.test(label ?? '');
}

function parseUserStatus(status, now = Date.now()) {
  const out = [];

  // Most models draw on a shared pool, so the raw list repeats the same figure
  // many times over. Collapse identical quotas into the buckets they actually are.
  const buckets = new Map();
  for (const model of status.cascadeModelConfigData?.clientModelConfigs ?? []) {
    const quota = model.quotaInfo;
    if (typeof quota?.remainingFraction !== 'number') continue;
    const key = `${quota.remainingFraction}|${quota.resetTime ?? ''}`;
    if (!buckets.has(key)) buckets.set(key, { quota, labels: [] });
    buckets.get(key).labels.push(model.label);
  }

  for (const { quota, labels } of buckets.values()) {
    const resetsAt = quota.resetTime ? Date.parse(quota.resetTime) : null;

    // Antigravity's Claude models share their pool with other vendors', so the
    // bucket cannot be split without inventing separate quotas. Name it after a
    // Claude model when one is in there, and colour the whole pool accordingly.
    const named = [...labels].sort((a, b) => isClaudeModel(b) - isClaudeModel(a));
    const label = named.length > 1 ? `${named[0]} 等 ${named.length} 個模型` : named[0];
    const accent = labels.some(isClaudeModel) ? 'antigravity-claude' : 'default';

    // The key identifies the pool, so it has to be the one thing about the pool
    // that does not move: which models draw on it. Keying by the reading instead
    // would hand every poll a key it had never seen on precisely the poll where
    // the figure rose, and consumption is only ever visible as a rise.
    const poolKey = [...labels].sort().join(',');

    out.push(
      metric(
        `ag:${poolKey}`,
        label,
        'antigravity',
        (1 - quota.remainingFraction) * 100,
        Number.isFinite(resetsAt) ? resetsAt : null,
        now,
        null,
        accent
      )
    );
  }

  out.push(...parseCredits(status, now));
  return out;
}

function parseCredits(status, now = Date.now()) {
  const out = [];
  // planInfo.monthly*Credits are the plan's nominal ceilings, not this account's
  // actual allowance — on a Google AI Pro tier they disagree with the available
  // balance by two orders of magnitude. Report the balance as a plain number and
  // keep it out of the ranking rather than publish a percentage we cannot stand behind.
  const plan = status.planStatus;
  if (typeof plan?.availablePromptCredits === 'number') {
    out.push(metric('ag:prompt-credits', 'Prompt Credits', 'antigravity', null, null, now, `剩 ${plan.availablePromptCredits}`));
  }
  if (typeof plan?.availableFlowCredits === 'number') {
    out.push(metric('ag:flow-credits', 'Flow Credits', 'antigravity', null, null, now, `剩 ${plan.availableFlowCredits}`));
  }

  return out;
}

// RetrieveUserQuotaSummary: response.groups[].buckets[], each bucket one
// rolling window of one pool (bucketId such as gemini-5h or 3p-weekly).
// remainingFraction has been seen both bare and wrapped as a protobuf oneof.
function fractionOf(bucket) {
  const raw = bucket.remaining?.remainingFraction ?? bucket.remainingFraction;
  const value = typeof raw === 'object' && raw !== null ? raw.value : raw;
  return typeof value === 'number' ? value : null;
}

function windowLabel(bucket) {
  const id = `${bucket.bucketId ?? ''} ${bucket.window ?? ''}`.toLowerCase();
  if (/5h|5_hour|five/.test(id)) return '5 小時';
  if (/week|7d/.test(id)) return '7 天';
  return bucket.displayName ?? bucket.window ?? bucket.bucketId ?? '';
}

function parseQuotaSummary(summary, now = Date.now()) {
  const out = [];
  for (const group of summary.groups ?? []) {
    const name = group.displayName ?? 'Antigravity';
    const claude = isClaudeModel(name) || (group.buckets ?? []).some((b) => /^3p/i.test(b.bucketId ?? ''));
    for (const bucket of group.buckets ?? []) {
      const remaining = fractionOf(bucket);
      if (remaining === null) continue;
      const resetsAt = bucket.resetTime ? Date.parse(bucket.resetTime) : null;
      const id = bucket.bucketId ?? `${name}:${windowLabel(bucket)}`;
      out.push(
        metric(
          `ag:${id}`,
          `${name} ${windowLabel(bucket)}`.trim(),
          'antigravity',
          (1 - remaining) * 100,
          Number.isFinite(resetsAt) ? resetsAt : null,
          now,
          null,
          claude ? 'antigravity-claude' : 'default'
        )
      );
    }
  }
  return out;
}

/* ---------- Staleness and ranking ---------- */

// "Last used" cannot be read from updatedAt: Antigravity is polled on a timer,
// so its reading is always the freshest even when nothing was consumed. Actual
// use is visible only as a rise in the figure, so that is what gets timestamped.
const consumption = new Map();

function trackConsumption(metrics, now) {
  for (const m of metrics) {
    if (typeof m.usedPct !== 'number') continue;
    const prev = consumption.get(m.key);
    if (!prev) {
      consumption.set(m.key, { value: m.usedPct, at: null });
      continue;
    }
    if (m.usedPct > prev.value + 0.01) prev.at = now;
    prev.value = m.usedPct;
  }
}

function lastUsedAt(key) {
  return consumption.get(key)?.at ?? null;
}

// An elapsed reset is not evidence of zero usage: the quota may have been spent
// again where this app cannot see it, such as Claude's desktop app. The reading
// is stale until a new one arrives.
function isStale(m, now) {
  return now - m.updatedAt > STALE_MS[m.source] || Boolean(m.resetsAt && now >= m.resetsAt);
}

function summarize(metrics, now = Date.now()) {
  trackConsumption(metrics, now);
  const decorated = metrics.map((m) => ({ ...m, stale: isStale(m, now), lastUsedAt: lastUsedAt(m.key) }));

  // Only metrics with a percentage we trust can claim to be "the most dangerous".
  const rankable = decorated.filter((m) => typeof m.usedPct === 'number');
  const fresh = rankable.filter((m) => !m.stale);
  const pool = fresh.length ? fresh : rankable;
  const highest = pool.length ? pool.reduce((a, b) => (b.usedPct > a.usedPct ? b : a)) : null;

  // Determine the most recently consumed metric
  const used = pool.filter((m) => m.lastUsedAt);
  let recent = used.length ? used.reduce((a, b) => (b.lastUsedAt > a.lastUsedAt ? b : a)) : highest;

  // Special rule: When Claude is the active tool in use, if Claude 7-day quota >= 90%,
  // force the display to Claude 7-day (weekly danger override).
  // If Antigravity is being used, keep displaying Antigravity.
  const claude7d = pool.find((m) => m.key === 'claude:7d');
  if (recent?.source === 'claude' && claude7d && typeof claude7d.usedPct === 'number' && claude7d.usedPct >= 90) {
    recent = claude7d;
  }

  // Synchronize orb and nub to display the same active target
  const target = recent ?? highest;

  return { metrics: decorated, highest: target, recent: target };
}

function start(onUpdate, seen = createSeen()) {
  let claude = [];
  let antigravity = [];
  let openai = [];

  const emit = () => onUpdate(summarize([...claude, ...antigravity, ...openai]));

  const stopOpenAI = startOpenAI((next) => {
    openai = gateHints('openai', next, seen);
    emit();
  });

  watchClaude((next) => {
    claude = next;
    emit();
  });

  let antigravityOk = false;
  const poll = async () => {
    const result = await fetchAntigravity();
    // Like Codex, a failed poll keeps the last real reading, which turns stale
    // on its own, instead of wiping it; the status row shows only when there is
    // nothing real to keep.
    if (result.ok || !antigravityOk) antigravity = gateHints('antigravity', result.metrics, seen);
    antigravityOk = result.ok || antigravityOk;
    emit();
  };
  poll();
  setInterval(poll, ANTIGRAVITY_POLL_MS);
  return stopOpenAI;
}

module.exports = {
  start, summarize, parseUserStatus, parseQuotaSummary, fetchAntigravity, readServer, CLAUDE_STATUSLINE_FILE,
};
