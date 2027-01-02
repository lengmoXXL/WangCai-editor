const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { readFileSync } = require('node:fs');
const { activeLineBox, drawnLines, editorFocused, lineBoxes, lists, selectionMarks, shownPanel, showWritten } = require('./editor-ui.cjs');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withWindow } = require('./shared-app.cjs');

const answerLine = 'export const answer = 42;';
const answerBody = `${answerLine}\n`;
// The file the cases editing this line open, holding it.
const openAnswer = (home, page) => showWritten(page, join(home, 'main.ts'), answerBody, answerLine);
// The press that leaves the field, and the key that moves the cursor once the keys are back: a move that landed in the text
// instead is how a press that never ended the insert mode shows.
const leaveKeys = 'Control+Shift+Q';
const moveKey = 'j';
// The letter typed into the line in the insert mode, which has to still be there when the keys come back.
const typed = 'Z';

test(`the editor keeps the keyboard through Escapes, and a ${leaveKeys} leaves it after ending what the field was doing`, { timeout: 120000 }, () => withWindow('wangcai-editor-escapes', lists, async ({ home, page, errors }) => {
  await openAnswer(home, page);
  await until(() => editorFocused(page));
  await page.keyboard.press('i');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  assert.ok(await editorFocused(page));
  const firstLineBox = await lineBoxes(shownPanel(page)).first().boundingBox();
  // A press that leaves the field blurs it, and a click back into the text puts the keys there again.
  const leaveAndReturn = async () => {
    await page.keyboard.press(leaveKeys);
    await until(async () => !(await editorFocused(page)));
    await page.mouse.click(firstLineBox.x + 40, firstLineBox.y + firstLineBox.height / 2);
    await until(() => editorFocused(page));
  };
  await leaveAndReturn();
  // The same press taken from the insert mode ends it on the way out, so the key pressed after coming back moves the cursor
  // rather than land in the text.
  await page.keyboard.press('i');
  await page.keyboard.type(typed);
  await leaveAndReturn();
  await page.keyboard.press(moveKey);
  await page.waitForTimeout(300);
  const [line] = await drawnLines(page);
  assert.ok(line.includes(typed) && !line.includes(moveKey), `the line reads ${line}`);
  assert.deepEqual(errors, []);
}));

test('visual mode hides the caret-line highlight that would band across its selection', { timeout: 120000 }, () => withWindow('wangcai-editor-visual-line', lists, async ({ home, page, errors }) => {
  await openAnswer(home, page);
  await until(() => editorFocused(page));
  const lineHighlight = () => activeLineBox(shownPanel(page)).first().evaluate((el) => getComputedStyle(el, '::before').backgroundColor);
  const clear = 'rgba(0, 0, 0, 0)';
  assert.notEqual(await lineHighlight(), clear, 'normal mode keeps the caret-line highlight');
  await page.keyboard.press('v');
  await page.keyboard.press('l');
  await until(async () => (await selectionMarks(shownPanel(page)).count()) > 0);
  await until(async () => (await lineHighlight()) === clear, { timeout: 10000 });
  await page.keyboard.press('Escape');
  await until(async () => (await lineHighlight()) !== clear);
  assert.deepEqual(errors, []);
}));

test('visual block selects a column range and edits every line it spans', { timeout: 120000 }, () => withWindow('wangcai-editor-visual-block', lists, async ({ home, page, errors }) => {
  const file = join(home, 'block.ts');
  await showWritten(page, file, 'aaaa\nbbbb\ncccc\n', 'aaaa');
  await until(() => editorFocused(page));
  await page.keyboard.press('0');
  await page.keyboard.press('Control+v');
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await page.keyboard.press('l');
  // One selection range per spanned line, not a single caret-line range.
  await until(async () => (await selectionMarks(shownPanel(page)).count()) === 3);
  await page.keyboard.press('x');
  await until(() => readFileSync(file, 'utf8') === 'aa\nbb\ncc\n');
  await page.keyboard.press('u');
  await until(() => readFileSync(file, 'utf8') === 'aaaa\nbbbb\ncccc\n');
  await page.keyboard.press('0');
  await page.keyboard.press('Control+v');
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await page.keyboard.press('I');
  await page.keyboard.type('Z');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8') === 'Zaaaa\nZbbbb\nZcccc\n');
  assert.deepEqual(errors, []);
}));

test('tab types two spaces while inserting instead of leaving the editor', { timeout: 120000 }, () => withWindow('wangcai-editor-keys-tab', lists, async ({ home, page, errors }) => {
  await openAnswer(home, page);
  await lineBoxes(shownPanel(page)).nth(0).click();
  await page.keyboard.press('i');
  await page.keyboard.press('Tab');
  await until(async () => (await drawnLines(page)).some((line) => line.includes('  ')));
  assert.ok(!(await drawnLines(page)).some((line) => line.includes('\t')));
  assert.ok(await editorFocused(page));
  // Normal mode is not typing: Tab there must not insert anything.
  await page.keyboard.press('Escape');
  const before = await drawnLines(page);
  await page.keyboard.press('Tab');
  await page.waitForTimeout(200);
  assert.deepEqual(await drawnLines(page), before);
  assert.deepEqual(errors, []);
}));
