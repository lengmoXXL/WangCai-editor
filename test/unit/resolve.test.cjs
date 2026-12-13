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
