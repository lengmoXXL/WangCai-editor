const { before, test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { activate } = require('../../main.cjs');
const dataDirectory = require('./data-directory.cjs')('lsp-config');

let LanguageServices, serviceFor, trackModes;
before(async () => {
  // One bundle, so the modes the language lookup reads are the ones the test loads.
  const { outputFiles } = buildSync({ stdin: { resolveDir: __dirname, contents: `
    export * from '../../ui/lsp';
    export { trackModes } from '../../ui/mode';
  ` }, bundle: true, format: 'esm', write: false });
  ({ LanguageServices, serviceFor, trackModes } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`));
});

// The SDK's reporting endpoints: corner cards that also log, and named log files beside the plugin's own.
const reporting = () => {
  const logged = [], notified = [];
  const logger = { info: m => logged.push(m), warn: m => logged.push(m), error: m => logged.push(m) };
  return { logged, notified, log: { ...logger, file: () => logger }, notify: { info: m => notified.push(m), warn: m => notified.push(m), error: m => notified.push(m) } };
};

// A machine whose every path exists and whose every program is on the PATH, recording where each server was started.
const stubConnection = (spawned) => ({
  disconnect() {}, onState(fn) { fn({ status: 'connected' }); return () => {}; },
  fs: { async stat() { return { isDirectory: true }; } },
  subprocess: {
    async exec(_program, args) { return { code: 0, stdout: Buffer.from(`/bin\0/bin/${args.at(-1)}\n`) }; },
    async spawn(_program, _args, options) { spawned.push(options); return { id: String(spawned.length) }; },
    async attach() { return { onData() {}, onExit() { return () => {}; } }; }, async close() {},
  },
});

const mainWith = (config, spawned) => {
  const handlers = new Map();
  const dispose = activate({
    host: { dataDirectory, config },
    ui: { handle(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); } },
    async connect() { return stubConnection(spawned); },
  });
  return { open: handlers.get('lsp-open'), dispose };
};

test('the workspace directory is the root, and the configured settings travel with the session', async () => {
  const spawned = [];
  const { open, dispose } = mainWith({ lsp: { rust: {
    env: { RUSTUP_TOOLCHAIN: 'nightly' },
    initializationOptions: { cargo: { buildScripts: { enable: false } } },
    settings: { checkOnSave: false },
    diagnostics: false,
    timeout: 30000,
  } } }, spawned);
  try {
    const info = await open({ machine: { id: 'local' }, path: '/work/nested/src/main.rs', language: 'rust', workspace: '/work' });
    assert.equal(info.root, '/work');
    assert.deepEqual(info.initializationOptions, { cargo: { buildScripts: { enable: false } } });
    assert.deepEqual(info.settings, { checkOnSave: false });
    assert.equal(info.diagnostics, false);
    assert.equal(info.timeout, 30000);
    assert.deepEqual(spawned, [{ cwd: '/work', env: { PATH: '/bin', RUSTUP_TOOLCHAIN: 'nightly' } }]);
  } finally { await dispose(); }
});

test('a configured root replaces the workspace, and an excluded path starts nothing', async () => {
  const spawned = [];
  const { open, dispose } = mainWith({ lsp: { rust: { root: 'nested', exclude: ['**/toolchain', '/opt/vendor'] } } }, spawned);
  try {
    const machine = { id: 'local' };
    assert.equal((await open({ machine, path: '/work/nested/src/main.rs', language: 'rust', workspace: '/work' })).root, '/work/nested');
    assert.equal(await open({ machine, path: '/work/toolchain/lib/core.rs', language: 'rust', workspace: '/work' }), null);
    assert.equal(await open({ machine, path: '/opt/vendor/x.rs', language: 'rust' }), null);
    assert.deepEqual(spawned.map(options => options.cwd), ['/work/nested']);
  } finally { await dispose(); }
});

test('languages sharing a command get a server each when their settings differ', async () => {
  const spawned = [];
  const { open, dispose } = mainWith({ lsp: {
    c: { command: ['clangd'] }, cpp: { command: ['clangd'], initializationOptions: { fallbackFlags: ['-std=c++17'] } },
  } }, spawned);
  try {
    const machine = { id: 'local' };
    await open({ machine, path: '/project/a.c', language: 'c' });
    await open({ machine, path: '/project/b.cc', language: 'cpp' });
    await open({ machine, path: '/project/c.c', language: 'c' });
    assert.equal(spawned.length, 2);
  } finally { await dispose(); }
});

test('a file on another machine than the workspace gets no workspace root', async () => {
  await trackModes({ ui: { request: async () => ({ c: { names: ['c'] } }), subscribe: () => () => {} } });
  const workspace = { type: 'directory', machine: { id: 'local' }, path: '/work' };
  assert.equal(serviceFor({ type: 'file', machine: { id: 'local' }, path: '/work/main.c' }, workspace).workspace, '/work');
  assert.equal(serviceFor({ type: 'file', machine: { id: 'remote' }, path: '/work/main.c' }, workspace).workspace, undefined);
  assert.equal(serviceFor({ type: 'file', machine: { id: 'local' }, path: '/work/main.c' }).workspace, undefined);
});

test('configured options go out with the handshake and the settings as a configuration change after it', async () => {
  const listeners = new Map(), sent = [];
  const file = { machine: { id: 'local' }, path: '/work/test.c', language: 'c' };
  const info = { session: 'project', generation: 1, root: '/work', server: 'clangd',
    initializationOptions: { fallbackFlags: ['-std=c++17'] }, settings: { clangd: { checkOnSave: false } } };
  const services = new LanguageServices({ ...reporting(), ui: {
    subscribe(name, fn) { listeners.set(name, fn); return () => listeners.delete(name); },
    async request(name, data) {
      if (name === 'lsp-open') return info;
      if (name !== 'lsp-write') return;
      const message = JSON.parse(Buffer.from(data.data, 'base64').toString().split('\r\n\r\n')[1]);
      sent.push(message);
      if (message.method !== 'initialize') return;
      const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { capabilities: {} } });
      queueMicrotask(() => listeners.get('lsp-data')({ ...info, data: Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`).toString('base64') }));
    },
  } }, () => [file]);
  try {
    await services.open(file);
    await new Promise(setImmediate);
    assert.deepEqual(sent.map(message => message.method), ['initialize', 'initialized', 'workspace/didChangeConfiguration']);
    assert.deepEqual(sent[0].params.initializationOptions, info.initializationOptions);
    assert.deepEqual(sent[2].params, { settings: info.settings });
  } finally { services.dispose(); }
});
