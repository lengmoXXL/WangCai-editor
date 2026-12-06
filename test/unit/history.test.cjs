const { test } = require('node:test');
const assert = require('node:assert/strict');
const { activate } = require('../../main.cjs');

const dataDirectory = require('./data-directory.cjs')('history');

test('navigation histories persist across plugin activations and removals', async () => {
  const handlers = new Map();
  const context = {
    host: { dataDirectory },
    ui: { handle(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); } },
  };
  let dispose = activate(context);
  try {
    assert.deepEqual(handlers.get('history')(), {});
    const file = { type: 'file', machine: { id: 'local', name: 'local' }, path: '/work/file.ts', line: 2, column: 3 };
    const other = { type: 'file', machine: { id: 'remote', name: 'remote', host: 'example.com' }, path: '/work/other.ts' };
    const histories = {
      '': { entries: [file, other], index: 0 },
      workspace: { entries: [other], index: 0 },
    };
    handlers.get('save-history')(histories);
    await dispose();
    assert.equal(handlers.size, 0);
    dispose = activate(context);
    assert.deepEqual(handlers.get('history')(), histories);
    delete histories.workspace;
    handlers.get('save-history')(histories);
    await dispose();
    dispose = activate(context);
    assert.deepEqual(handlers.get('history')(), histories);
    handlers.get('save-history')({});
    await dispose();
    dispose = activate(context);
    assert.deepEqual(handlers.get('history')(), {});
  } finally {
    await dispose();
  }
});
