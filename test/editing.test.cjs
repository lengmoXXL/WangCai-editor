const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { backButton, clickFile, codeContent, codeShowing, dirtyMark, drawnLines, lists, machine, notification, openEditorWorkspace, refreshButton, selectionMarks, showAfter, showFile, shownPanel, showWritten, typeInto } = require('./editor-ui.cjs');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');

// The keys that used to write the file, and which now do nothing: the buffer is written back on its own.
const saveKey = 'Control+s';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What the cases below open and type, and the same texts as the page draws them.
const keptLine = 'const kept = 1;';
const keptBody = `${keptLine}\n`;
const noteLine = '// note';
const noteBody = `${noteLine}\n`;
const addedLine = 'const added = 2;';
const addedBody = `${addedLine}\n`;
// The file as the page's first write leaves it: the typed line above the line it was opened with.
const writtenBody = `${noteBody}${keptBody}`;

// A write typed the way vim takes one, from the command line the page opens with `:`.
const writeWithEx = async (page) => {
  await page.keyboard.press(':');
  const line = shownPanel(page).locator('.cm-vim-panel input');
  await line.waitFor();
  // vim's line takes the keyboard a moment after it appears, and the command goes where the keyboard is.
  await until(() => line.evaluate((element) => element === document.activeElement));
  await page.keyboard.type('w');
  await page.keyboard.press('Enter');
  await line.waitFor({ state: 'detached' });
};

test('typing a brace inserts its pair and Backspace removes it while empty', { timeout: 120000 }, () => withWindow('wangcai-editor-brackets', lists, async ({ home, page, errors }) => {
  const line = 'const value = 1;';
  const file = join(home, 'brackets.ts');
  await showWritten(page, file, `${line}\n`, line);
  await page.locator('.editor-code .cm-line').filter({ hasText: line }).click();
  await page.keyboard.press('A');
  await page.keyboard.type('{');
  await until(async () => (await drawnLines(page))[0] === `${line}{}`);
  await page.keyboard.type('x');
  await until(async () => (await drawnLines(page))[0] === `${line}{x}`);
  await page.keyboard.press('Backspace');
  await until(async () => (await drawnLines(page))[0] === `${line}{}`);
  await page.keyboard.press('Backspace');
  await until(async () => (await drawnLines(page))[0] === line);
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
}));

test('an edit is written back on its own, and the header marks the wait', { timeout: 120000 }, () => withWindow('wangcai-editor-auto-save', lists, async ({ home, page, errors }) => {
  const file = join(home, 'edit.ts');
  await showWritten(page, file, keptBody, keptLine);
  assert.equal(await dirtyMark(shownPanel(page)).count(), 0);
  await typeInto(page, noteBody);
  // The mark is up while the write is pending, and it goes once the file holds the text — no save key pressed.
  await dirtyMark(shownPanel(page)).waitFor();
  await until(() => readFileSync(file, 'utf8') === writtenBody);
  await dirtyMark(shownPanel(page)).waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
}));

test(':w and <C-s> no longer write the file', { timeout: 120000 }, () => withWindow('wangcai-editor-no-save-key', lists, async ({ home, page, errors }) => {
  const file = join(home, 'nosave.ts');
  await showWritten(page, file, keptBody, keptLine);
  await typeInto(page, noteBody);
  // Neither key writes: straight after them the disk still holds what it did before the typing was written back.
  await page.keyboard.press(saveKey);
  assert.equal(readFileSync(file, 'utf8'), keptBody);
  await writeWithEx(page);
  assert.equal(readFileSync(file, 'utf8'), keptBody);
  // :w answers with a note that the file writes itself back, rather than writing.
  await notification(page, 'info').filter({ hasText: '文件自动写回' }).waitFor();
  // The buffer is written back on its own regardless.
  await until(() => readFileSync(file, 'utf8') === writtenBody);
  assert.deepEqual(errors, []);
}));

