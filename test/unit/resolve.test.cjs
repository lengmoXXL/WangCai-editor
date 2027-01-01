const { test } = require('node:test');
const assert = require('node:assert/strict');
const { activate } = require('../../main.cjs');
const dataDirectory = require('./data-directory.cjs')('resolve');

test('address resolution uses the requested machine and directory, and releases connections', async () => {
  const machine = { id: 'remote', name: 'remote', host: 'example.com' };
  const handlers = new Map();
  const paths = [];
  let disconnected = 0;
  const dispose = activate({
    host: { dataDirectory },
    ui: { handle(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); } },
    async request(plugin, method, params) {
      assert.deepEqual([plugin, method, params], ['@workspace', 'cwd', { workspaceId: 'work' }]);
      return '/work';
    },
    async connect(target, signal) {
      assert.equal(target, machine);
      assert.ok(!signal.aborted);
      return {
        fs: { async stat(path) {
          paths.push(path);
          return path === '/work/missing' ? null : { isDirectory: path === '/work' };
        } },
        disconnect() { disconnected++; },
      };
    },
  });
  try {
    const resolve = handlers.get('resolve');
    assert.deepEqual(await resolve({ machine, path: '../file.md', base: '/work/src' }),
      { type: 'file', machine, path: '/work/file.md' });
    assert.deepEqual(await resolve({ machine, path: '/work/notes with spaces.md', base: '/elsewhere' }),
      { type: 'file', machine, path: '/work/notes with spaces.md' });
    assert.deepEqual(await resolve({ machine, path: '..', base: '/work/src' }),
      { type: 'directory', machine, path: '/work' });
    assert.deepEqual(await resolve({ machine, workspaceId: 'work' }),
      { type: 'directory', machine, path: '/work' });
    assert.deepEqual(await resolve({ machine, path: 'missing', base: '/work' }),
      { type: 'file', machine, path: '/work/missing', missing: true });
    assert.deepEqual(paths, ['/work/file.md', '/work/notes with spaces.md', '/work', '/work', '/work/missing']);
    assert.equal(disconnected, 5);
  } finally {
    await dispose();
  }
  assert.equal(handlers.size, 0);
});

test('path completion lists matching children in the typed path style', async () => {
  const machine = { id: 'remote', name: 'remote', host: 'example.com' };
  const handlers = new Map();
  const read = [];
  let disconnected = 0;
  const directories = {
    '/work': [
      { name: 'notes', isDirectory: true },
      { name: 'notes.txt', isDirectory: false },
      { name: '.hidden', isDirectory: false },
      { name: 'zeta', isDirectory: true },
    ],
    '/work/notes': [
      { name: 'beta', isDirectory: true },
      { name: 'alpha.md', isDirectory: false },
    ],
  };
  const dispose = activate({
    host: { dataDirectory },
    ui: { handle(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); } },
    async connect(target) {
      assert.equal(target, machine);
      return {
        fs: {
          async readDirectory(path) {
            read.push(path);
            if (!directories[path]) throw new Error('missing');
            return directories[path];
          },
        },
        disconnect() { disconnected++; },
      };
    },
  });
  try {
    const complete = handlers.get('complete-path');
    assert.deepEqual(await complete({ machine, base: '/work', path: '/work/not' }), [
      { name: 'notes', path: '/work/notes/', isDirectory: true },
      { name: 'notes.txt', path: '/work/notes.txt', isDirectory: false },
    ]);
    assert.deepEqual(await complete({ machine, base: '/work', path: 'notes/al' }), [
      { name: 'alpha.md', path: 'notes/alpha.md', isDirectory: false },
    ]);
    assert.deepEqual(await complete({ machine, base: '/work', path: './notes/' }), [
      { name: 'alpha.md', path: './notes/alpha.md', isDirectory: false },
      { name: 'beta', path: './notes/beta/', isDirectory: true },
    ]);
    assert.deepEqual(await complete({ machine, base: '/work', path: '/work/' }), [
      { name: 'notes', path: '/work/notes/', isDirectory: true },
      { name: 'notes.txt', path: '/work/notes.txt', isDirectory: false },
      { name: 'zeta', path: '/work/zeta/', isDirectory: true },
    ]);
    assert.deepEqual(await complete({ machine, base: '/work', path: '/work/.h' }), [
      { name: '.hidden', path: '/work/.hidden', isDirectory: false },
    ]);
    assert.deepEqual(await complete({ machine, base: '/work', path: 'missing/' }), []);
    assert.deepEqual(read, ['/work', '/work/notes', '/work/notes', '/work', '/work', '/work/missing']);
    assert.equal(disconnected, 6);
  } finally {
    await dispose();
  }
  assert.equal(handlers.size, 0);
});
