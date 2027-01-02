const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { clickFile, codeShowing, codeSurface, editorTab, lists, machine, notification, openEditorWorkspace, refreshButton, shownPanel, shows, showWritten, workspaceTabs } = require('./editor-ui.cjs');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withWindow } = require('./shared-app.cjs');

// The file both cases open, and the text it is opened with.
const sampleFile = 'sample.ts';
const firstWord = 'CODE_FIRST';
const firstBody = `const first = "${firstWord}";\n`;

test('an open file shows what it holds now', { timeout: 180000 }, () => withWindow('wangcai-editor-watch-file', lists, async ({ home, page, errors }) => {
  const code = join(home, sampleFile);
  const secondWord = 'CODE_SECOND';
  const secondBody = `const second = "${secondWord}";\n`;
  await showWritten(page, code, firstBody, firstWord);
  const panel = shownPanel(page);
  await until(() => codeShowing(panel, secondWord).isVisible(), { act: () => writeFileSync(code, secondBody) });
  assert.ok(await shows(panel, code));
  assert.deepEqual(errors, []);
}));

test('a file deleted while it is open leaves an empty page and one card, and writing it again brings it back', { timeout: 180000 }, () => withWindow('wangcai-editor-watch-removed', lists, async ({ home, page, errors }) => {
  const code = join(home, sampleFile);
  const secondWord = 'CODE_SECOND';
  const secondBody = `const second = "${secondWord}";\n`;
  await showWritten(page, code, firstBody, firstWord);
  const panel = shownPanel(page);
  const said = () => notification(page, 'error').filter({ hasText: '文件不存在' });
  await until(() => said().isVisible(), { act: () => rmSync(code, { force: true }) });
  // The text it held is gone with it, and the page says nothing itself.
  assert.equal(await codeSurface(panel).count(), 0);
  assert.equal(await panel.locator('.file-message').count(), 0);
  assert.equal(await said().count(), 1);
  await until(() => codeShowing(panel, secondWord).isVisible(), { act: () => writeFileSync(code, secondBody) });
  assert.deepEqual(errors, []);
}));

test('a file deleted while it has unsaved edits stays unwritten until the file exists again', { timeout: 180000 }, () => withWindow('wangcai-editor-watch-removed-dirty', lists, async ({ home, page, errors }) => {
  const code = join(home, sampleFile);
  await showWritten(page, code, firstBody, firstWord);
  const panel = shownPanel(page);
  await panel.locator('.cm-content').click();
  await page.keyboard.press('i');
  await page.keyboard.type('EDIT');
  await page.keyboard.press('Escape');
  rmSync(code);
  await notification(page, 'error').filter({ hasText: '文件不存在' }).waitFor();
  // A save needs the file, so the edits wait on the page and nothing is put back on disk.
  await page.waitForTimeout(1500);
  assert.equal(existsSync(code), false);
  await codeShowing(panel, 'EDIT').waitFor();
  writeFileSync(code, firstBody);
  await until(() => readFileSync(code, 'utf8').includes('EDIT'));
  assert.deepEqual(errors, []);
}));

test('a file that stops being text says why in a card, and keeps only the edits still unsaved', { timeout: 180000 }, () => withWindow('wangcai-editor-watch-binary', lists, async ({ home, page, errors }) => {
  const code = join(home, sampleFile);
  await showWritten(page, code, firstBody, firstWord);
  const panel = shownPanel(page);
  const binary = () => writeFileSync(code, Buffer.from([0, 1, 255, 2]));
  const reason = () => notification(page, 'error').filter({ hasText: '暂不支持二进制或非 UTF-8 文件' });
  await until(() => reason().isVisible(), { act: binary });
  // What the file holds cannot be text, so the text it held goes with it.
  assert.equal(await codeSurface(panel).count(), 0);
  assert.equal(await panel.locator('.file-message').count(), 0);
  writeFileSync(code, firstBody);
  await codeShowing(panel, firstWord).waitFor();
  await panel.locator('.cm-content').click();
  await page.keyboard.press('i');
  await page.keyboard.type('edited');
  await page.keyboard.press('Escape');
  binary();
  // Edits that are still unsaved stay where they are.
  await reason().waitFor();
  await codeShowing(panel, 'edited').waitFor();
  assert.equal(await panel.locator('.file-message').count(), 0);
  assert.deepEqual(errors, []);
}));