test('an external CRLF change appears in the editor without another write', { timeout: 120000 }, () => withWindow('wangcai-editor-merge-noop', lists, async ({ home, page, errors }) => {
  const file = join(home, 'noop-merge.ts');
  await showWritten(page, file, `${keptLine}\r\n${addedLine}\r\n`, keptLine);
  await sleep(700);
  const changedLine = 'const changed = 2;';
  const disk = `${keptLine}\r\n${changedLine}\r\n`;
  writeFileSync(file, disk);
  const mtime = statSync(file).mtimeMs;
  // The buffer takes the disk's text, and since the merge leaves the disk as it is, no write is asked for.
  await codeShowing(shownPanel(page), changedLine).waitFor();
  await sleep(700);
  assert.deepEqual(await drawnLines(page), [keptLine, changedLine, '']);
  assert.equal(readFileSync(file, 'utf8'), disk);
  assert.equal(statSync(file).mtimeMs, mtime);
  await page.keyboard.press('i');
  await page.keyboard.type('X');
  await page.keyboard.press('Escape');
  await page.keyboard.press('u');
  await sleep(700);
  assert.equal(readFileSync(file, 'utf8'), disk);
  assert.equal(statSync(file).mtimeMs, mtime);
  assert.equal(await dirtyMark(shownPanel(page)).count(), 0);
  assert.deepEqual(errors, []);
}));

test('undo and redo after autosave preserve the original mixed line endings', { timeout: 120000 }, () => withWindow('wangcai-editor-mixed-undo', lists, async ({ home, page, errors }) => {
  const file = join(home, 'mixed.txt');
  const original = 'a\r\nb\nc\r\n';
  await showWritten(page, file, original, 'a');
  await page.keyboard.type('dd');
  await until(() => readFileSync(file, 'utf8') === 'b\nc\r\n');
  await page.keyboard.press('u');
  await until(() => readFileSync(file, 'utf8').startsWith('a'));
  assert.equal(readFileSync(file, 'utf8'), original);
  await page.keyboard.press('Control+r');
  await until(() => readFileSync(file, 'utf8') === 'b\nc\r\n');
  writeFileSync(file, 'a\nb\nc\r\n');
  await codeShowing(shownPanel(page), 'a').waitFor();
  await page.keyboard.press('u');
  await until(() => readFileSync(file, 'utf8').split('\n').length === 5);
  assert.equal(readFileSync(file, 'utf8'), 'a\na\r\nb\nc\r\n');
  assert.deepEqual(errors, []);
}));

test('changes that do not overlap are kept from both sides and written back', { timeout: 120000 }, () => withWindow('wangcai-editor-merge-clean', lists, async ({ home, page, errors }) => {
  const file = join(home, 'merge.ts');
  await showWritten(page, file, 'a\nb\nc\n', 'a');
  // A local edit on the first line, then a disk edit on the last line before the local one is written back.
  await page.keyboard.press('g');
  await page.keyboard.press('g');
  await page.keyboard.press('i');
  await page.keyboard.type('X');
  await page.keyboard.press('Escape');
  writeFileSync(file, 'a\nb\nC\n');
  // Both changes survive: the buffer's first line and the disk's last line, and the merge is written back.
  await until(() => readFileSync(file, 'utf8') === 'Xa\nb\nC\n');
  assert.deepEqual(await drawnLines(page), ['Xa', 'b', 'C', '']);
  await page.keyboard.press('u');
  await until(() => readFileSync(file, 'utf8') === 'a\nb\nC\n');
  assert.deepEqual(await drawnLines(page), ['a', 'b', 'C', '']);
  assert.deepEqual(errors, []);
}));

test('a failed refresh retains the editor and a later insertion maps its cursor and undo', { timeout: 120000 }, () => withWindow('wangcai-editor-read-recovery', lists, async ({ home, page, errors }) => {
  const directory = join(home, 'recover');
  mkdirSync(directory);
  const file = join(directory, 'recover.txt');
  const panel = shownPanel(page);
  await showWritten(page, file, 'first\nsecond\nlast\n', 'second');
  await page.keyboard.type('j');
  await typeInto(page, 'X');
  await until(() => readFileSync(file, 'utf8') === 'first\nXsecond\nlast\n');
  // A file that is there but cannot be read keeps its text on the page, so what comes back merges with what it holds.
  const refresh = () => refreshButton(panel).evaluate(button => button.click());
  chmodSync(directory, 0o000);
  try {
    await refresh();
    await notification(page, 'error').filter({ hasText: /读取失败：Permission denied/ }).waitFor();
    assert.equal(await panel.locator('.file-message').count(), 0);
    assert.equal(await codeContent(panel).evaluate(el => el === document.activeElement), true);
  } finally {
    chmodSync(directory, 0o755);
  }
  writeFileSync(file, 'external\nfirst\nXsecond\nlast\n');
  await refresh();
  await codeShowing(panel, 'external').waitFor();
  const cursor = await page.evaluate(() => window.wangcai.call('request', 'editor', 'cursor'));
  assert.equal(cursor.line, 3);
  await page.keyboard.press('u');
  await until(() => readFileSync(file, 'utf8') === 'external\nfirst\nsecond\nlast\n');
  assert.deepEqual(errors, []);
}));

