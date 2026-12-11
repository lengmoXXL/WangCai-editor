const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { clickFile, lists, machine, showWritten, showFile, shownPanel, codeContent, dirtyMark, typeInto } = require('./editor-ui.cjs');
const { until, withWindow } = require('@lengmoxxl/wangcai-testkit');

// What the text is actually painted in, read off the view that is on screen rather than from the theme it was handed.
const painted = (page) => page.evaluate(() => {
  const editor = document.querySelector('.cm-editor');
  const content = document.querySelector('.cm-content');
  const gutter = document.querySelector('.cm-gutters');
  const keyword = document.querySelector('.cm-content span[class*="ͼ"]');
  const colour = (node) => node ? getComputedStyle(node).color : '';
  return {
    text: colour(content), pane: editor ? getComputedStyle(editor).backgroundColor : '',
    gutter: colour(gutter), first: colour(keyword),
    scheme: document.documentElement.style.colorScheme,
  };
});

const switchTo = async (page, name) => {
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+Space');
  await page.keyboard.press('u');
  await page.keyboard.press('t');
  await page.locator('.prompt-scrim:not([hidden])').waitFor();
  await page.locator('.prompt-list button', { hasText: name }).first().click();
  await page.locator('.prompt-scrim').waitFor({ state: 'hidden' });
};

test('a switch of theme recolours the view already on screen', { timeout: 180000 }, () => withWindow('wangcai-editor-theme', lists, async ({ home, page, errors }) => {
  const file = join(home, 'colours.ts');
  await showWritten(page, file, 'const answer = 42;\nexport default answer;\n', 'const answer');
  const original = await codeContent(shownPanel(page)).elementHandle();
  await typeInto(page, 'UNSAVED');
  const dark = await painted(page);
  assert.equal(dark.scheme, 'dark');

  await switchTo(page, 'GitHub');
  await until(async () => (await painted(page)).scheme === 'light');
  const light = await painted(page);
  assert.equal(light.pane, 'rgb(255, 255, 255)', 'the editor pane is painted white');
  assert.equal(light.text, 'rgb(31, 35, 40)', 'and its text in GitHub foreground');
  assert.notEqual(light.gutter, dark.gutter, 'the gutter follows too');
  assert.notEqual(light.first, dark.first, 'the syntax colours were rebuilt, not left at the old theme');

  assert.ok(await original.evaluate(element => element.isConnected), 'the same editor survives the theme change');
  assert.match(await original.innerText(), /UNSAVED/);
  assert.ok(await dirtyMark(shownPanel(page)).isVisible() || readFileSync(file, 'utf8').includes('UNSAVED'), 'an edit stays marked until autosave writes it');

  const repo = join(home, 'repo'), added = join(repo, 'added.ts');
  mkdirSync(repo);
  execFileSync('git', ['-C', repo, 'init', '-q']);
  writeFileSync(added, 'const added = true;\n');
  await clickFile(page, { type: 'file', machine, path: `git://${added}@:empty~:worktree` });
  const comparison = page.locator('.git-editor .cm-content').filter({ hasText: 'const added' });
  await comparison.waitFor();
  assert.equal(await comparison.evaluate(el => getComputedStyle(el).color), light.text);
  await clickFile(page, { type: 'file', machine, path: file });
  await codeContent(shownPanel(page)).filter({ hasText: 'UNSAVED' }).waitFor();

  await switchTo(page, 'WangCai');
  await until(async () => (await painted(page)).scheme === 'dark');
  const back = await painted(page);
  assert.equal(back.pane, dark.pane, 'switching back restores the pane');
  assert.equal(back.text, dark.text);
  assert.match(await codeContent(shownPanel(page)).innerText(), /UNSAVED/);
  assert.deepEqual(errors, []);
}));

test('the line number gutter is one width for one- and three-digit files, with even padding', { timeout: 180000 }, () => withWindow('wangcai-editor-gutter', lists, async ({ home, page, errors }) => {
  const body = (name, lines) => Array.from({ length: lines }, (_, i) => `${name} line ${i + 1}`).join('\n') + '\n';
  const [first, ...rest] = [['short.txt', 9], ['long.txt', 250], ['huge.txt', 12345]];
  const gutter = () => shownPanel(page).locator('.cm-lineNumbers').evaluate((el) => {
    const style = getComputedStyle(el.querySelector('.cm-gutterElement'));
    return { width: el.getBoundingClientRect().width, left: parseFloat(style.paddingLeft), right: parseFloat(style.paddingRight) };
  });
  // The first file opens the editor; the rest are written and opened through its address box.
  await showWritten(page, join(home, first[0]), body(...first), `${first[0]} line 1`);
  const measured = [await gutter()];
  for (const [name, lines] of rest) {
    const file = join(home, name);
    writeFileSync(file, body(name, lines));
    await showFile(shownPanel(page), file, `${name} line 1`);
    measured.push(await gutter());
  }
  // A short file's numbers sit in the same column as a three-digit file's, so the text starts in one place.
  assert.equal(measured[0].width, measured[1].width);
  assert.ok(measured[2].width > measured[1].width, 'a five-digit file still widens the gutter');
  for (const { left, right } of measured) assert.equal(left, right, 'the numbers are padded the same on both sides');
  assert.deepEqual(errors, []);
}));
