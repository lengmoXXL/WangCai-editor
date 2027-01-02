// Runs the suite in worker slots. A file whose tests would dominate a slot is split into parts, each in its own
// process, while tests within a part share one app through shared-app.cjs.
const { spawn } = require('node:child_process');
const { readFileSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const { cpus } = require('node:os');

const defaults = {
  WANGCAI_TEST_TIMEOUT_SCALE: '0.3',
  WANGCAI_TEST_MIN_TEST_TIMEOUT: '45000',
  WANGCAI_TEST_UNTIL_TIMEOUT: '45000',
  WANGCAI_TEST_ACTION_TIMEOUT: '30000',
  WANGCAI_TEST_MAX_WAIT: '30000',
  WANGCAI_TEST_WORKERS: String(Math.min(8, Math.max(4, cpus().length - 4))),
  WANGCAI_TEST_TESTS_PER_PART: '8',
};
const positive = (value, fallback) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
};
const env = { ...defaults, ...process.env };
const workers = positive(env.WANGCAI_TEST_WORKERS, 8);
const testsPerPart = positive(env.WANGCAI_TEST_TESTS_PER_PART, 8);

const testDir = __dirname;
const unitDir = join(testDir, 'unit');
const uiFiles = readdirSync(testDir).filter((name) => name.endsWith('.test.cjs')).sort();
const unitFiles = readdirSync(unitDir).filter((name) => name.endsWith('.test.cjs')).sort();
// Files that still start testkit directly or need terminal-agent's real node state keep the real workspace provider.
const realWorkspace = new Set([
  'search.test.cjs', 'lsp-death-gate.test.cjs', 'lsp-node-lost.test.cjs',
  'lsp-config.test.cjs', 'lsp-installed-later.test.cjs', 'lsp-shared.test.cjs', 'lsp-tries-spent.test.cjs',
]);

const files = uiFiles.map((name) => {
  const total = (readFileSync(join(testDir, name), 'utf8').match(/^\s*test\s*\(/gm) ?? []).length;
  return { name, total, parts: Math.max(1, Math.ceil(total / testsPerPart)) };
});

const jobs = [];
for (const { name, total, parts } of files) {
  for (let part = 0; part < parts; part++) {
    jobs.push({
      label: parts > 1 ? `${name}#${part + 1}/${parts}` : name,
      args: ['--require', join(testDir, 'timeout.cjs'), '--test', '--test-concurrency=1', join('test', name)],
      env: {
        WANGCAI_TEST_PARTS: String(parts), WANGCAI_TEST_PART: String(part), WANGCAI_TEST_TOTAL: String(total),
        ...(name.startsWith('lsp') ? {} : { WANGCAI_TEST_NO_LSP: '1' }),
        ...(realWorkspace.has(name) ? {} : { WANGCAI_TEST_MOCK_WORKSPACE: '1' }),
      },
    });
  }
}
jobs.push({
  label: 'unit',
  args: ['--require', join(testDir, 'timeout.cjs'), '--test', '--test-concurrency=1', ...unitFiles.map((name) => join('test/unit', name))],
  env: { WANGCAI_TEST_PARTS: '1', WANGCAI_TEST_PART: '0' },
});

let next = 0;
let failed = 0;
const started = Date.now();
const runJob = () => new Promise((resolve) => {
  if (next >= jobs.length) return resolve();
  const job = jobs[next++];
  const at = Date.now();
  const child = spawn(process.execPath, job.args, {
    cwd: join(testDir, '..'),
    env: { ...env, ...job.env },
    stdio: 'inherit',
  });
  let done = false;
  const finish = (failure) => {
    if (done) return;
    done = true;
    if (failure) {
      failed++;
      const seconds = ((Date.now() - at) / 1000).toFixed(1);
      console.error(`job ${job.label}: ${failure} (${seconds}s)`);
    }
    resolve(runJob());
  };
  child.on('error', (error) => finish(error.message));
  child.on('exit', (code, signal) => finish(signal || code !== 0 ? (signal ?? `exit ${code}`) : undefined));
});

Promise.all(Array.from({ length: Math.min(workers, jobs.length) }, () => runJob())).then(() => {
  console.log(`${jobs.length} jobs, ${workers} workers, ${((Date.now() - started) / 1000).toFixed(1)}s`);
  process.exitCode = failed ? 1 : 0;
});
