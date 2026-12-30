const { test } = require('node:test');
const assert = require('node:assert/strict');
const { activate } = require('../../main.cjs');
const dataDirectory = require('./data-directory.cjs')('status');

const setup = () => {
  const handlers = new Map();
  const published = [];
  const dispose = activate({
    host: { dataDirectory, config: {} },
    ui: {
      handle(method, handler) { handlers.set(method, handler); return () => handlers.delete(method); },
      publish(topic, data) { published.push({ topic, data }); },
    },
    async connect() { throw new Error('status needs no machine'); },
  });
  return { handlers, published, dispose };
};

test('status asks the page and answers with what the visible tab replies', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { handlers, published, dispose } = setup();
  try {
    const asking = handlers.get('status')();
    assert.equal(published.length, 1);
    assert.equal(published[0].topic, 'status-query');
    const cursor = { type: 'file', machine: { id: 'm', name: 'm' }, path: '/r/report.md', line: 12, column: 3 };
    t.mock.timers.tick(499);
    handlers.get('status-reply')({ nonce: published[0].data.nonce, file: cursor });
    assert.deepEqual(await asking, cursor);
  } finally {
    await dispose();
  }
  assert.equal(handlers.size, 0);
});

test('status gives up when no tab answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { handlers, dispose } = setup();
  try {
    const answer = handlers.get('status')();
    t.mock.timers.tick(500);
    assert.equal(await answer, undefined);
  } finally {
    await dispose();
  }
});