test('a file that cannot be read says so instead of reading forever, and refresh recovers', { timeout: 120000 }, () => withWindow('wangcai-editor-read-fails', lists, async ({ home, page, errors }) => {
  const directory = join(home, 'shut');
  mkdirSync(directory);
  const file = join(directory, 'shut.txt');
  writeFileSync(file, 'behind the fence\n');
  await openEditorWorkspace(page);
  const panel = shownPanel(page);
  chmodSync(directory, 0o000);
  try {
    await clickFile(page, { type: 'file', machine, path: file });
    // No read is in progress and nothing retries on its own: the page must not keep saying 正在读取….
    // No read is in progress and nothing retries on its own: the page stays empty and the reason is a card.
    await notification(page, 'error').filter({ hasText: /读取失败：Permission denied/ }).waitFor();
    assert.equal(await panel.locator('.file-message').count(), 0);
  } finally {
    chmodSync(directory, 0o755);
  }
  await refreshButton(panel).click();
  await codeShowing(panel, 'behind the fence').waitFor();
  assert.equal(await panel.locator('.file-message').count(), 0);
  assert.deepEqual(errors, []);
}));

test('changes that overlap leave conflict markers in the buffer and on the disk', { timeout: 120000 }, () => withWindow('wangcai-editor-merge-conflict', lists, async ({ home, page, errors }) => {
  const file = join(home, 'conflict.ts');
  await showWritten(page, file, 'a\nb\nc\n', 'a');
  // A local edit and a disk edit on the same line, before the local one is written back.
  await page.keyboard.press('g');
  await page.keyboard.press('g');
  await page.keyboard.press('i');
  await page.keyboard.type('X');
  await page.keyboard.press('Escape');
  writeFileSync(file, 'Ya\nb\nc\n');
  await until(() => readFileSync(file, 'utf8').includes('<<<<<<<'));
  await sleep(300);
  const disk = readFileSync(file, 'utf8');
  assert.ok(disk.includes('<<<<<<< 编辑器') && disk.includes('Xa') && disk.includes('=======') && disk.includes('Ya') && disk.includes('>>>>>>> 磁盘'), disk);
  const lines = await drawnLines(page);
  assert.ok(lines.some((line) => line.includes('<<<<<<< 编辑器')) && lines.some((line) => line.includes('>>>>>>> 磁盘')), JSON.stringify(lines));
  assert.deepEqual(errors, []);
}));

test('an edit is written back when the tab shows another file', { timeout: 120000 }, () => withWindow('wangcai-editor-flush', lists, async ({ home, page, errors }) => {
  const edited = join(home, 'edited.ts');
  const other = join(home, 'other.ts');
  const otherLine = 'const other = 1;';
  await showWritten(page, edited, keptBody, keptLine);
  writeFileSync(other, `${otherLine}\n`);
  await typeInto(page, noteBody);
  // Leaving the file writes back what the typing left, even before the wait is up.
  await showFile(shownPanel(page), other, otherLine);
  await until(() => readFileSync(edited, 'utf8') === writtenBody);
  assert.deepEqual(await drawnLines(page), [otherLine, '']);
  // Coming back draws what was written, with nothing left to mark.
  await showAfter(page, backButton(page), noteLine);
  await until(() => readFileSync(edited, 'utf8') === writtenBody);
  assert.deepEqual(await drawnLines(page), [noteLine, keptLine, '']);
  assert.deepEqual(errors, []);
}));

