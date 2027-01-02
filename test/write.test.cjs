const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withWindow } = require('./shared-app.cjs');
const { lists, machine, openEditorWorkspace, showFile, shownPanel } = require('./editor-ui.cjs');

test('autosave follows a chain of links, and a save whose target is gone brings nothing back', () => withWindow('wangcai-editor-save-link', lists, async ({ home, page, errors }) => {
  const target = join(home, 'target\n'), inner = join(home, 'inner'), link = join(home, 'note.txt');
  writeFileSync(target, 'first');
  symlinkSync('target\n', inner);
  symlinkSync(inner, link);
  await openEditorWorkspace(page);
  await showFile(shownPanel(page), link, 'first');
  await page.keyboard.press('i');
  await page.keyboard.type('edit ');
  await until(() => readFileSync(target, 'utf8') === 'edit first');
  assert.equal(readlinkSync(link), inner);
  assert.equal(readlinkSync(inner), 'target\n');
  unlinkSync(target);
  // A save needs the file to be there, so the chain's target is not brought back and the links stay as they are.
  await assert.rejects(page.evaluate(data => window.wangcai.call('request', 'editor', 'write', data), { machine, path: link, text: 'again' }), /文件不存在/);
  assert.equal(existsSync(target), false);
  assert.equal(readlinkSync(link), inner);
  assert.equal(readlinkSync(inner), 'target\n');
  assert.deepEqual(errors, []);
}));
