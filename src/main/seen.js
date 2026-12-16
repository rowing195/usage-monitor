'use strict';

// Remembers which quota sources have ever produced a real reading on this
// machine. A hint such as "please open Antigravity" is only useful to someone
// who uses Antigravity; to everyone else it is noise that never goes away.
// Having read a source once is the one sign of use that needs no guessing at
// install paths, so a source that has never been read shows nothing at all. The
// exception is a source caught running right now: that is use as well, and its
// hint says why the reading is missing.

const fs = require('fs');
const os = require('os');
const path = require('path');

const SEEN_FILE = path.join(os.homedir(), '.usage-monitor', 'seen-sources.json');

function createSeen(file = SEEN_FILE) {
  let seen = {};
  try {
    seen = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
  } catch { /* first run, or an unreadable file: nothing seen yet */ }

  return {
    has: (source) => seen[source] === true,
    mark(source) {
      if (seen[source] === true) return;
      seen = { ...seen, [source]: true };
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(seen, null, 2) + '\n');
      } catch { /* not worth failing a poll over; it is remembered for this run */ }
    },
  };
}

// Status rows (no percentage and no balance of their own) are hints. A source
// with a real reading is marked as seen; one never seen loses its hints, unless
// they come from a source that is running.
function gateHints(source, metrics, seen) {
  const real = metrics.filter((m) => !m.hint);
  if (real.length) {
    seen.mark(source);
    return metrics;
  }
  return seen.has(source) || metrics.some((m) => m.running) ? metrics : [];
}

module.exports = { createSeen, gateHints, SEEN_FILE };
