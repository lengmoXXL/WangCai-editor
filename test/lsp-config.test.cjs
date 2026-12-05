const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { diagnostics, lspDot, notification, openEditorWorkspace, showFile, shownPanel } = require('./editor-ui.cjs');
const { withWindow } = require('@lengmoxxl/wangcai-testkit');
const { serverFor, starts, unexpected } = require('./lsp-fixtures.cjs');

const configured = serverFor('rust', [process.execPath, join(__dirname, 'diagnostics-server.cjs')], { exclude: ['**/toolchain'], diagnostics: false });

test('a language that turns diagnostics off shows none, and an excluded path gets no server', { timeout: 120000 }, () => withWindow('wangcai-editor-lsp-config', configured, async ({ home, page, errors }) => {
  const body = 'fn main() {}\n';
  writeFileSync(join(home, 'main.rs'), body);
  mkdirSync(join(home, 'toolchain'));
  writeFileSync(join(home, 'toolchain', 'lib.rs'), 'fn lib() {}\n');
  await openEditorWorkspace(page);
  const panel = shownPanel(page);
  await showFile(panel, join(home, 'main.rs'), 'fn main');
  await lspDot(panel, 'open').waitFor();
  // The stub underlines the file before it says the file's name, so the card means the report has been delivered.
  await notification(page, 'info').filter({ hasText: 'main.rs' }).waitFor({ timeout: 60000 });
  assert.equal(await diagnostics(panel).count(), 0);
  await showFile(panel, join(home, 'toolchain', 'lib.rs'), 'fn lib');
  assert.equal(await panel.locator('.editor-lsp').count(), 0);
  assert.equal(starts(home), 1);
  assert.deepEqual(unexpected(errors), []);
}));