test('typing back to what the disk holds asks for no write', { timeout: 120000 }, () => withWindow('wangcai-editor-noop-write', lists, async ({ home, page, errors }) => {
  const file = join(home, 'noop.ts');
  await showWritten(page, file, keptBody, keptLine);
  const mtime = statSync(file).mtimeMs;
  // Type a character and take it back within the wait, so the buffer ends where the disk already is.
  await page.keyboard.press('i');
  await page.keyboard.type('X');
  await page.keyboard.press('Escape');
  await page.keyboard.press('x');
  await sleep(700);
  // A write of the same text would still touch the file; the unchanged mtime says none was asked for.
  assert.equal(statSync(file).mtimeMs, mtime);
  assert.equal(readFileSync(file, 'utf8'), keptBody);
  assert.equal(await dirtyMark(shownPanel(page)).count(), 0);
  assert.deepEqual(errors, []);
}));

test('a failed write says why on a card, and :w tries again until it succeeds', { timeout: 120000 }, () => withWindow('wangcai-editor-save-fails', lists, async ({ home, page, errors }) => {
  const directory = join(home, 'fenced');
  mkdirSync(directory);
  const file = join(directory, 'fenced.ts');
  await showWritten(page, file, keptBody, keptLine);
  // A directory the node cannot write into is a write that fails while the text is there to be kept.
  chmodSync(directory, 0o555);
  const failure = () => notification(page, 'error').filter({ hasText: /写回失败[\s\S]*Permission denied/ });
  try {
    await typeInto(page, noteBody);
    await failure().waitFor();
    // Nothing keeps the card up: it leaves by itself, while the buffer keeps the text and its wait mark.
    await failure().waitFor({ state: 'detached', timeout: 15000 });
    assert.deepEqual(await drawnLines(page), [noteLine, keptLine, '']);
    assert.equal(await dirtyMark(shownPanel(page)).count(), 1);
    // The mark itself says the write failed, so the failure outlives the card.
    assert.equal(await dirtyMark(shownPanel(page)).getAttribute('title'), '写回失败，解决后按 :w 重试');
    assert.equal(readFileSync(file, 'utf8'), keptBody);
    // :w asks for the write again, and the refusal is said again.
    await writeWithEx(page);
    await failure().waitFor();
    assert.equal(readFileSync(file, 'utf8'), keptBody);
    // A read that fails is still said in a card, over the text the failed write left behind.
    chmodSync(directory, 0o000);
    await refreshButton(shownPanel(page)).evaluate((button) => button.click());
    await notification(page, 'error').filter({ hasText: /读取失败：Permission denied/ }).waitFor();
    assert.equal(await shownPanel(page).locator('.file-message').count(), 0);
  } finally {
    chmodSync(directory, 0o755);
  }
  await codeContent(shownPanel(page)).focus();
  await writeWithEx(page);
  await until(() => readFileSync(file, 'utf8') === writtenBody);
  await dirtyMark(shownPanel(page)).waitFor({ state: 'detached' });
  await failure().waitFor({ state: 'detached', timeout: 15000 });
  assert.deepEqual(errors, []);
}));

test('pasting over a selection replaces it rather than appending at the caret', { timeout: 120000 }, () => withWindow('wangcai-editor-paste-selection', lists, async ({ home, page, errors }) => {
  const file = join(home, 'paste.ts');
  await showWritten(page, file, 'alpha\nbeta', 'alpha');
  await page.evaluate(() => navigator.clipboard.writeText('PASTED'));
  await codeContent(shownPanel(page)).focus();
  await page.keyboard.type('viw');
  await until(async () => (await selectionMarks(shownPanel(page)).count()) > 0);
  await page.keyboard.press('Meta+v');
  await until(() => readFileSync(file, 'utf8') === 'PASTED\nbeta');
  // Native clipboards can normalize CRLF or expose a copied link as plain text before the event reaches the page.
  for (const [keys, format, value, expected] of [
    ['j0viw', 'text/plain', 'one\r\ntwo', 'PASTED\none\ntwo'],
    ['0viw', 'text/uri-list', 'file:///tmp/note', 'PASTED\none\nfile:///tmp/note'],
  ]) {
    await page.keyboard.press('Escape');
    await page.keyboard.type(keys);
    await until(async () => (await selectionMarks(shownPanel(page)).count()) > 0);
    await codeContent(shownPanel(page)).evaluate((content, [format, value]) => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key: 'v', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
      const clipboardData = new DataTransfer();
      clipboardData.setData(format, value);
      content.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    }, [format, value]);
    await until(() => readFileSync(file, 'utf8') === expected);
  }
  assert.deepEqual(errors, []);
}));
