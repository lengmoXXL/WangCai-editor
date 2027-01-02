// Preload for test runs: scale per-test timeouts and, when a file is split across workers, register only this
// worker's share of the file's tests.
const { basename } = require('node:path');
const nodeTest = require('node:test');

const scale = Number(process.env.WANGCAI_TEST_TIMEOUT_SCALE) || 1;
const floor = Number(process.env.WANGCAI_TEST_MIN_TEST_TIMEOUT) || 0;
const parts = Number(process.env.WANGCAI_TEST_PARTS) || 1;
const part = Number(process.env.WANGCAI_TEST_PART) || 0;
const total = Number(process.env.WANGCAI_TEST_TOTAL) || 0;

const caller = () => {
  const stack = new Error().stack?.split('\n') ?? [];
  for (const line of stack) {
    const match = /\(([^)]+\.test\.cjs):\d+:\d+\)/.exec(line) ?? /at ([^\s]+\.test\.cjs):\d+:\d+/.exec(line);
    if (match) return basename(match[1]);
  }
  return 'unknown';
};

const seen = new Map();
const selected = () => {
  if (parts <= 1) return true;
  const file = caller();
  const position = seen.get(file) ?? 0;
  seen.set(file, position + 1);
  if (position >= total) throw new Error(`${file} declared more than the counted ${total} tests`);
  // Contiguous groups keep the file's own order while each part gets the same number of tests.
  return Math.min(parts - 1, Math.floor(position * parts / total)) === part;
};

const original = nodeTest.test;
nodeTest.test = new Proxy(original, {
  apply(target, thisArg, args) {
    if (!selected()) return undefined;
    const next = [...args];
    const at = typeof next[1] === 'object' && next[1] !== null ? 1 : -1;
    if (at === 1 && typeof next[at].timeout === 'number') {
      next[at] = { ...next[at], timeout: Math.max(floor, Math.round(next[at].timeout * scale)) };
    }
    return Reflect.apply(target, thisArg, next);
  },
});
