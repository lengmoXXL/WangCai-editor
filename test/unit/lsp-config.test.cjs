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

const mainWith = (config, machine) => {
  const handlers = new Map();
  const dispose = activate({
    host: { dataDirectory, config },
    ui: { handle(name, fn) { handlers.set(name, fn); return () => handlers.delete(name); } },
    async connect() { return machine(); },
  });
  return { open: (options) => handlers.get('lsp-open')({ ...options, owner: 'test-window' }), dispose };
};

test('the workspace directory is the root, and the configured settings travel with the session', async () => {
  const spawned = [];
  const { open, dispose } = mainWith({ lsp: { rust: {
    env: { RUSTUP_TOOLCHAIN: 'nightly' },
    initializationOptions: { cargo: { buildScripts: { enable: false } } },
    settings: { checkOnSave: false },
    diagnostics: false,
    timeout: 30000,
  } } }, () => stubConnection(spawned));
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
  const { open, dispose } = mainWith({ lsp: { rust: { root: 'nested', exclude: ['**/toolchain', '/opt/vendor'] } } }, () => stubConnection(spawned));
  try {
    const machine = { id: 'local' };
    assert.equal((await open({ machine, path: '/work/nested/src/main.rs', language: 'rust', workspace: '/work' })).root, '/work/nested');
    assert.equal(await open({ machine, path: '/work/toolchain/lib/core.rs', language: 'rust', workspace: '/work' }), null);
    assert.equal(await open({ machine, path: '/opt/vendor/x.rs', language: 'rust', workspace: '/work' }), null);
    assert.deepEqual(spawned.map(options => options.cwd), ['/work/nested']);
  } finally { await dispose(); }
});

test('languages sharing a command get a server each when their settings differ', async () => {
  const spawned = [];
  const { open, dispose } = mainWith({ lsp: {
    c: { command: ['clangd'] }, cpp: { command: ['clangd'], initializationOptions: { fallbackFlags: ['-std=c++17'] } },
  } }, () => stubConnection(spawned));
  try {
    const machine = { id: 'local' };
    await open({ machine, path: '/project/a.c', language: 'c', workspace: '/project' });
    await open({ machine, path: '/project/b.cc', language: 'cpp', workspace: '/project' });
    await open({ machine, path: '/project/c.c', language: 'c', workspace: '/project' });
    assert.equal(spawned.length, 2);
  } finally { await dispose(); }
});

test('a file without a matching workspace starts no server', async () => {
  await trackModes({ ui: { request: async () => ({ c: { names: ['c'] } }), subscribe: () => () => {} } });
  const workspace = { type: 'directory', machine: { id: 'local' }, path: '/work' };
  assert.equal(serviceFor({ type: 'file', machine: { id: 'local' }, path: '/work/main.c' }, workspace).workspace, '/work');
  assert.equal(serviceFor({ type: 'file', machine: { id: 'remote' }, path: '/work/main.c' }, workspace), undefined);
  assert.equal(serviceFor({ type: 'file', machine: { id: 'local' }, path: '/work/main.c' }), undefined);
  assert.equal(serviceFor({ type: 'file', machine: { id: 'local' }, path: '/work/main.c' }, { type: 'file', machine: { id: 'local' }, path: '/work/main.c' }), undefined);
});

// A machine holding the given files, whose programs are on the PATH and whose Gradle user home is /home/u/.gradle.
const gradleMachine = (files, reads) => ({
  disconnect() {}, onState(fn) { fn({ status: 'connected' }); return () => {}; },
  fs: {
    async stat(path) {
      return files[path] === undefined ? null : { isDirectory: false };
    },
    async readFile(path) { reads.push(path); return Buffer.from(files[path]); },
  },
  subprocess: {
    async exec(_program, args) {
      if (args.length === 2) return { code: 0, stdout: Buffer.from('/home/u/.gradle/gradle.properties') };
      return { code: 0, stdout: Buffer.from(`/bin\0/bin/${args.at(-1)}\n`) };
    },
    async spawn() { return { id: '1' }; },
    async attach() { return { onData() {}, onExit() { return () => {}; } }; }, async close() {},
  },
});

const mainWithFiles = (config, files, reads) => mainWith(config, () => gradleMachine(files, reads));

const java = (home) => ({ settings: { java: { import: { gradle: { java: { home } } } } } });

test('a Java project hands jdtls the Gradle JVM its gradle.properties names', async () => {
  const reads = [];
  const { open, dispose } = mainWithFiles({}, {
    '/work/gradle.properties': 'org.gradle.jvmargs=-Xmx2g\n# 注释\norg.gradle.java.home=/jdk21\n',
  }, reads);
  try {
    const info = await open({ machine: { id: 'local' }, path: '/work/src/Main.java', language: 'java', workspace: '/work' });
    assert.equal(info.root, '/work');
    assert.deepEqual(info.initializationOptions, java('/jdk21'));
    assert.deepEqual(reads, ['/work/gradle.properties']);
  } finally { await dispose(); }
});

test('the Gradle user home wins over the project, as it does in Gradle', async () => {
  const reads = [];
  const { open, dispose } = mainWithFiles({}, {
    '/home/u/.gradle/gradle.properties': '! 注释\norg.gradle.java.home : /jdk17\n',
    '/work/gradle.properties': 'org.gradle.java.home=/jdk21\n',
  }, reads);
  try {
    const info = await open({ machine: { id: 'local' }, path: '/work/src/Main.java', language: 'java', workspace: '/work' });
    assert.deepEqual(info.initializationOptions, java('/jdk17'));
    assert.deepEqual(reads, ['/home/u/.gradle/gradle.properties']);
  } finally { await dispose(); }
});

test('a configured JVM is kept, a project without gradle.properties asks for none, and other languages read nothing', async () => {
  const reads = [];
  const configured = mainWithFiles({ lsp: { java: { initializationOptions: java('/explicit') } } }, {
    '/work/gradle.properties': 'org.gradle.java.home=/jdk21\n',
  }, reads);
  try {
    const info = await configured.open({ machine: { id: 'local' }, path: '/work/src/Main.java', language: 'java', workspace: '/work' });
    assert.deepEqual(info.initializationOptions, java('/explicit'));
  } finally { await configured.dispose(); }

  const bare = [];
  const plain = mainWithFiles({}, {}, bare);
  try {
    assert.equal((await plain.open({ machine: { id: 'local' }, path: '/work/src/Main.java', language: 'java', workspace: '/work' })).initializationOptions, undefined);
    assert.deepEqual(bare, []);
  } finally { await plain.dispose(); }

  // The file is there to be read, so a language that reads nothing proves the guard.
  const untouched = [];
  const others = mainWithFiles({}, { '/work/gradle.properties': 'org.gradle.java.home=/jdk21\n' }, untouched);
  try {
    const rust = await others.open({ machine: { id: 'local' }, path: '/work/src/main.rs', language: 'rust', workspace: '/work' });
    assert.equal(rust.initializationOptions, undefined);
    assert.deepEqual(untouched, []);
  } finally { await others.dispose(); }
});

test('configured options go out with the handshake and the settings as a configuration change after it', async () => {
  const listeners = new Map(), sent = [];
  const file = { machine: { id: 'local' }, path: '/work/test.c', language: 'c', workspace: '/work' };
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
