const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { clickFile, editorPlugin, lists, machine, showWritten, showFile, shownPanel, lineBoxes, codeContent, dirtyMark, typeInto } = require('./editor-ui.cjs');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withWindow } = require('./shared-app.cjs');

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
  // Wait for a highlighted token before comparing the two palettes.
  await codeContent(shownPanel(page)).locator('span[class*="ͼ"]').first().waitFor();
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
  assert.ok(dark.first && light.first, 'both themes paint a highlighted token');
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

test('the line number gutter keeps the same blank on both sides of the numbers that fill it', { timeout: 300000 }, async () => {
  // The blank is padding, so it holds at any size.
  for (const size of [undefined, 14]) {
    const tabs = size ? lists.tabs.map((id) => id === editorPlugin ? { id, config: { font: { size } } } : id) : lists.tabs;
    await withWindow(`wangcai-editor-gutter-${size ?? 'default'}`, { ...lists, tabs }, async ({ home, page, errors }) => {
      const body = (name, lines) => Array.from({ length: lines }, (_, i) => `${name} line ${i + 1}`).join('\n') + '\n';
      const blank = (number) => shownPanel(page).locator('.cm-lineNumbers .cm-gutterElement').filter({ hasText: new RegExp(`^${number}$`) }).first().evaluate((el) => {
        const box = el.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(el);
        const drawn = range.getBoundingClientRect();
        return { width: box.width, left: drawn.left - box.left, right: box.right - drawn.right };
      });
      // A trailing newline makes the file a line longer, and the hidden element that sizes the gutter holds the
      // largest round line number of that: one digit up to nine lines, two up to ninety-nine, and so on.
      const measured = [];
      for (const [index, [name, lines]] of [['short.txt', 8], ['long.txt', 50], ['huge.txt', 250], ['vast.txt', 12345]].entries()) {
        const file = join(home, name);
        // The first file opens the editor; the rest are written and opened through its address box.
        if (index === 0) await showWritten(page, file, body(name, lines), `${name} line 1`);
        else { writeFileSync(file, body(name, lines)); await showFile(shownPanel(page), file, `${name} line 1`); }
        const first = await blank('1');
        // The last line's number is the one as long as the column, and it is drawn only once the end is in view.
        await lineBoxes(shownPanel(page)).first().click();
        await page.keyboard.press('G');
        const last = shownPanel(page).locator('.cm-lineNumbers .cm-gutterElement').filter({ hasText: new RegExp(`^${lines}$`) }).first();
        await last.waitFor();
        measured.push({ lines, last: await blank(String(lines)), first });
      }
      // The widths are laid out in 1/64px units, which can tell two equal columns apart by one of them.
      const same = (a, b) => Math.abs(a - b) < 0.1;
      // A number as long as the column has the same 18px on both sides; a shorter one is right-aligned in it.
      for (const { lines, last } of measured) {
        assert.ok(same(last.left, last.right), `line ${lines} has ${last.left}px on its left and ${last.right}px on its right`);
        assert.ok(same(last.right, 18), `line ${lines} has ${last.right}px beside it instead of 18px`);
      }
      assert.ok(same(measured[0].first.left, measured[0].first.right), 'a one-digit file has no shorter number');
      for (const { first } of measured.slice(1)) assert.ok(first.left > first.right, 'a shorter number is not centred in the column');
      const [short, , huge, vast] = measured;
      assert.ok(short.last.width < huge.last.width && huge.last.width < vast.last.width, 'the gutter grows with the numbers');
      assert.deepEqual(errors, []);
    });
  }
});
