const { test } = require('node:test');
const assert = require('node:assert/strict');
const { activate } = require('../../main.cjs');
const dataDirectory = require('./data-directory.cjs')('write');

test('a write request carries the text as UTF-8 bytes, and releases connections', async () => {
  const machine = { id: 'remote', name: 'remote', host: 'example.com' };
  const handlers = new Map();
  const written = [];
  let disconnected = 0;
  const dispose = activate({
    host: { dataDirectory },
    ui: { handle(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); } },
    async connect() {
      return {
        subprocess: { async exec() { return { code: 1 }; } },
        fs: {
          async stat(path) { return path === '/work/gone.ts' ? null : { isDirectory: false }; },
          async writeFile(path, bytes) {
            if (path === '/work/refused.ts') throw new Error('Permission denied (os error 13)');
            written.push([path, Buffer.from(bytes)]);
          },
        },
        disconnect() { disconnected++; },
      };
    },
  });
  try {
    const write = handlers.get('write');
    await write({ machine, path: '/work/说明.md', text: '# 标题\nbody\n' });
    assert.deepEqual(written, [['/work/说明.md', Buffer.from('# 标题\nbody\n', 'utf8')]]);
    await assert.rejects(write({ machine, path: '/work/refused.ts', text: 'x' }), /Permission denied/);
    // A save needs the file to be there: a path without one is refused, and nothing is written.
    await assert.rejects(write({ machine, path: '/work/gone.ts', text: 'x' }), /文件不存在/);
    assert.deepEqual(written, [['/work/说明.md', Buffer.from('# 标题\nbody\n', 'utf8')]]);
    assert.equal(disconnected, 3);
  } finally {
    await dispose();
  }
  assert.equal(handlers.size, 0);
});