test('refreshing a newly created file restores its watch', { timeout: 90000 }, () => withWindow('wangcai-editor-watch-created', lists, async ({ home, page, errors }) => {
  const path = join(home, 'created.txt');
  await openEditorWorkspace(page);
  await clickFile(page, { type: 'file', machine, path });
  const panel = shownPanel(page);
  await notification(page, 'error').filter({ hasText: '文件不存在' }).waitFor();
  assert.equal(await panel.locator('.file-message').count(), 0);
  writeFileSync(path, 'created');
  await refreshButton(panel).click();
  await codeShowing(panel, 'created').waitFor();
  writeFileSync(path, 'edited elsewhere');
  await codeShowing(panel, 'edited elsewhere').waitFor();
  assert.deepEqual(errors, []);
}));

test('a watched link follows atomic saves and a replacement target in another directory', () => withWindow('wangcai-editor-watch-link', lists, async ({ home, page, errors }) => {
  const directory = join(home, 'files'), link = join(home, 'current.txt');
  mkdirSync(directory);
  const first = join(directory, 'first'), next = join(directory, 'next'), staging = join(home, 'staging');
  writeFileSync(first, 'initial');
  symlinkSync(first, link);
  await openEditorWorkspace(page);
  const panel = shownPanel(page);
  await clickFile(page, { type: 'file', machine, path: link });
  await codeShowing(panel, 'initial').waitFor();
  writeFileSync(staging, 'atomic save');
  renameSync(staging, first);
  await codeShowing(panel, 'atomic save').waitFor();
  writeFileSync(next, 'next target');
  symlinkSync(next, staging);
  renameSync(staging, link);
  await codeShowing(panel, 'next target').waitFor();
  writeFileSync(next, 'edited elsewhere');
  await codeShowing(panel, 'edited elsewhere').waitFor();
  const alias = join(home, 'current'), other = join(home, 'other');
  symlinkSync(directory, alias);
  await clickFile(page, { type: 'file', machine, path: join(alias, 'first') });
  await codeShowing(panel, 'atomic save').waitFor();
  mkdirSync(other);
  writeFileSync(join(other, 'first'), 'another directory');
  symlinkSync(other, staging);
  renameSync(staging, alias);
  await codeShowing(panel, 'another directory').waitFor();
  writeFileSync(join(other, 'first'), 'external change');
  await codeShowing(panel, 'external change').waitFor();
  assert.deepEqual(errors, []);
}));

test('a file follows its path when an entire ancestor directory is replaced', () => withWindow('wangcai-editor-watch-tree', lists, async ({ home, page, errors }) => {
  const tree = join(home, 'tree'), staged = join(home, 'staged');
  for (const [directory, text] of [[tree, 'first version'], [staged, 'second version']]) {
    mkdirSync(join(directory, 'a', 'b'), { recursive: true });
    writeFileSync(join(directory, 'a', 'b', 'doc.txt'), text);
  }
  const file = join(tree, 'a', 'b', 'doc.txt');
  await openEditorWorkspace(page);
  await clickFile(page, { type: 'file', machine, path: file });
  const panel = shownPanel(page);
  await codeShowing(panel, 'first version').waitFor();
  renameSync(tree, join(home, 'previous'));
  renameSync(staged, tree);
  await codeShowing(panel, 'second version').waitFor();
  writeFileSync(file, 'third version');
  await codeShowing(panel, 'third version').waitFor();
  assert.deepEqual(errors, []);
}));

test('a tab that is shown again follows the machine', { timeout: 180000 }, () => withWindow('wangcai-editor-watch-tab', lists, async ({ home, page, errors }) => {
  const other = join(home, 'other.ts');
  const code = join(home, sampleFile);
  const otherWord = 'OTHER';
  const otherBody = `const other = "${otherWord}";\n`;
  const laterWord = 'CODE_LATER';
  const laterBody = `const first = "${laterWord}";\n`;
  const lastWord = 'CODE_LAST';
  const lastBody = `const first = "${lastWord}";\n`;
  await showWritten(page, code, firstBody, firstWord);
  await showWritten(page, other, otherBody, otherWord);
  writeFileSync(code, laterBody);
  // Showing the first tab again finds what the file holds now, and the watch is still on it.
  await until(() => codeShowing(shownPanel(page), laterWord).isVisible(), {
    act: async () => { await workspaceTabs(page).first().click(); await editorTab(page).click(); },
  });
  writeFileSync(code, lastBody);
  await until(() => codeShowing(shownPanel(page), lastWord).isVisible());
  assert.deepEqual(errors, []);
}));
