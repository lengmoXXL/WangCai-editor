const { after, afterEach, before, describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, readFileSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { editorPlugin, lists, showWritten, showFile, shownPanel, drawnLines, lineBoxes, cursorAt, tableGrid, tableCells, pickedCells, taskBoxes, taskMarkers, taskCentreDelta, selectionMarks, clearClipboard, clipboardText, codeContent, backButton, landedOn, waitForPath, notification, refreshButton, collectErrors } = require('./editor-ui.cjs');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withHome, withWindow } = require('./shared-app.cjs');

// The header's switch between the rendered page and its source, and the marks the live preview draws.
const previewToggle = (page) => page.getByRole('button', { name: '切换实时预览', exact: true });
const md = (page, cls) => shownPanel(page).locator(`.${cls}`);

// A small solid-colour PNG built byte by byte, so a case has a real picture to load rather than a broken path.
const { deflateSync, crc32 } = require('node:zlib');
const pngOf = (w, h, rgb) => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc(h * (1 + w * 3));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 3);
    for (let x = 0; x < w; x++) { const i = row + 1 + x * 3; raw[i] = rgb[0]; raw[i + 1] = rgb[1]; raw[i + 2] = rgb[2]; }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
};
const loadedPicture = (page) => shownPanel(page).locator('.cm-md-image img').first()
  .evaluate((el) => el.complete && el.naturalWidth > 0 && el.src.startsWith('data:image/png'));

const body = '# Title\n\nSome **bold** text.\n';

test('rendered Markdown links open files and web addresses from prose and table cells', () => withHome('wangcai-editor-preview-links', lists, async ({ home, open }) => {
  const { desktop, page } = await open();
  const errors = [];
  collectErrors(page, errors);
  await desktop.evaluate(({ shell }) => {
    globalThis.opened = [];
    shell.openExternal = async (address) => { globalThis.opened.push(address); };
  });
  const markdown = join(home, 'notes.md'), target = join(home, 'actual # & file.txt');
  writeFileSync(target, 'Linked file\n');
  const source = [
    '# Notes', '', '[Open](actual%20%23%20&amp;%20file.txt "File")', '',
    '[Site](< https://site.invalid >) and https://prose.invalid', '',
    '(https://en.wikipedia.org/wiki/Balance_(ability)).', '',
    '| Link |', '| --- |', '| **[Read][file]** |', '| **https://table.invalid** |', '', 'spacer\n\n'.repeat(10000),
    '[file]: <actual%20%23%20&#38;%20file.txt>', '',
  ].join('\n');
  await showWritten(page, markdown, source, 'Notes');
  const panel = shownPanel(page);
  for (const name of ['Site', 'https://prose.invalid', 'https://table.invalid', 'https://en.wikipedia.org/wiki/Balance_(ability)']) {
    await panel.getByRole('link', { name, exact: true }).click();
  }
  await until(async () => (await desktop.evaluate(() => globalThis.opened)).length === 4);
  assert.deepEqual(await desktop.evaluate(() => globalThis.opened), ['https://site.invalid/', 'https://prose.invalid/', 'https://table.invalid/', 'https://en.wikipedia.org/wiki/Balance_(ability)']);
  await panel.getByRole('link', { name: 'Open', exact: true }).click();
  await landedOn(page, target, 'Linked file');
  await backButton(page).click();
  await tableGrid(panel).getByRole('link', { name: 'Read', exact: true }).click();
  await landedOn(page, target, 'Linked file');
  assert.deepEqual(errors, []);
}));

test('rendered Markdown links with line fragments open the target at that line', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-link-line', lists, async ({ home, page, errors }) => {
  const markdown = join(home, 'notes.md');
  const target = join(home, 'code.txt');
  writeFileSync(target, 'first line\nsecond line\nthird line\n');
  const source = '# Notes\n\n[one](./code.txt#L3)\n\n[range](./code.txt#L2-L3)\n\ntail\n';
  await showWritten(page, markdown, source, 'tail');
  const panel = shownPanel(page);
  await md(page, 'cm-md-link').filter({ hasText: 'one' }).click();
  await landedOn(page, target, 'third line');
  await backButton(page).click();
  await waitForPath(panel, markdown);
  await md(page, 'cm-md-link').filter({ hasText: 'range' }).click();
  await landedOn(page, target, 'second line');
  assert.deepEqual(errors, []);
}));

test('rendered links respect empty targets, reference labels, and body definitions', () => withWindow('wangcai-editor-link-definitions', lists, async ({ home, page }) => {
  const markdown = join(home, 'notes.md');
  const source = [
    '---', '[Body]: wrong.txt', '---', '', '# Notes', '',
    '[Inline]()', '', '[Empty]', '', '[Body]', '', '[Space][a b]', '', '[Case][straße]', '', '[Collapsed][]', '',
    '[Inline]: wrong.txt', '[Empty]: <>', '[Empty]: wrong.txt', '[Body]: right.txt',
    '[a\u00a0b]: wrong.txt', '[a b]: right.txt', '[STRASSE]: right.txt', '[Collapsed]: right.txt',
  ].join('\n');
  await showWritten(page, markdown, source, 'Notes');
  const panel = shownPanel(page);
  for (const name of ['Body', 'Space', 'Case', 'Collapsed']) {
    assert.equal(await panel.getByRole('link', { name, exact: true }).getAttribute('href'), 'right.txt');
  }
  for (const name of ['Inline', 'Empty']) assert.equal(await panel.getByRole('link', { name, exact: true }).count(), 0);
}));

test('a markdown file opens rendered, and the caret line keeps its syntax', { timeout: 120000 }, () => withWindow('wangcai-editor-preview', lists, async ({ home, page, errors }) => {
  const file = join(home, 'preview.md');
  await showWritten(page, file, body, 'Title');
  await previewToggle(page).waitFor();
  await until(async () => (await md(page, 'cm-md-h1').count()) > 0);
  assert.ok(await md(page, 'cm-md-bold').count() > 0);
  // The caret rests on the title, so the bold line below it reads clean, without its marks.
  await lineBoxes(shownPanel(page)).nth(0).click();
  await until(async () => (await drawnLines(page))[2] === 'Some bold text.');
  // The caret onto the bold line brings its marks back, the line being edited reading as text.
  await lineBoxes(shownPanel(page)).nth(2).click();
  await until(async () => (await drawnLines(page))[2] === 'Some **bold** text.');
  assert.deepEqual(errors, []);
}));

test('Obsidian callouts render with typed styling, titles and hidden quote markers', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-callouts', lists, async ({ home, page, errors }) => {
  const file = join(home, 'callouts.md');
  const source = [
    '# Callouts',
    '',
    '> [!NOTE]',
    '> Callout body **bold**.',
    '',
    '> [!WARNING] Careful title',
    '> Warning body',
    '',
    '> [!TIP]- Folded',
    '> Folded body',
    '',
    '> [!todo]+',
    '> Todo body',
    '',
    '> [!custom-type] Custom title',
    '> Custom body',
    '',
    '> [!constructor] Constructor title',
    '> Constructor body',
    '',
    '> [!NOTE] Outer with quote',
    '> outer quote body',
    '> > Nested quote body',
    '',
    '> [!WARNING] Outer callout',
    '> > [!TIP] Inner callout',
    '> > inner callout body',
    '',
    '- > [!TIP] List callout',
    '  > List body',
    '',
    '> [!WARNING] Outer list callout',
    '> outer list body',
    '> - > [!TIP] Inner list callout',
    '',
    '> Normal quote',
    '',
    'tail',
  ].join('\n');
  await showWritten(page, file, source, 'tail');
  const panel = shownPanel(page);
  await lineBoxes(panel).filter({ hasText: /^tail$/ }).click();
  await until(async () => (await md(page, 'cm-md-callout').count()) > 0);
  assert.equal(await md(page, 'cm-md-callout').count(), 22);
  for (const type of ['note', 'warning', 'tip', 'todo']) {
    assert.ok(await md(page, `cm-md-callout-${type}`).count() > 0, type);
  }
  assert.equal(await md(page, 'cm-md-callout-last').count(), await md(page, 'cm-md-callout-first').count());
  assert.deepEqual(await md(page, 'cm-md-callout-head').evaluateAll((lines) => lines.map((line) => line.innerText.replace(/\s+/g, ' ').trim())),
    ['Note', 'Careful title', 'Folded', 'Todo', 'Custom title', 'Constructor title', 'Outer with quote', 'Outer callout', 'Inner callout', '• List callout', 'Outer list callout', '• Inner list callout']);
  const innerListCalloutClass = await md(page, 'cm-md-callout-head').filter({ hasText: 'Inner list callout' }).getAttribute('class');
  assert.ok(innerListCalloutClass.includes('cm-md-callout-tip') && !innerListCalloutClass.includes('cm-md-callout-warning'));
  const outerListLast = await lineBoxes(panel).filter({ hasText: 'outer list body' }).getAttribute('class');
  assert.ok(outerListLast.includes('cm-md-callout-last'));
  const outerQuoteLast = await lineBoxes(panel).filter({ hasText: 'outer quote body' }).getAttribute('class');
  assert.ok(outerQuoteLast.includes('cm-md-callout-last'));
  const outerNestedHeader = await md(page, 'cm-md-callout-head').filter({ hasText: /^Outer callout$/ }).getAttribute('class');
  assert.ok(outerNestedHeader.includes('cm-md-callout-first') && outerNestedHeader.includes('cm-md-callout-last'));
  assert.ok(await md(page, 'cm-md-callout-note').filter({ hasText: 'Constructor title' }).locator('.cm-md-callout-heading svg').count() === 1);
  assert.equal(await panel.locator('[class*="cm-md-callout-function"]').count(), 0);
  const nestedQuote = lineBoxes(panel).filter({ hasText: 'Nested quote body' });
  const nestedQuoteClass = await nestedQuote.getAttribute('class');
  assert.ok(nestedQuoteClass.includes('cm-md-quote') && !nestedQuoteClass.includes('cm-md-callout'));
  const innerCallout = md(page, 'cm-md-callout-head').filter({ hasText: 'Inner callout' });
  const innerCalloutClass = await innerCallout.getAttribute('class');
  assert.ok(innerCalloutClass.includes('cm-md-callout-tip') && !innerCalloutClass.includes('cm-md-callout-warning'));
  const calloutText = await md(page, 'cm-md-callout').evaluateAll((lines) => lines.map((line) => line.innerText));
  assert.ok(calloutText.some((text) => text.includes('Callout body bold.')));
  assert.ok(calloutText.some((text) => text.includes('Warning body')));
  assert.ok(calloutText.some((text) => text.includes('Folded body')));
  assert.ok(calloutText.some((text) => text.includes('Todo body')));
  assert.ok(calloutText.some((text) => text.includes('Custom body')));
  assert.ok(calloutText.some((text) => text.includes('List body')));
  assert.ok(calloutText.some((text) => text.includes('outer list body')));
  assert.ok(calloutText.every((text) => !text.includes('[!') && !text.includes('>')));
  assert.ok(await md(page, 'cm-md-callout-note').filter({ hasText: 'Custom title' }).count() === 1);
  assert.ok(await md(page, 'cm-md-bold').count() > 0);
  assert.deepEqual(await md(page, 'cm-md-quote').evaluateAll((lines) => lines.map((line) => line.innerText)), ['Nested quote body', 'Normal quote']);
  await lineBoxes(panel).nth(3).click();
  await until(async () => (await lineBoxes(panel).nth(3).innerText()).includes('> Callout body'));
  assert.deepEqual(errors, []);
}));

test('Enter continues Markdown lists in the preview and the source view', { timeout: 120000 }, () => withWindow('wangcai-editor-list-enter', lists, async ({ home, page, errors }) => {
  const file = join(home, 'lists.md');
  await showWritten(page, file, '# Tasks\n\n- first item\n- [x] completed task\n- [/] in progress\n\n```yaml\n- name: sample\n```\n', 'first item');
  await md(page, 'cm-md-bullet').waitFor();
  const lines = lineBoxes(shownPanel(page));
  for (const [line, text, next] of [
    ['first item', 'next item', '- next item'],
    ['completed task', 'next task', '- [ ] next task'],
    ['in progress', 'later task', '- [ ] later task'],
  ]) {
    await lines.filter({ hasText: line }).click();
    await page.keyboard.press('A');
    await page.keyboard.press('Enter');
    await page.keyboard.type(text);
    await page.keyboard.press('Escape');
    await until(() => readFileSync(file, 'utf8').includes(`\n${next}\n`));
    if (line === 'first item') await previewToggle(page).click();
  }
  await lines.filter({ hasText: 'name: sample' }).click();
  await page.keyboard.press('A');
  await page.keyboard.type('x');
  await page.keyboard.press('Enter');
  await page.keyboard.type('  target: dev');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8').includes('- name: samplex\n  target: dev\n'));
  assert.deepEqual(errors, []);
}));

test('Tab and Shift-Tab move a Markdown list item in and out while inserting', { timeout: 120000 }, () => withWindow('wangcai-editor-list-indent', lists, async ({ home, page, errors }) => {
  const file = join(home, 'indent.md');
  const body = '- first item\n- second item\n\ntext\n\n```yaml\n- name: sample\n```\n';
  await showWritten(page, file, body, 'first item');
  await md(page, 'cm-md-bullet').waitFor();
  const lines = lineBoxes(shownPanel(page));
  await lines.filter({ hasText: 'second item' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Tab');
  await until(() => readFileSync(file, 'utf8') === '- first item\n  - second item\n\ntext\n\n```yaml\n- name: sample\n```\n');
  await page.keyboard.press('Shift+Tab');
  await until(() => readFileSync(file, 'utf8') === body);
  // What is no list item still takes Tab as two spaces at the caret and Shift-Tab as nothing.
  for (const [line, typed] of [['text', 'text  \n'], ['name: sample', '- name: sample  \n']]) {
    await lines.filter({ hasText: line }).click();
    await page.keyboard.press('Escape');
    await page.keyboard.press('A');
    await page.keyboard.press('Tab');
    await page.keyboard.press('Shift+Tab');
    await until(() => readFileSync(file, 'utf8').includes(typed));
  }
  // Normal mode is not typing: the item stays where it is.
  await lines.filter({ hasText: 'second item' }).click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  await page.waitForTimeout(200);
  assert.equal(readFileSync(file, 'utf8'), '- first item\n- second item\n\ntext  \n\n```yaml\n- name: sample  \n```\n');
  assert.deepEqual(errors, []);
}));

test('o and O continue Markdown lists, including the first line', { timeout: 120000 }, () => withWindow('wangcai-editor-list-open', lists, async ({ home, page, errors }) => {
  const file = join(home, 'open.md');
  await showWritten(page, file, '# Tasks\n\n- first item\n1. ordered\n- [x] completed task\n', 'first item');
  await md(page, 'cm-md-bullet').waitFor();
  const lines = lineBoxes(shownPanel(page));
  // o opens a continued item below (ordered counts up); O opens one above with the source's marker.
  for (const [line, key, text, next] of [
    ['first item', 'o', 'below', '- below\n'],
    ['first item', 'O', 'above', '- above\n- first item'],
    ['ordered', 'o', 'next', '2. next\n'],
    ['completed task', 'o', 'new task', '- [ ] new task\n'],
  ]) {
    await lines.filter({ hasText: line }).click();
    await page.keyboard.press(key);
    await page.keyboard.type(text);
    await page.keyboard.press('Escape');
    await until(() => readFileSync(file, 'utf8').includes(next));
  }
  // O on the very first line opens before the document start and still continues the marker.
  const first = join(home, 'first.md');
  await showWritten(page, first, '- head\n- tail\n', 'head');
  await md(page, 'cm-md-bullet').waitFor();
  await lineBoxes(shownPanel(page)).filter({ hasText: 'head' }).first().click();
  await page.keyboard.press('0');
  await page.keyboard.press('O');
  await page.keyboard.type('top');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(first, 'utf8').startsWith('- top\n- head\n'));
  assert.deepEqual(errors, []);
}));

test('Enter, o, O and dd renumber only the edited siblings in the file', { timeout: 120000 }, () => withWindow('wangcai-editor-renumber', lists, async ({ home, page, errors }) => {
  const file = join(home, 'numbers.md');
  const nested = '  7) nested\n  7) child\n';
  const tail = '\ntext\n\n0) zero\n9) next\n';
  const source = `9. first\n1. second\n${nested}1. [x] task\n1. last\n${tail}`;
  await showWritten(page, file, source, 'first');
  const lines = lineBoxes(shownPanel(page));
  const saved = text => until(() => readFileSync(file, 'utf8') === text);
  await md(page, 'cm-md-list-number').first().waitFor();
  await lines.filter({ hasText: 'first' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Enter');
  await page.keyboard.type('added');
  await page.keyboard.press('Escape');
  const inserted = `9. first\n10. added\n11. second\n${nested}12. [x] task\n13. last\n${tail}`;
  await saved(inserted);
  await page.keyboard.press('d');
  await page.keyboard.press('d');
  await saved(`9. first\n10. second\n${nested}11. [x] task\n12. last\n${tail}`);
  await page.keyboard.press('u');
  await saved(inserted);
  await previewToggle(page).click();
  await lines.filter({ hasText: 'child' }).click();
  await page.keyboard.press('O');
  await page.keyboard.type('above');
  await page.keyboard.press('Escape');
  await saved(inserted.replace(nested, '  7) nested\n  8) above\n  9) child\n'));
  await page.keyboard.press('o');
  await page.keyboard.type('below');
  await page.keyboard.press('Escape');
  await saved(inserted.replace(nested, '  7) nested\n  8) above\n  9) below\n  10) child\n'));
  assert.deepEqual(errors, []);
}));

test('Tab and Shift-Tab update both levels of a quoted ordered list', { timeout: 120000 }, () => withWindow('wangcai-editor-ordered-indent', lists, async ({ home, page, errors }) => {
  const file = join(home, 'indent.md');
  const source = '> 8. first\n> 9. second\n> 10. third\n';
  await showWritten(page, file, source, 'first');
  await md(page, 'cm-md-list-number').first().waitFor();
  await lineBoxes(shownPanel(page)).filter({ hasText: 'second' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Tab');
  await until(() => readFileSync(file, 'utf8') === '> 8. first\n>   1. second\n> 9. third\n');
  await page.keyboard.press('Shift+Tab');
  await until(() => readFileSync(file, 'utf8') === source);
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('child');
  await page.keyboard.press('Enter');
  await page.keyboard.type('sibling');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8') === '> 8. first\n> 9. second\n>   1. child\n>   2. sibling\n> 10. third\n');
  assert.deepEqual(errors, []);
}));

test('Markdown list edits keep compact quotes and separate numbering after a delimiter change', { timeout: 120000 }, () => withWindow('wangcai-editor-list-compact', lists, async ({ home, page, errors }) => {
  const file = join(home, 'compact.md');
  const source = '>1. head\n>2. next\n>3. tail\n\n3. first\n4. middle\n5. end\n\ntext\n\n1. one\n2. <!-- todo -->\n3. three\n';
  await showWritten(page, file, source, 'head');
  await md(page, 'cm-md-list-number').first().waitFor();
  const lines = lineBoxes(shownPanel(page));
  await lines.filter({ hasText: 'next' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Tab');
  await until(() => readFileSync(file, 'utf8') === source.replace('>2. next\n>3.', '>   1. next\n>2.'));
  await page.keyboard.press('Shift+Tab');
  await until(() => readFileSync(file, 'utf8') === source);
  await page.keyboard.press('Escape');
  await lines.filter({ hasText: 'middle' }).click();
  await page.keyboard.type('0lr)');
  const split = source.replace('4. middle', '4) middle');
  await until(() => readFileSync(file, 'utf8') === split);
  await lines.filter({ hasText: 'todo' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Tab');
  await until(() => readFileSync(file, 'utf8') === split.replace('2. <!--', '  1. <!--').replace('3. three', '2. three'));
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8') === split);
  await page.keyboard.press('O');
  await page.keyboard.type('above');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8') === split.replace('2. <!--', '2. above\n3. <!--').replace('3. three', '4. three'));
  assert.deepEqual(errors, []);
}));

test('Markdown list keys distinguish indented prose, a reference definition and closed HTML', { timeout: 120000 }, () => withWindow('wangcai-editor-list-context', lists, async ({ home, page, errors }) => {
  const file = join(home, 'context.md');
  const source = 'plain\n    1. literal\n    2. example\n\n[ref]: /doc\n10. first\n11. <!-- note -->\n12. last\n\nx\n\n1. <pre>final</pre>\n';
  await showWritten(page, file, source, 'plain');
  await md(page, 'cm-md-list-number').first().waitFor();
  const lines = lineBoxes(shownPanel(page));
  await lines.filter({ hasText: 'first' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Enter');
  await page.keyboard.type('second');
  await page.keyboard.press('Escape');
  const inserted = source.replace('11. <!--', '11. second\n12. <!--').replace('12. last', '13. last');
  await until(() => readFileSync(file, 'utf8') === inserted);
  await lines.filter({ hasText: 'note' }).click();
  await page.keyboard.press('o');
  await page.keyboard.type('after');
  await page.keyboard.press('Escape');
  const after = inserted.replace('13. last', '13. after\n14. last');
  await until(() => readFileSync(file, 'utf8') === after);
  await lines.filter({ hasText: /^x$/ }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Escape');
  const joined = after.replace('\nx\n', '\n\n').replace('1. <pre>', '15. <pre>');
  await until(() => readFileSync(file, 'utf8') === joined);
  await lines.filter({ hasText: 'final' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Enter');
  await page.keyboard.type('done');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8') === joined + '16. done\n');
  await lines.filter({ hasText: 'example' }).click();
  await page.keyboard.press('A');
  await page.keyboard.type('s');
  await page.keyboard.press('Enter');
  await page.keyboard.type('continued');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8').includes('continued'));
  assert.match(readFileSync(file, 'utf8'), /examples\n *continued\n/);
  assert.deepEqual(errors, []);
}));

test('pasted Markdown lists skip literal blocks and continue across quotes and wrapped lines', { timeout: 120000 }, () => withWindow('wangcai-editor-list-blocks', lists, async ({ home, page, errors }) => {
  const file = join(home, 'blocks.md');
  const source = [
    '---', 'example: |', '  1. plain', '  9. plain', '---', '',
    '<pre>', '1. literal', '9. literal', '</pre>', '',
    '<!DOCTYPE', '1. literal', '9. literal', '>', '',
    '<data id="a>b">', '1. literal', '9. literal', '</data>', '',
    '```some code```', '', '> 9) quoted', 'unmarked wrap', '    2025. example', '> 9) again', '',
    '- > ~~~', '  > 1. demo', '  > 9. literal', '  > ~~~',
    '- - ~~~', '    1. demo', '    9. literal', '    ~~~', '- done', '',
    '1.     ~~~', '  1. child A', '  1. child B', '2. end', '',
    '~~~', '1. literal', '9. literal', '  ~~~', '',
    '1. parent', '  > 1. child', '> 8. outside', '> 9. next', '',
    'Paragraph', '1.', '    continued', '2022. release', '2024. update',
    '1. first', 'wrapped', '<br>', '1. second', '  > note', '1. third',
    '  ~~~', '  > 1. code', '  > 9. code', '  ~~~', '1. last', '',
  ].join('\n');
  await showWritten(page, file, '# End\n', 'End');
  await md(page, 'cm-md-h1').first().waitFor();
  await lineBoxes(shownPanel(page)).first().click();
  await page.keyboard.press('I');
  await page.evaluate(text => navigator.clipboard.writeText(text), source);
  await page.keyboard.press('Meta+v');
  await page.keyboard.press('Escape');
  const pasted = source.replace('9) again', '10) again').replace('1. child B', '2. child B')
    .replace('1. second', '2. second').replace('1. third', '3. third').replace('1. last', '4. last');
  await until(() => readFileSync(file, 'utf8') === pasted + '# End\n');
  await lineBoxes(shownPanel(page)).filter({ hasText: 'first' }).click();
  await page.keyboard.press('O');
  await page.keyboard.type('added');
  await page.keyboard.press('Escape');
  const edited = pasted.replace('1. first', '1. added\n2. first').replace('2. second', '3. second')
    .replace('3. third', '4. third').replace('4. last', '5. last');
  await until(() => readFileSync(file, 'utf8') === edited + '# End\n');
  await lineBoxes(shownPanel(page)).filter({ hasText: '2024. update' }).click();
  await page.keyboard.press('A');
  await page.keyboard.type('x');
  await page.keyboard.press('Enter');
  await page.keyboard.type('continued');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8') === edited.replace('update', 'updatex\ncontinued') + '# End\n');
  assert.deepEqual(errors, []);
}));

test('vim paste keeps its text without gaining a Markdown list marker', { timeout: 120000 }, () => withWindow('wangcai-editor-list-paste', lists, async ({ home, page, errors }) => {
  const file = join(home, 'paste.md');
  await showWritten(page, file, '- head\n\ntail\n', 'head');
  await lineBoxes(shownPanel(page)).filter({ hasText: 'head' }).first().click();
  await page.keyboard.press('j');
  await page.keyboard.press('y');
  await page.keyboard.press('y');
  await page.keyboard.press('g');
  await page.keyboard.press('g');
  await page.keyboard.press('P');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(file, 'utf8') === '\n- head\n\ntail\n');
  assert.deepEqual(errors, []);
}));

test('vim macro replay continues a Markdown list and leaves an empty-line paste unmarked', { timeout: 120000 }, () => withWindow('wangcai-editor-list-macro', lists, async ({ home, page, errors }) => {
  const press = async (...keys) => { for (const key of keys) await page.keyboard.press(key); };
  // A replayed o continues the marker even after an operator edit cleared the last recorded action.
  const file = join(home, 'macro.md');
  await showWritten(page, file, '- head\n- tail\n', 'head');
  await md(page, 'cm-md-bullet').waitFor();
  await lineBoxes(shownPanel(page)).filter({ hasText: 'head' }).first().click();
  await press('Escape', 'q', 'b', 'o');
  await page.keyboard.type('X');
  await press('Escape', 'q');
  await until(() => readFileSync(file, 'utf8') === '- head\n- X\n- tail\n');
  await press('g', 'g', 'x', 'u', 'g', 'g', '@', 'b');
  await until(() => readFileSync(file, 'utf8') === '- head\n- X\n- X\n- tail\n');
  // A replayed P of an empty line gains no marker even though O was the last recorded action.
  const paste = join(home, 'paste.md');
  await showWritten(page, paste, '- head\n\n- tail\n', 'head');
  await md(page, 'cm-md-bullet').waitFor();
  await lineBoxes(shownPanel(page)).filter({ hasText: 'head' }).first().click();
  await press('Escape', 'j', 'y', 'y', 'q', 'a', 'g', 'g', 'P', 'q');
  await until(() => readFileSync(paste, 'utf8') === '\n- head\n\n- tail\n');
  await press('u');
  await until(() => readFileSync(paste, 'utf8') === '- head\n\n- tail\n');
  await press('g', 'g', 'O', 'Escape');
  await until(() => readFileSync(paste, 'utf8') === '- \n- head\n\n- tail\n');
  await press('u');
  await until(() => readFileSync(paste, 'utf8') === '- head\n\n- tail\n');
  await press('g', 'g', '@', 'a');
  await until(() => readFileSync(paste, 'utf8') === '\n- head\n\n- tail\n');
  assert.deepEqual(errors, []);
}));

test('a bold run closed against a CJK letter still renders, its stars hidden', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-cjk-bold', lists, async ({ home, page, errors }) => {
  const file = join(home, 'cjk.md');
  const line = '**1885 年《伦敦之后》**第一次系统写;**1912 年《猩红瘟疫》**把镜头移开。';
  await showWritten(page, file, `# Title\n\n${line}\n`, 'Title');
  await until(async () => (await md(page, 'cm-md-bold').count()) >= 2);
  // The caret rests on the title, so the CJK line reads clean: both runs closed even though a CJK letter follows each.
  await until(async () => (await drawnLines(page))[2] === '1885 年《伦敦之后》第一次系统写;1912 年《猩红瘟疫》把镜头移开。');
  assert.deepEqual(errors, []);
}));

test('the toggle swaps the rendered page for its source and back', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-toggle', lists, async ({ home, page, errors }) => {
  const file = join(home, 'toggle.md');
  await showWritten(page, file, body, 'Title');
  await until(async () => (await md(page, 'cm-md-bold').count()) > 0);
  assert.equal(await previewToggle(page).getAttribute('aria-pressed'), 'true');
  await previewToggle(page).click();
  // Source: the preview marks are gone and the raw syntax shows on every line.
  await until(async () => (await md(page, 'cm-md-bold').count()) === 0);
  assert.ok((await drawnLines(page)).some((l) => l.includes('**bold**')));
  assert.equal(await previewToggle(page).getAttribute('aria-pressed'), 'false');
  await previewToggle(page).click();
  await until(async () => (await md(page, 'cm-md-bold').count()) > 0);
  assert.equal(await previewToggle(page).getAttribute('aria-pressed'), 'true');
  assert.deepEqual(errors, []);
}));

test('a task checkbox ticks the task over in the file', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-task', lists, async ({ home, page, errors }) => {
  const file = join(home, 'task.md');
  await showWritten(page, file, '-   [ ]   a task\n\nplain\n', 'a task');
  // The caret leaves the task line so its checkbox is drawn, then the checkbox is clicked.
  await lineBoxes(shownPanel(page)).nth(2).click();
  await until(async () => (await taskBoxes(shownPanel(page)).count()) > 0);
  await taskBoxes(shownPanel(page)).click();
  await until(() => readFileSync(file, 'utf8').startsWith('-   [x]   a task'));
  assert.deepEqual(errors, []);
}));

test('a task checkbox answers the keyboard, shows a focus ring and falls back under high contrast', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-task-a11y', lists, async ({ home, page, errors }) => {
  const file = join(home, 'taska11y.md');
  await showWritten(page, file, '- [ ] a task\n\nplain\n', 'a task');
  await lineBoxes(shownPanel(page)).nth(2).click();
  await until(async () => (await taskBoxes(shownPanel(page)).count()) > 0);
  const box = taskBoxes(shownPanel(page)).first();
  await box.evaluate((el) => el.focus());
  await page.keyboard.press('Space');
  await until(() => readFileSync(file, 'utf8').startsWith('- [x] a task'));
  const ring = await box.evaluate((el) => { el.focus(); return { visible: el.matches(':focus-visible'), outline: getComputedStyle(el).outlineWidth }; });
  assert.ok(ring.visible, 'the focused checkbox shows no focus ring');
  assert.equal(ring.outline, '2px');
  await page.emulateMedia({ forcedColors: 'active' });
  assert.equal(await box.evaluate((el) => getComputedStyle(el).appearance), 'auto');
  assert.deepEqual(errors, []);
}));

const listTextLeft = (line, text) => line.evaluate((el, text) => {
  const source = el.lastChild;
  const offset = source.textContent.indexOf(text);
  const range = document.createRange();
  range.setStart(source, offset);
  range.setEnd(source, offset + 1);
  return range.getBoundingClientRect().left;
}, text);

// The number's box is trimmed to its digits' cap height, so the middle of that box is where the digits are drawn; the
// text's x-height centre is half the ink height of an x above the line's baseline.
const numberCentreDelta = (scope) => scope.evaluate((el) => {
  const number = el.querySelector('.cm-md-list-number');
  const box = number.getBoundingClientRect();
  const line = number.closest('.cm-line');
  const style = getComputedStyle(line);
  const paint = document.createElement('canvas').getContext('2d');
  paint.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const xHeight = paint.measureText('x').actualBoundingBoxAscent;
  const probe = document.createElement('span');
  probe.style.cssText = 'display:inline-block;width:0;height:0;vertical-align:baseline';
  line.appendChild(probe);
  const baseline = probe.getBoundingClientRect().bottom;
  probe.remove();
  return Math.abs((box.y + box.height / 2) - (baseline - xHeight / 2));
});

test('unordered list dots and task checkboxes share a marker column', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-task-align', lists, async ({ home, page, errors }) => {
  const file = join(home, 'taskalign.md');
  await showWritten(page, file, '# T\n\n-   [x] 视图\n- [ ]   item2\n-   item3\n    wide continuation\n    -    [ ] child task\n    *    child item\n\n+ another item\n  continued text\n', 'T');
  const panel = shownPanel(page);
  const lines = lineBoxes(panel);
  await lines.first().click();
  const delta = await taskCentreDelta(panel);
  // The chosen baseline offset leaves the box under a pixel off the centreline; a whole pixel still catches a real misplacement.
  assert.ok(delta <= 1, `checkbox off the text centreline by ${delta}px`);
  const row = text => lines.filter({ hasText: text });
  const markerCenter = (text, selector) => row(text).locator(selector).evaluate(el => {
    const { x, width } = el.getBoundingClientRect();
    return x + width / 2;
  });
  for (const [task, bullet] of [['视图', 'item3'], ['item2', 'another item'], ['child task', 'child item']]) {
    assert.equal(await markerCenter(task, '.cm-md-task'), await markerCenter(bullet, '.cm-md-bullet'));
    assert.equal(await listTextLeft(row(task), task), await listTextLeft(row(bullet), bullet));
  }
  for (const [first, rest] of [['another item', 'continued text'], ['item3', 'wide continuation']]) {
    const continuation = await listTextLeft(row(rest), rest);
    const textLeft = await listTextLeft(row(first), first);
    assert.ok(Math.abs(continuation - textLeft) < 0.1, `continuation of "${first}" starts at ${continuation} instead of ${textLeft}`);
  }
  const dots = panel.locator('.cm-md-bullet');
  assert.deepEqual(await dots.allTextContents(), ['•', '•', '•']);
  const rgb = await dots.first().evaluate(el => {
    const paint = document.createElement('canvas').getContext('2d');
    paint.fillStyle = getComputedStyle(el).color;
    paint.fillRect(0, 0, 1, 1);
    return Array.from(paint.getImageData(0, 0, 1, 1).data.slice(0, 3));
  });
  assert.deepEqual(rgb, [rgb[0], rgb[0], rgb[0]]);
  const bulletLine = lines.filter({ hasText: 'item3' });
  await bulletLine.locator('.cm-md-bullet').click();
  await until(async () => (await bulletLine.innerText()).trim() === '-   item3');
  assert.deepEqual(errors, []);
}));

test('task checkboxes read in the bullet’s colour, drawn and in the source', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-task-colour', lists, async ({ home, page, errors }) => {
  const file = join(home, 'taskcolour.md');
  await showWritten(page, file, '# T\n\n- bullet\n- [ ] open\n- [x] done\n\ntail\n', 'T');
  const panel = shownPanel(page);
  const lines = lineBoxes(panel);
  await lines.filter({ hasText: 'tail' }).first().click();
  const boxes = taskBoxes(panel);
  await until(async () => (await boxes.count()) === 2);
  const bullet = await panel.locator('.cm-md-bullet').first().evaluate(el => getComputedStyle(el).color);
  assert.equal(await boxes.nth(0).evaluate(el => getComputedStyle(el).borderTopColor), bullet);
  assert.equal(await boxes.nth(1).evaluate(el => getComputedStyle(el).backgroundColor), bullet);
  // Hovering a box only lifts its border to the colour of the text beside it.
  await boxes.nth(0).hover();
  assert.equal(await boxes.nth(0).evaluate(el => getComputedStyle(el).borderTopColor),
    await codeContent(panel).evaluate(el => getComputedStyle(el).color));
  // The marker a caret line keeps in the source reads the same.
  await lines.filter({ hasText: 'done' }).first().click();
  await until(async () => (await taskMarkers(panel).count()) === 1);
  assert.equal(await taskMarkers(panel).first().evaluate(el => getComputedStyle(el).color), bullet);
  assert.deepEqual(errors, []);
}));

test('alternative task statuses draw their own boxes and toggle like Obsidian', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-task-status', lists, async ({ home, page, errors }) => {
  const file = join(home, 'statuses.md');
  await showWritten(page, file, '# T\n\n- bullet\n- [ ] open\n- [x] done\n- [/] progress\n- [-] cancelled\n  - [ ] nested\n- [>] forwarded\n- [?] question\n- [i] info\n- [q] unknown\n- [ ]\n\n1. [I] ordered idea\n\ntail\n', 'T');
  const panel = shownPanel(page);
  const lines = lineBoxes(panel);
  await lines.filter({ hasText: 'tail' }).first().click();
  const boxes = taskBoxes(panel);
  await until(async () => (await boxes.count()) === 11);
  // [ ] and [x] stay a checkbox; every other status is a box of its own that carries its character.
  assert.deepEqual(await boxes.evaluateAll((els) => els.map((el) => el instanceof HTMLInputElement ? (el.checked ? 'x' : ' ') : el.dataset.task)),
    [' ', 'x', '/', '-', ' ', '>', '?', 'i', 'q', ' ', 'I']);
  const status = (char) => panel.locator(`.cm-md-task[data-task="${char}"]`);
  const token = (name) => codeContent(panel).evaluate((el, name) => getComputedStyle(el).getPropertyValue(name).trim(), name);
  const bullet = await panel.locator('.cm-md-bullet').first().evaluate(el => getComputedStyle(el).color);
  // A boxed status fills with its colour under a glyph of its own, an icon status is masked into one, and a character
  // no theme knows stays grey.
  assert.equal(await status('?').evaluate(el => getComputedStyle(el).getPropertyValue('--status').trim()), await token('--wc-yellow'));
  assert.match(await status('?').evaluate(el => getComputedStyle(el, '::before').maskImage), /^url\(/);
  assert.match(await status('>').evaluate(el => getComputedStyle(el).maskImage), /^url\(/);
  assert.equal(await status('>').evaluate(el => getComputedStyle(el).color), 'rgba(0, 0, 0, 0)');
  assert.equal(await status('q').evaluate(el => getComputedStyle(el).borderTopColor), bullet);
  // Every status box is the size of the checkbox beside it.
  const sizes = await boxes.evaluateAll((els) => els.map((el) => { const { width, height } = el.getBoundingClientRect(); return `${width}x${height}`; }));
  assert.equal(new Set(sizes).size, 1, `boxes differ in size: ${[...new Set(sizes)].join(', ')}`);
  // No status is drawn in the theme's blue: in progress and information stay in the marker's grey.
  assert.equal(await status('i').evaluate(el => getComputedStyle(el).getPropertyValue('--status').trim()), await token('--list-marker'));
  assert.ok((await status('/').evaluate(el => getComputedStyle(el).backgroundImage)).includes(bullet));
  // A cancelled item is dimmed and struck through, the item nested in it with it; nothing else is.
  const cancelled = await lines.evaluateAll((els) => els.filter((el) => el.classList.contains('cm-md-task-cancelled')).map((el) => el.textContent.trim()));
  assert.deepEqual(cancelled, ['-cancelled', 'nested']);
  assert.equal(await lines.filter({ hasText: 'cancelled' }).first().evaluate(el => getComputedStyle(el).textDecorationLine), 'line-through');
  // An ordered item that is a task keeps no number.
  assert.equal(await lines.filter({ hasText: 'ordered idea' }).locator('.cm-md-list-number').count(), 0);
  // A click completes an open task and clears any other status.
  await status('/').click();
  await until(() => readFileSync(file, 'utf8').includes('- [ ] progress'));
  await boxes.nth(0).click();
  await until(() => readFileSync(file, 'utf8').includes('- [x] open'));
  await boxes.nth(0).click();
  await until(() => readFileSync(file, 'utf8').includes('- [ ] open'));
  // The marker a caret line keeps in the source reads as a marker, whatever its status.
  await lines.filter({ hasText: 'question' }).first().click();
  const raw = panel.locator('.cm-content span').filter({ hasText: /^\[.\]$/ });
  await until(async () => (await raw.count()) === 1);
  assert.equal(await raw.first().evaluate(el => getComputedStyle(el).color), bullet);
  assert.deepEqual(errors, []);
}));

test('every rendered block starts where the line number gutter ends, and each number sits on the foot of its line’s first text', { timeout: 240000 }, async () => {
  // A code font larger than the prose makes the number rise to the text rather than drop to it, and a larger prose
  // font shows whether the rule's row and the gutter follow the font.
  for (const [name, config] of [['default', undefined], ['large-code', { fontSizes: { markdown: { size: 12, codeSize: 16 } } }], ['large-text', { fontSizes: { markdown: { size: 14 } } }]]) {
    const tabs = config ? lists.tabs.map((id) => id === editorPlugin ? { id, config } : id) : lists.tabs;
    await withWindow(`wangcai-editor-preview-gutter-${name}`, { ...lists, tabs }, async ({ home, page, errors }) => {
      writeFileSync(join(home, 'tall.png'), pngOf(24, 64, [214, 66, 112]));
      const file = join(home, 'blocks.md');
      const source = '---\ntitle: look\n---\n\n# Title\n\n## A section heading long enough to wrap onto a second line in a pane this narrow\n\nA paragraph.\n\n> a quote\n\n```ts\nconst x = 1;\n```\n\n| a |\n| - |\n| 1 |\n\n- bullet\n\n![tall](./tall.png)\n\n---\n\ntail\n';
      await showWritten(page, file, source, 'tail');
      const panel = shownPanel(page);
      // Opening the file leaves the caret at its start, inside the frontmatter, which keeps the block from drawing.
      await lineBoxes(panel).filter({ hasText: 'tail' }).click();
      await until(async () => (await panel.locator('.cm-md-frontmatter').count()) === 1);
      await until(async () => (await panel.locator('.cm-md-table').count()) === 1);
      await until(async () => (await panel.locator('.cm-md-image img').count()) === 1 && loadedPicture(page), { timeout: 30000 });
      const { gutter, drawn, blocks, gaps, rule, divider, content, row, plain, code, quote, fonts } = await panel.evaluate((el) => {
        const paint = document.createElement('canvas').getContext('2d');
        // The baseline of what a node draws: the foot of its box less the descent of the font it is set in.
        const baseline = (node) => {
          const range = document.createRange();
          if (node.nodeType === Node.ELEMENT_NODE) range.selectNodeContents(node);
          else { range.setStart(node, 0); range.setEnd(node, 1); }
          const box = range.getBoundingClientRect();
          if (!box.height) return undefined;
          const style = getComputedStyle(node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement);
          paint.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
          return box.bottom - paint.measureText('0').fontBoundingBoxDescent;
        };
        // Where a number belongs: on the baseline of the first text the line draws, or on the foot of the picture the
        // preview drew when the line holds nothing else.
        const foot = (line) => {
          const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            const at = baseline(text);
            if (at !== undefined) return at;
          }
          const picture = line.querySelector('.cm-md-image img');
          return picture ? picture.getBoundingClientRect().bottom : undefined;
        };
        const numbers = [...el.querySelectorAll('.cm-lineNumbers .cm-gutterElement')];
        // A number is laid out on its line and then shifted onto the foot of the line's text, so the two are matched
        // where they are laid out.
        const ownOf = (line) => numbers.find((number) => Math.abs(number.offsetTop - line.offsetTop) <= 1 && Math.abs(number.offsetHeight - line.offsetHeight) <= 1);
        const rows = [...el.querySelectorAll('.cm-content > .cm-line')];
        const drawn = rows.map((line) => {
          const box = line.getBoundingClientRect();
          const own = ownOf(line);
          const at = foot(line);
          return {
            left: box.left,
            // A number the grid hides is not drawn, and a line with neither text nor a picture has nothing to sit on.
            gap: at !== undefined && own && getComputedStyle(own).visibility !== 'hidden' ? Math.abs(at - baseline(own)) : undefined,
          };
        });
        const padding = (line) => getComputedStyle(line).padding;
        const ruleLine = el.querySelector('.cm-md-rule-line');
        const ink = document.createRange();
        ink.selectNodeContents(ownOf(ruleLine));
        const ruleBox = ruleLine.querySelector('.cm-md-rule').getBoundingClientRect();
        const inkBox = ink.getBoundingClientRect();
        const divider = el.querySelector('.editor-divider');
        return {
          gutter: el.querySelector('.cm-lineNumbers').getBoundingClientRect().right,
          drawn,
          blocks: [...el.querySelectorAll('.cm-md-table, .cm-md-rule, .cm-md-frontmatter')].map((block) => block.getBoundingClientRect().left),
          gaps: drawn.map((line) => line.gap).filter((gap) => gap !== undefined),
          rule: { height: ruleLine.getBoundingClientRect().height, at: (ruleBox.top + ruleBox.bottom) / 2, ink: (inkBox.top + inkBox.bottom) / 2 },
          divider: { left: divider.getBoundingClientRect().left, justify: getComputedStyle(divider).justifyContent },
          content: el.querySelector('.cm-content').getBoundingClientRect().right,
          row: rows.find((line) => line.textContent === 'tail').getBoundingClientRect().height,
          fonts: { gutter: getComputedStyle(el.querySelector('.cm-lineNumbers')).fontSize, code: getComputedStyle(rows.find((line) => line.matches('.cm-md-codeblock'))).fontSize },
          plain: rows.filter((line) => !line.matches('.cm-md-codeblock, .cm-md-quote')).map(padding),
          code: rows.filter((line) => line.matches('.cm-md-codeblock')).map(padding),
          quote: rows.filter((line) => line.matches('.cm-md-quote')).map(padding),
        };
      });
      // The gutter carries the whole margin: no line and no block drawn by the preview reaches into it. The page
      // divider carries the margin on the other side, and draws its line on the edge of the text rather than inside
      // its own box.
      for (const { left } of drawn) assert.ok(Math.abs(left - gutter) < 0.5, `a line starts at ${left} instead of ${gutter}`);
      for (const left of blocks) assert.ok(Math.abs(left - gutter) < 0.5, `a block starts at ${left} instead of ${gutter}`);
      assert.ok(Math.abs(divider.left - content) < 0.5, `the divider starts at ${divider.left} instead of ${content}`);
      assert.equal(divider.justify, 'flex-start', "the divider's line is drawn on the text's edge");
      // The numbers are read at the size of the code, which is the file's own size when none is configured.
      assert.equal(fonts.gutter, fonts.code);
      // A line the preview does not pad as a block of its own keeps no padding of its own either, while a code block
      // and a quote are padded as the blocks they are, which CodeMirror's own line padding would otherwise outrank.
      for (const pad of plain) assert.equal(pad, '0px', `a plain line is padded ${pad}`);
      assert.deepEqual(code, ['6px 12px 4px', '6px 12px']);
      assert.deepEqual(quote, ['0px 0px 0px 8px']);
      // A heading lifts its line, a code block pads it, a heading may wrap, and a picture may stand alone: the number
      // stays on the foot of the line's first text or picture.
      assert.ok(gaps.length >= 10, `only ${gaps.length} numbers were measured`);
      for (const gap of gaps) assert.ok(gap < 1, `a number is ${gap}px off the foot of its line's first text`);
      // The rule takes a row of its own and no more, and its number is level with it.
      assert.ok(Math.abs(rule.height - row) < 0.5, `the rule's row is ${rule.height}px against a plain line's ${row}px`);
      assert.ok(Math.abs(rule.at - rule.ink) < 1, `the rule is at ${rule.at}px and its number's ink centres on ${rule.ink}px`);
      // The numbers are CodeMirror's own, so switching the preview off takes the shifts back rather than leaving the
      // source view's numbers drawn where the rendered blocks had put them.
      await previewToggle(page).click();
      await until(async () => (await panel.locator('.cm-md-image img').count()) === 0);
      const left = await panel.evaluate((el) => [...el.querySelectorAll('.cm-lineNumbers .cm-gutterElement')].map((number) => number.style.transform));
      assert.deepEqual(left.filter(Boolean), []);
      assert.deepEqual(errors, []);
    });
  }
});

test('two spaces nest ordered items, bullets and tasks without moving their source ranges', { timeout: 120000 }, () => withWindow('wangcai-editor-list-nesting', lists, async ({ home, page, errors }) => {
  const file = join(home, 'nested.md');
  const source = '# Lists\n\n10. parent\n  1. child\n    1. **deep**\n    2. [ ] task\n  2. sibling\n    - bullet\n11. last\n';
  await showWritten(page, file, source, 'Lists');
  const panel = shownPanel(page);
  await md(page, 'cm-md-bold').waitFor();
  assert.deepEqual(await md(page, 'cm-md-list-number').allTextContents(), ['10.', '1.', '1.', '2.', '11.']);
  assert.equal(await md(page, 'cm-md-bullet').count(), 1);
  const row = text => lineBoxes(panel).filter({ hasText: text });
  const child = await listTextLeft(row('child'), 'child');
  const sibling = await listTextLeft(row('sibling'), 'sibling');
  const bullet = await listTextLeft(row('bullet'), 'bullet');
  assert.equal(child, sibling);
  assert.ok(bullet > child);
  await taskBoxes(panel).click();
  await until(() => readFileSync(file, 'utf8') === source.replace('[ ]', '[x]'));
  assert.deepEqual(errors, []);
}));

test('ordered list previews show the source numbers even when repeated or changed on disk', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-list-numbers', lists, async ({ home, page, errors }) => {
  const file = join(home, 'ordered.md');
  const source = '# Lists\n\n> 4. first\n>    continuation\n>\n>    7) nested\n>    7) child\n>\n> 1. [ ] task\n> 1. last\n\n0) zero\n09) next\n';
  await showWritten(page, file, source, 'Lists');
  const numbers = md(page, 'cm-md-list-number');
  await until(async () => (await numbers.allTextContents()).join(' ') === '4. 7) 7) 1. 0) 09)');
  const scale = await numbers.first().evaluate(el => parseFloat(getComputedStyle(el).fontSize) /
    parseFloat(getComputedStyle(el.closest('.cm-line')).fontSize));
  assert.ok(Math.abs(scale - 0.85) < 0.01, `number scale is ${scale}`);
  const lines = lineBoxes(shownPanel(page));
  await numbers.filter({ hasText: /^1\.$/ }).click();
  await until(async () => (await lines.filter({ hasText: '1. last' }).count()) === 1);
  await lines.first().click();
  writeFileSync(file, source.replace('> 4. first', '> 9. first'));
  await until(async () => (await numbers.allTextContents()).join(' ') === '9. 7) 7) 1. 0) 09)');
  assert.equal(readFileSync(file, 'utf8'), source.replace('> 4. first', '> 9. first'));
  assert.deepEqual(errors, []);
}));

test('ordered list numbers take the bullet’s colour, column and line', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-list-number-style', lists, async ({ home, page, errors }) => {
  const file = join(home, 'orderedstyle.md');
  await showWritten(page, file, '# Lists\n\n- dot\n1. one\n10. ten\n\ntail\n', 'Lists');
  const panel = shownPanel(page);
  const lines = lineBoxes(panel);
  await lines.filter({ hasText: 'tail' }).first().click();
  const numbers = panel.locator('.cm-md-list-number');
  await until(async () => (await numbers.allTextContents()).join(' ') === '1. 10.');
  assert.equal(await numbers.first().evaluate(el => getComputedStyle(el).color),
    await panel.locator('.cm-md-bullet').first().evaluate(el => getComputedStyle(el).color));
  // A single digit and its delimiter take the bullet column. A second digit needs one more character.
  const dot = await listTextLeft(lines.filter({ hasText: 'dot' }), 'dot');
  const one = await listTextLeft(lines.filter({ hasText: 'one' }), 'one');
  const ten = await listTextLeft(lines.filter({ hasText: 'ten' }), 'ten');
  assert.ok(Math.abs(one - dot) < 0.1);
  assert.ok(ten > one);
  const delta = await numberCentreDelta(panel);
  assert.ok(delta <= 0.5, `number off the text's x-height centre by ${delta}px`);
  assert.deepEqual(errors, []);
}));

describe('Markdown code block previews', () => {
  let home, page, errors, windowClosed;
  // withWindow owns teardown until the last selected case finishes.
  const finished = Promise.withResolvers();
  before(async () => {
    const ready = Promise.withResolvers();
    windowClosed = withWindow('wangcai-editor-preview-code', lists, fixture => {
      ready.resolve(fixture);
      return finished.promise;
    });
    ({ home, page, errors } = await Promise.race([ready.promise, windowClosed]));
  });
  afterEach(() => assert.deepEqual(errors.splice(0), []));
  after(() => { finished.resolve(); return windowClosed; });

  test('a fenced code block is drawn as a bordered block', { timeout: 120000 }, async () => {
    const file = join(home, 'code.md');
    await showWritten(page, file, '```ts\nconst x = 1;\n```\n\nafter\n', 'const x');
    await lineBoxes(shownPanel(page)).filter({ hasText: 'after' }).click();
    await until(async () => (await md(page, 'cm-md-codeblock-top').count()) > 0);
    assert.ok(await md(page, 'cm-md-codeblock-bottom').count() > 0);
    assert.ok(await md(page, 'cm-md-codeblock').count() > 0);
    assert.equal(await md(page, 'cm-md-code-lang').innerText(), 'ts');
    assert.ok(await md(page, 'cm-md-code-lang').evaluate((el) => el.closest('.cm-line').classList.contains('cm-md-codeblock-top')));
  });

  test('an indented code block keeps its box', { timeout: 120000 }, async () => {
    const file = join(home, 'indent.md');
    await showWritten(page, file, '    const x = 1;\n    const y = 2;\n\ntail\n', 'tail');
    await lineBoxes(shownPanel(page)).filter({ hasText: 'tail' }).click();
    await until(async () => (await md(page, 'cm-md-codeblock-top').count()) > 0);
    assert.ok(await md(page, 'cm-md-codeblock-bottom').count() > 0);
  });

  test('an unnamed fence hides its first row like the last', { timeout: 120000 }, async () => {
    const file = join(home, 'unnamed.md');
    await showWritten(page, file, '# T\n\n```\nplain\n```\n\ntail\n', 'tail');
    await lineBoxes(shownPanel(page)).filter({ hasText: 'tail' }).click();
    await until(async () => (await md(page, 'cm-md-codeblock-top').count()) > 0);
    assert.equal(await md(page, 'cm-md-code-lang').count(), 0);
    assert.equal(await md(page, 'cm-md-codeblock-lang').count(), 0);
    assert.equal(await md(page, 'cm-md-codeblock-top').innerText(), 'plain');
    assert.equal(await lineBoxes(shownPanel(page)).filter({ hasText: '```' }).count(), 0);
    for (const language of ['js', '']) {
      writeFileSync(file, `# T\n\n\`\`\`${language}\n\n\`\`\`\n\ntail`);
      const row = md(page, language ? 'cm-md-codeblock-start' : 'cm-md-codeblock-top');
      await until(async () => await row.evaluateAll(nodes => nodes.some(el => !el.textContent && el.classList.contains('cm-md-codeblock-bottom'))));
    }
  });

  test('rendered code carries highlight spans over the box', { timeout: 120000 }, async () => {
    const file = join(home, 'codehl.md');
    await showWritten(page, file, '# T\n\n```ts\nconst a = 1;\n```\n\ntail\n', 'tail');
    const keyword = md(page, 'cm-md-codeblock').locator('span').filter({ hasText: /^const$/ });
    await until(async () => (await keyword.count()) > 0);
    const colour = await keyword.first().evaluate((el) => getComputedStyle(el).color);
    const plain = await md(page, 'cm-md-codeblock').first().evaluate((el) => getComputedStyle(el).color);
    assert.notEqual(colour, plain);
    writeFileSync(file, '# T\n\n```ts\nconst answer = 42;');
    await md(page, 'cm-md-codeblock').filter({ hasText: 'const answer = 42;' }).waitFor();
    writeFileSync(file, '# T\n\n> ```js\n> const a = 1;\n> const b = 2;\n> const c = 3;\n> ```');
    await md(page, 'cm-md-codeblock-bottom').filter({ hasText: 'const c = 3;' }).waitFor();
    assert.deepEqual(await keyword.allTextContents(), ['const', 'const', 'const']);
    const samples = [
      ['js', 'const word = "works";', /^"works"$/],
      ['sql', 'SELECT 42;', /^SELECT$/],
      ['xml', '<entry name="first"/>', /first/],
      ['diff', '--- a/old\n+++ b/new\n@@ -1 +1 @@\n-removed\n+added', /added/],
      ['lua', 'local word = "lua"', /^local$/],
      ['ruby', 'def answer\n  42\nend', /^def$/],
      ['php', 'echo "hello";', /^echo$/],
      ['csharp', 'public class Sample {}', /^class$/],
    ];
    writeFileSync(file, '# T\n\n' + samples.map(([language, code]) => `\`\`\`${language}\n${code}\n\`\`\`\n`).join('\n'));
    const spans = md(page, 'cm-md-codeblock').locator('span');
    for (const [, , text] of samples) await spans.filter({ hasText: text }).waitFor();
  });

  test('every code block draws one clean box without fence rows or container prefixes', { timeout: 120000 }, async () => {
    const file = join(home, 'codeboxes.md');
    const source = [
      '# T', '',
      '```ts', 'const a = 1;', '```', '',
      '```', 'plain', '```', '',
      '  ```ts', '  const shifted = 1;', '  ```', '',
      '> ```js', '> const q = 1;', '>   const indent = 2;', '> ```', '',
      '>   ```js', '>   const quoteOdd = 1;', '>   ```', '',
      '- item', '',
      '    ```js', '    const nestedFence = 1;', '    ```', '',
      '  ```js', '  const listed = 1;', '  ```', '',
      '- ```js', '  const marked = 1;', '  ```', '',
      'text', '',
      '    indented', '      extra', '',
      '```js', '```', '',
      '```', '```', '',
      'tail',
    ].join('\n');
    await showWritten(page, file, source, 'tail');
    await lineBoxes(shownPanel(page)).filter({ hasText: 'tail' }).click();
    await until(async () => (await md(page, 'cm-md-codeblock-hidden').count()) > 0);
    // Closed and unnamed fences still keep their source lines for cursor motion, but take no row of the page.
    const hidden = await md(page, 'cm-md-codeblock-hidden').evaluateAll((lines) => lines.map((line) => line.getBoundingClientRect().height));
    assert.ok(hidden.length >= 7);
    for (const height of hidden) assert.equal(height, 0);
    const rows = await md(page, 'cm-md-codeblock').evaluateAll((lines) => lines.map((line) => ({
      cls: line.className, text: line.textContent, height: line.getBoundingClientRect().height,
      italic: getComputedStyle(line).fontStyle,
      left: line.textContent ? (() => { const range = document.createRange(); range.selectNodeContents(line); return range.getBoundingClientRect().left; })() : undefined,
    })));
    assert.deepEqual(rows.filter((row) => row.text).map((row) => row.text), [
      'ts', 'const a = 1;', 'plain', 'ts', 'const shifted = 1;', 'js', 'const q = 1;', '  const indent = 2;',
      'js', 'const quoteOdd = 1;', 'js', 'const nestedFence = 1;', 'js', 'const listed = 1;',
      'js', 'const marked = 1;', 'indented', '  extra', 'js',
    ]);
    // The box replaces quote styling, every code line starts at the same inset, and empty fences draw the same box
    // whether or not they name a language.
    assert.ok(rows.every((row) => row.italic === 'normal' && !row.cls.includes('cm-md-quote')));
    for (const row of rows.filter((row) => row.left !== undefined)) assert.ok(Math.abs(row.left - rows[1].left) < 0.5, `"${row.text}" starts at ${row.left} instead of ${rows[1].left}`);
    const namedEmpty = rows.find((row) => row.text === 'js' && row.cls.includes('cm-md-codeblock-bottom'));
    const unnamedEmpty = rows.find((row) => !row.text);
    assert.ok(namedEmpty && unnamedEmpty);
    assert.ok(Math.abs(namedEmpty.height - unnamedEmpty.height) < 0.5);
  });

  test('vertical motion steps onto a collapsed fence row and reveals the block', { timeout: 120000 }, async () => {
    const file = join(home, 'codewalk.md');
    await showWritten(page, file, '# T\n\n```\nplain\n```\n\ntail\n', 'tail');
    await lineBoxes(shownPanel(page)).filter({ hasText: 'tail' }).click();
    await until(async () => (await md(page, 'cm-md-codeblock-hidden').count()) === 2);
    const active = () => shownPanel(page).locator('.cm-activeLine').evaluate((line) => line.textContent ?? '');
    await page.keyboard.press('k');
    await until(async () => (await active()) === '');
    await page.keyboard.press('k');
    await until(async () => (await active()) === '```');
    await page.keyboard.press('k');
    await until(async () => (await active()) === 'plain');
    await page.keyboard.press('k');
    await until(async () => (await active()) === '```');
    await page.keyboard.press('k');
    await until(async () => (await active()) === '');
    await until(async () => (await md(page, 'cm-md-codeblock-hidden').count()) === 2);
  });

  test('nested quote and list code blocks keep their own indentation and raw markers', { timeout: 120000 }, async () => {
    const file = join(home, 'codemixed.md');
    const source = [
      'para', '',
      '- > ```js', '  >   const y = 2;', '  > ```', '',
      '- >     indented', '',
      '> -     quotelist', '>       cont', '',
      '> ```js', '> const quoted = 1;', '> ```', '',
      'tail',
    ].join('\n');
    await showWritten(page, file, source, 'tail');
    await lineBoxes(shownPanel(page)).filter({ hasText: 'tail' }).click();
    await until(async () => (await md(page, 'cm-md-codeblock-hidden').count()) > 0);
    const text = await md(page, 'cm-md-codeblock').evaluateAll((lines) => lines.map((line) => line.textContent).filter(Boolean));
    assert.deepEqual(text, ['js', '  const y = 2;', 'indented', 'quotelist', 'cont', 'js', 'const quoted = 1;']);
    await lineBoxes(shownPanel(page)).filter({ hasText: 'const quoted = 1;' }).click();
    await until(async () => (await lineBoxes(shownPanel(page)).filter({ hasText: '> ```js' }).count()) > 0);
    assert.deepEqual(await md(page, 'cm-md-codeblock-source').evaluateAll((lines) => lines.map((line) => line.textContent)),
      ['> ```js', '> const quoted = 1;', '> ```']);
  });

  test('quoted code blocks end before quoted prose and tabs follow source columns', { timeout: 120000 }, async () => {
    const file = join(home, 'codequotes.md');
    const source = [
      'para', '',
      '> ```js', '> const fenced = 1;', '> ```', '> fenced tail', '',
      '>     const indented = 2;', '> indented tail', '',
      '>   ```js', '> \tconst tight = 3;', '>   ```', '',
      '> \t```js', '>     const wide = 4;', '> \t```', '',
      'tail',
    ].join('\n');
    await showWritten(page, file, source, 'tail');
    await lineBoxes(shownPanel(page)).filter({ hasText: /^tail$/ }).click();
    await until(async () => (await md(page, 'cm-md-codeblock-hidden').count()) > 0);
    const text = await md(page, 'cm-md-codeblock').evaluateAll((lines) => lines.map((line) => line.textContent).filter(Boolean));
    assert.deepEqual(text, ['js', 'const fenced = 1;', 'const indented = 2;', 'js', 'const tight = 3;', 'js', '  const wide = 4;']);
    const quoted = await md(page, 'cm-md-quote').evaluateAll((lines) => lines.map((line) => line.textContent));
    assert.ok(quoted.includes('fenced tail') && quoted.includes('indented tail'));
  });
});

test('Markdown code blocks keep their configured font size when edited', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-code-size', {
  ...lists,
  tabs: lists.tabs.map(id => id === editorPlugin ? {
    id, config: { font: { lineHeight: 1.5 }, fontSizes: { markdown: { size: 13, codeSize: 12 } } },
  } : id),
}, async ({ home, page, errors }) => {
  const file = join(home, 'code-size.md');
  const source = [
    'An `inline` snippet.', '', '```ts', 'const x = 1;', '```', '',
    '    indented code', '', '- Example', '', '  ~~~js', '  console.log("nested");', '  ',
    'tail', '', '~~~ts', 'const unfinished = 1;',
  ];
  await showWritten(page, file, source.join('\n'), 'tail');
  const font = (locator) => locator.evaluate(el => {
    const { fontSize, lineHeight } = getComputedStyle(el);
    return { fontSize, lineHeight };
  });
  const blocks = md(page, 'cm-md-codeblock');
  const lines = lineBoxes(shownPanel(page));
  const fenced = lines.filter({ hasText: 'const x = 1;' });
  const indented = lines.filter({ hasText: 'indented code' });
  const renderedIndented = indented.and(blocks);
  const codeFont = { fontSize: '12px', lineHeight: '18px' };
  assert.deepEqual(await font(fenced.and(blocks).locator('span').filter({ hasText: /^const$/ })), codeFont);
  assert.deepEqual(await font(renderedIndented), codeFont);
  const markdownFont = { fontSize: '13px', lineHeight: '20px' };
  assert.deepEqual(await font(codeContent(shownPanel(page))), markdownFont);
  assert.deepEqual(await font(md(page, 'cm-md-code')), markdownFont);
  // The numbers are read at the size of the code, not of the prose around it.
  assert.equal(await shownPanel(page).locator('.cm-lineNumbers').evaluate(el => getComputedStyle(el).fontSize), codeFont.fontSize);

  await fenced.click();
  const fence = lines.filter({ hasText: '```ts' });
  await fence.waitFor();
  assert.deepEqual(await font(fenced), codeFont);
  assert.deepEqual(await font(fence), codeFont);

  await indented.click();
  await renderedIndented.waitFor({ state: 'detached' });
  assert.deepEqual(await font(indented), codeFont);
  const tail = lines.filter({ hasText: 'tail' });
  await tail.click();
  assert.deepEqual(await font(renderedIndented), codeFont);

  const nestedBlank = lines.nth(source.indexOf('  '));
  assert.deepEqual(await font(nestedBlank.and(blocks)), codeFont);
  await nestedBlank.click();
  await lines.filter({ hasText: '~~~js' }).waitFor();
  assert.deepEqual(await font(nestedBlank), codeFont);
  assert.deepEqual(await font(tail), markdownFont);

  await lines.filter({ hasText: 'const unfinished = 1;' }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Enter');
  const newLine = lines.last().and(md(page, 'cm-activeLine'));
  await newLine.waitFor();
  assert.equal(await newLine.textContent(), '');
  await until(async () => {
    const { fontSize, lineHeight } = await font(newLine);
    return fontSize === codeFont.fontSize && lineHeight === codeFont.lineHeight;
  }, { timeout: 5000 });
  assert.equal(await lines.filter({ hasText: '~~~ts' }).count(), 1);
  await page.keyboard.type('const next = 2;');
  await page.keyboard.press('Escape');
  assert.deepEqual(await font(lines.filter({ hasText: 'const next = 2;' })), codeFont);
  assert.deepEqual(errors, []);
}));

test('a drag across code lines selects them visibly and copies every line', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-codecopy', lists, async ({ home, page, errors }) => {
  const file = join(home, 'codecopy.md');
  await showWritten(page, file, '# T\n\n```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n\ntail\n', 'tail');
  await until(async () => (await md(page, 'cm-md-codeblock-top').count()) > 0);
  const lines = lineBoxes(shownPanel(page));
  const a = await lines.filter({ hasText: 'const a = 1;' }).boundingBox();
  await page.mouse.move(a.x + 1, a.y + a.height / 2);
  await page.mouse.down();
  // The press turns the block back into its source, which lays its lines out afresh.
  const b = await lines.filter({ hasText: 'const c = 3;' }).boundingBox();
  await page.mouse.move(b.x + 200, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  await until(async () => (await selectionMarks(shownPanel(page)).count()) > 0);
  await clearClipboard(page);
  await page.keyboard.press('Meta+c');
  await until(async () => (await clipboardText(page)).trim() === 'const a = 1;\nconst b = 2;\nconst c = 3;');
  assert.deepEqual(errors, []);
}));

test('code lines stay editable text and a drag across them copies every line', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-codeedit', lists, async ({ home, page, errors }) => {
  const file = join(home, 'codeedit.md');
  await showWritten(page, file, '# T\n\n```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```\n\ntail\n', 'tail');
  await until(async () => (await md(page, 'cm-md-codeblock-top').count()) > 0);
  const lines = lineBoxes(shownPanel(page));
  const first = lines.filter({ hasText: 'const a = 1;' });
  const a = await first.boundingBox();
  await page.mouse.move(a.x + 1, a.y + a.height / 2);
  await page.mouse.down();
  // The press turns the block back into its source, which lays its lines out afresh.
  const b = await lines.filter({ hasText: 'const c = 3;' }).boundingBox();
  await page.mouse.move(b.x + 200, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
  await clearClipboard(page);
  await page.keyboard.press('Meta+c');
  await until(async () => (await clipboardText(page)).trim() === 'const a = 1;\nconst b = 2;\nconst c = 3;');
  await first.click();
  await page.keyboard.press('I');
  await page.keyboard.type('Q');
  await until(async () => (await lineBoxes(shownPanel(page)).filter({ hasText: 'Qconst a = 1;' }).count()) > 0);
  assert.deepEqual(errors, []);
}));

test('the caret inside a code block reads it as raw source and leaving renders it again', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-codesource', lists, async ({ home, page, errors }) => {
  const file = join(home, 'codesource.md');
  await showWritten(page, file, '# T\n\n```ts\nconst a = 1;\n```\n\ntail\n', 'tail');
  await until(async () => (await md(page, 'cm-md-codeblock-top').count()) > 0);
  assert.equal(await lineBoxes(shownPanel(page)).filter({ hasText: '```ts' }).count(), 0);
  assert.ok(await md(page, 'cm-md-codeblock').count() > 0);
  // The raw source stays at the page margin with normal text, fences and code alike.
  const textLeft = (line) => line.evaluate((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return range.getBoundingClientRect().left;
  });
  const margin = await textLeft(lineBoxes(shownPanel(page)).filter({ hasText: 'tail' }));
  await lineBoxes(shownPanel(page)).nth(2).click();
  await until(async () => (await lineBoxes(shownPanel(page)).filter({ hasText: '```ts' }).count()) > 0);
  const source = await textLeft(lineBoxes(shownPanel(page)).filter({ hasText: 'const a = 1;' }));
  const fence = await textLeft(lineBoxes(shownPanel(page)).filter({ hasText: '```ts' }));
  assert.ok(Math.abs(source - margin) < 0.5, `the source's text sits at ${source} instead of ${margin}`);
  assert.ok(Math.abs(fence - margin) < 0.5, `the fence sits at ${fence} instead of ${margin}`);
  assert.equal(await md(page, 'cm-md-codeblock').count(), 0);
  assert.equal(await lineBoxes(shownPanel(page)).filter({ hasText: 'const a = 1;' }).locator('span').count(), 0);
  await lineBoxes(shownPanel(page)).filter({ hasText: 'tail' }).click();
  await until(async () => (await lineBoxes(shownPanel(page)).filter({ hasText: '```ts' }).count()) === 0);
  assert.ok(await md(page, 'cm-md-codeblock').count() > 0);
  assert.deepEqual(errors, []);
}));

test('a file that is not markdown has no preview toggle', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-notmd', lists, async ({ home, page, errors }) => {
  const file = join(home, 'code.ts');
  await showWritten(page, file, 'const x = 1;\n', 'const x');
  assert.equal(await previewToggle(page).count(), 0);
  assert.deepEqual(errors, []);
}));

test('a table is drawn as a bordered grid with alignment and inline marks', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-table', lists, async ({ home, page, errors }) => {
  const file = join(home, 'table.md');
  await showWritten(page, file, '| a | b |\n| :--- | ---: |\n| **x** | `y` |\n\ntail\n', 'tail');
  await lineBoxes(shownPanel(page)).nth(4).click();
  await until(async () => (await md(page, 'cm-md-table').count()) > 0);
  const table = md(page, 'cm-md-table');
  assert.equal(await table.locator('th').count(), 2);
  assert.equal(await table.locator('td').count(), 2);
  assert.equal(await table.locator('td').nth(1).evaluate((el) => el.style.textAlign), 'right');
  assert.ok(await table.locator('td strong.cm-md-bold').count() > 0);
  assert.ok(await table.locator('td code.cm-md-code').count() > 0);
  assert.deepEqual(errors, []);
}));

test('a table cell keeps an escaped pipe and reads its inline marks from the tree', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-table-tree', lists, async ({ home, page, errors }) => {
  const file = join(home, 'tabletree.md');
  await showWritten(page, file, '| a | b |\n| --- | --- |\n| p\\|q | [**x**](https://example.org) |\n\ntail\n', 'tail');
  await lineBoxes(shownPanel(page)).nth(4).click();
  await until(async () => (await tableGrid(shownPanel(page)).count()) > 0);
  const cells = tableCells(shownPanel(page));
  assert.equal(await cells.count(), 2);
  assert.equal(await cells.nth(0).innerText(), 'p|q');
  assert.ok(await cells.nth(1).getByRole('link', { name: 'x' }).locator('strong.cm-md-bold').count() > 0);
  assert.equal(await cells.nth(1).innerText(), 'x');
  assert.deepEqual(errors, []);
}));

test('a drag from a table link selects the cells and copies them', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-table-copy', lists, async ({ home, page, errors }) => {
  const file = join(home, 'tablecopy.md');
  await showWritten(page, file, '| 大类 | 数量 |\n| --- | --- |\n| [核战](other.txt) | 21 |\n| 瘟疫 | 22 |\n\ntail\n', 'tail');
  await lineBoxes(shownPanel(page)).nth(5).click();
  await until(async () => (await tableGrid(shownPanel(page)).count()) > 0);
  const cells = tableCells(shownPanel(page));
  const from = await cells.nth(0).getByRole('link', { name: '核战' }).boundingBox();
  const to = await cells.nth(3).boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + to.width - 2, to.y + to.height / 2, { steps: 12 });
  await page.mouse.up();
  const wanted = '核战\t21\n瘟疫\t22';
  await until(async () => (await pickedCells(shownPanel(page)).count()) === 4);
  await clearClipboard(page);
  await page.keyboard.press('Meta+c');
  await until(async () => (await clipboardText(page)) === wanted);
  assert.deepEqual(errors, []);
}));

test('a table keeps its source lines above the drawn grid', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-table-edit', lists, async ({ home, page, errors }) => {
  const file = join(home, 'tableedit.md');
  await showWritten(page, file, '| a | b |\n| --- | --- |\n| x | y |\n\ntail\n', 'tail');
  await lineBoxes(shownPanel(page)).nth(4).click();
  await until(async () => (await md(page, 'cm-md-table').count()) > 0);
  const lines = await drawnLines(page);
  assert.ok(lines.some((l) => l.includes('| a | b |')));
  assert.ok(lines.some((l) => l.includes('| x | y |')));
  assert.deepEqual(errors, []);
}));

test('entering the table shows full source and hides the grid; leaving restores it', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-jk', lists, async ({ home, page, errors }) => {
  const file = join(home, 'jk.md');
  await showWritten(page, file, '# t\n\n| a | b |\n| --- | --- |\n| x | y |\n\ntail\n', 'tail');
  await until(async () => (await md(page, 'cm-md-table').count()) > 0);
  await lineBoxes(shownPanel(page)).nth(1).click();
  assert.equal(await md(page, 'cm-md-table').count(), 1);
  await page.keyboard.press('j');
  await until(() => cursorAt(page, '| a | b |'));
  await until(async () => (await md(page, 'cm-md-table').count()) === 0);
  assert.ok((await drawnLines(page)).some((l) => l.includes('| x | y |')));
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await until(async () => (await activeLineNo(page)) === 5);
  assert.equal(await md(page, 'cm-md-table').count(), 0);
  for (let i = 0; i < 3; i++) await page.keyboard.press('k');
  await until(async () => (await activeLineNo(page)) === 2);
  await until(async () => (await md(page, 'cm-md-table').count()) === 1);
  for (let i = 0; i < 4; i++) await page.keyboard.press('j');
  await until(async () => (await activeLineNo(page)) === 6);
  await until(async () => (await md(page, 'cm-md-table').count()) === 1);
  await page.keyboard.type('2k');
  await until(async () => (await activeLineNo(page)) === 4);
  await page.keyboard.type('2k');
  await until(async () => (await activeLineNo(page)) === 2);
  await page.keyboard.type('Vj');
  await page.keyboard.press('d');
  await until(async () => !(await drawnLines(page)).some(line => line.includes('| a | b |')));
  await page.keyboard.type('u');
  await until(async () => (await md(page, 'cm-md-table').count()) === 1);
  await lineBoxes(shownPanel(page)).nth(1).click();
  await page.keyboard.type('dj');
  await until(async () => (await drawnLines(page))[1] === '| --- | --- |');
  assert.deepEqual(errors, []);
}));

test('display-line movement stays on a wrapped heading above a collapsed table', { timeout: 120000 }, () => withWindow('wangcai-editor-wrapped-motion', lists, async ({ home, page, errors }) => {
  const file = join(home, 'wrapped.md');
  const heading = '# ' + 'long heading '.repeat(24);
  await showWritten(page, file, `${heading}\n| a | b |\n| --- | --- |\n| x | y |\n`, 'long heading');
  await md(page, 'cm-md-table').waitFor();
  await codeContent(shownPanel(page)).focus();
  await page.keyboard.type('gg0gj');
  const cursor = await page.evaluate(() => window.wangcai.call('request', 'editor', 'status'));
  assert.equal(cursor.line, 1);
  assert.ok(cursor.column > 1);
  await page.keyboard.press('j');
  await until(async () => (await activeLineNo(page)) === 2);
  assert.deepEqual(errors, []);
}));

test('the divider narrows the rendered page and the choice is kept', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-width', lists, async ({ home, page, errors }) => {
  const file = join(home, 'width.md');
  await showWritten(page, file, '# T\n\na paragraph of text\n', 'T');
  const divider = shownPanel(page).locator('.editor-divider');
  await divider.waitFor();
  const code = codeContent(shownPanel(page));
  const before = (await code.boundingBox()).width;
  const box = await divider.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 150, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  const after = (await code.boundingBox()).width;
  assert.ok(after < before - 100, `page did not narrow: ${before} -> ${after}`);
  // The toggle takes the divider away and brings it back at the kept width.
  await previewToggle(page).click();
  assert.equal(await divider.count(), 0);
  await previewToggle(page).click();
  await divider.waitFor();
  const restored = (await code.boundingBox()).width;
  assert.ok(Math.abs(restored - after) < 4, `width not kept: ${after} -> ${restored}`);
  assert.deepEqual(errors, []);
}));

// A page holding every mark the preview draws, one element per line, so a case can read each render and walk each line.
const sinkBody = '# H1\n## H2\n### H3\nplain **bold** *it* ~~strike~~ `code`\n[link](https://example.com)\n![alt](./local.png)\n- item one\n- [ ] task\n> quote line\n---\n```ts\nconst x = 1;\n```\n| a | b |\n| --- | --- |\n| 1 | 2 |\ntail\n';
const sinkRows = sinkBody.trimEnd().split('\n');

// Every source line keeps a line box, so the active line's index among them is its source line. Read the shown pane
// only: a hidden tab keeps its own rows in the document.
const activeLineNo = (page) => codeContent(shownPanel(page)).evaluate((content) => {
  const lines = [...content.children].filter((row) => row.classList.contains('cm-line'));
  return lines.findIndex((row) => row.classList.contains('cm-activeLine')) + 1;
});

test('every markdown element renders on a page the caret is not editing', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-sink', lists, async ({ home, page, errors }) => {
  const file = join(home, 'sink.md');
  await showWritten(page, file, sinkBody, 'tail');
  for (const cls of ['cm-md-h1', 'cm-md-h2', 'cm-md-h3', 'cm-md-bold', 'cm-md-italic', 'cm-md-strike', 'cm-md-code', 'cm-md-link', 'cm-md-image', 'cm-md-bullet', 'cm-md-task', 'cm-md-quote', 'cm-md-rule', 'cm-md-codeblock-top', 'cm-md-table']) {
    await until(async () => (await md(page, cls).count()) > 0, { timeout: 30000 });
  }
  assert.deepEqual(errors, []);
}));

test('j and k walk every source line of a fully rendered page, keeping each line box', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-sweep', lists, async ({ home, page, errors }) => {
  const file = join(home, 'sweep.md');
  await showWritten(page, file, sinkBody, 'tail');
  await until(async () => (await md(page, 'cm-md-table').count()) > 0);
  const walk = sinkRows.map((_, i) => i + 1);
  await lineBoxes(shownPanel(page)).nth(0).click();
  await until(async () => (await activeLineNo(page)) === walk[0]);
  // Down through headings, marks, link, image, list, task, quote, rule, fence, table: no line may be skipped.
  for (let i = 1; i < walk.length; i++) {
    await page.keyboard.press('j');
    await until(async () => (await activeLineNo(page)) === walk[i]);
  }
  // The block renders survive the walk (the caret ends on the plain tail line).
  for (const cls of ['cm-md-rule', 'cm-md-codeblock-top', 'cm-md-quote']) {
    assert.ok(await md(page, cls).count() > 0, `${cls} collapsed during the walk`);
  }
  // And back up to the top, one line at a time.
  for (let i = walk.length - 2; i >= 0; i--) {
    await page.keyboard.press('k');
    await until(async () => (await activeLineNo(page)) === walk[i]);
  }
  assert.deepEqual(errors, []);
}));

test('editing a rendered line redraws it live', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-live', lists, async ({ home, page, errors }) => {
  const file = join(home, 'live.md');
  await showWritten(page, file, sinkBody, 'tail');
  await until(async () => (await md(page, 'cm-md-h1').count()) > 0);
  await lineBoxes(shownPanel(page)).nth(0).click();
  await page.keyboard.press('A');
  await page.keyboard.type('!');
  await page.keyboard.press('Escape');
  await until(async () => (await md(page, 'cm-md-h1').innerText()).includes('H1!'));
  assert.deepEqual(errors, []);
}));

test('k leaving a code block steps line by line past a table above it', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-kcode', lists, async ({ home, page, errors }) => {
  const file = join(home, 'kcode.md');
  await showWritten(page, file, '# t\n\n| a | b |\n| --- | --- |\n| x | y |\n\n## code\n\n```ts\nconst x = 1;\n```\n\n> q\n', 'q');
  await until(async () => (await md(page, 'cm-md-table').count()) > 0);
  await lineBoxes(shownPanel(page)).filter({ hasText: 'const x = 1;' }).click();
  await until(async () => (await activeLineNo(page)) === 10);
  // Up through the fence, the blank, the code heading and the blank onto the table: no line skipped.
  for (const n of [9, 8, 7, 6, 5]) {
    await page.keyboard.press('k');
    await until(async () => (await activeLineNo(page)) === n);
  }
  assert.equal(await md(page, 'cm-md-table').count(), 0);
  for (let i = 0; i < 3; i++) await page.keyboard.press('k');
  await until(async () => (await activeLineNo(page)) === 2);
  await until(async () => (await md(page, 'cm-md-table').count()) === 1);
  // Back down onto the blank line below the closing fence.
  for (let i = 0; i < 10; i++) await page.keyboard.press('j');
  await until(async () => (await activeLineNo(page)) === 12);
  assert.deepEqual(errors, []);
}));

// A scroll far past the parsed region must still render on its own. Pending input stalls the idle parser, and the
// page is long enough that the odd transaction's incidental parse cannot reach the end either, so only the preview's
// own parse drive can decorate the far lines; no click is ever given to wake it.
const scrollBody = Array.from({ length: 6000 }, (_, k) => `## Section ${k + 1}\n\nParagraph ${k + 1} with **bold ${k + 1}** and a longer line so the parser falls behind the scroll.\n`).join('\n');

test('a page scrolled past the parsed region renders without a click', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-scroll', lists, async ({ home, page, errors }) => {
  const file = join(home, 'scroll.md');
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'scheduling', { value: { isInputPending: () => true }, configurable: true });
  });
  await showWritten(page, file, scrollBody, 'Section 1');
  await until(async () => (await md(page, 'cm-md-h2').count()) > 0);
  // Scroll to the bottom without touching the editor; the far heading must render on its own.
  await shownPanel(page).locator('.cm-scroller').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await until(async () => (await md(page, 'cm-md-h2').allInnerTexts()).some((t) => t.includes('Section 6000')), { timeout: 30000 });
  assert.deepEqual(errors, []);
}));

test('a link to a note the tab has shown opens it even after it is deleted', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-known-missing', lists, async ({ home, page, errors }) => {
  const other = join(home, 'other.md');
  const file = join(home, 'note.md');
  await showWritten(page, other, '# Other\n', 'Other');
  writeFileSync(file, '# Note\n\n[other](./other.md)\n\ntail\n');
  await showFile(shownPanel(page), file, 'tail');
  const panel = shownPanel(page);
  await md(page, 'cm-md-link').first().click();
  await landedOn(page, other, '# Other');
  await backButton(page).click();
  await waitForPath(panel, file);
  unlinkSync(other);
  await md(page, 'cm-md-link').first().click();
  await notification(page, 'error').filter({ hasText: '文件不存在' }).waitFor();
  await until(async () => (await panel.locator('.editor-path').inputValue()) === other);
  assert.deepEqual(errors, []);
}));

test('a link to a file that is not there keeps the page and says why', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-missing-link', lists, async ({ home, page, errors }) => {
  const file = join(home, 'note.md');
  await showWritten(page, file, '# Note\n\n[gone](./missing.md)\n\ntail\n', 'tail');
  const panel = shownPanel(page);
  await md(page, 'cm-md-link').first().click();
  await notification(page, 'error').filter({ hasText: '路径不存在' }).waitFor();
  assert.equal(await panel.locator('.editor-path').inputValue(), file);
  assert.deepEqual(errors, []);
}));

test('wiki links read as Obsidian shows them, and an embed draws its picture at the size it names', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-wiki', lists, async ({ home, page, errors }) => {
  mkdirSync(join(home, 'notes'), { recursive: true });
  const other = join(home, 'notes', 'Other.md');
  writeFileSync(other, '# Other\n\n## Head\n\ntext ^blk\n');
  mkdirSync(join(home, 'notes', 'deep', 'deeper'), { recursive: true });
  const hidden = join(home, 'notes', 'deep', 'Hidden.md');
  writeFileSync(hidden, '# Hidden\n');
  writeFileSync(join(home, 'notes', 'deep', 'deeper', 'Hidden.md'), '# Hidden deeper\n');
  writeFileSync(join(home, 'notes', 'pic.png'), pngOf(24, 16, [214, 66, 112]));
  mkdirSync(join(home, 'notes', 'Dir'), { recursive: true });
  writeFileSync(join(home, 'notes', 'Dir.md'), '# Dir\n\ntext\n');
  writeFileSync(join(home, 'notes', '100%.png'), pngOf(8, 8, [2, 4, 8]));
  const rootShared = join(home, 'Shared.md');
  writeFileSync(rootShared, '# Root Shared\n');
  writeFileSync(join(home, 'notes', 'Shared.md'), '# Nested Shared\n');
  const file = join(home, 'notes', 'note.md');
  const source = '# Note\n\nsee [[Other]] and [[Other.md|alias]] and [[Other#Head]]\n\nurl [[www.example]] and [[Other|www.example]] and [[<https://x.com>]]\n\nref ![alt][label] and ![[alt][label]] and [[text](https://x.com)]\n\nopaque [code `[[a]]` and www.example](https://x.com) and [[`a`]]\n\nempty [[Other|]] and folder [[Dir]]\n\nself [[#Self]] and degenerate [[Other##]]\n\nname [[Hidden]] and lower [[hidden]] and block [[Other#^blk]]\n\n![[pic.png]]\n\n![[pic.png|40]]\n\n![[100%.png]]\n\nescaped \\[[no]] and `[[code]]`\n\n```ts\n[[incode]] \\[[esc]]\n```\n\n<div>\n[[inhtml]]\n</div>\n\n## Self\n\nroot [[Shared]]\n\ntail\n';
  await showWritten(page, file, source, 'tail');
  const panel = shownPanel(page);
  await until(async () => (await panel.locator('.cm-md-image img').count()) === 3 && loadedPicture(page), { timeout: 30000 });
  const drawn = await panel.evaluate((el) => ({
    wiki: [...el.querySelectorAll('.cm-md-wiki')].map((a) => ({ text: a.textContent, target: a.dataset.wikiTarget, subpath: a.dataset.wikiSubpath })),
    widths: [...el.querySelectorAll('.cm-md-image img')].map((img) => img.style.width || null),
    raw: [...el.querySelectorAll('.cm-content > .cm-line')].map((line) => line.textContent).filter((text) => text.includes('[[')),
  }));
  // Obsidian shows the alias, or the target with its heading chain joined by " > "; a written .md stays.
  assert.deepEqual(drawn.wiki, [
    { text: 'Other', target: 'Other', subpath: undefined },
    { text: 'alias', target: 'Other.md', subpath: undefined },
    { text: 'Other > Head', target: 'Other', subpath: 'Head' },
    { text: 'www.example', target: 'www.example', subpath: undefined },
    { text: 'www.example', target: 'Other', subpath: undefined },
    { text: '<https://x.com>', target: '<https://x.com>', subpath: undefined },
    { text: 'Other', target: 'Other', subpath: undefined },
    { text: 'Dir', target: 'Dir', subpath: undefined },
    { text: 'Self', target: '', subpath: 'Self' },
    { text: 'Other', target: 'Other', subpath: '#' },
    { text: 'Hidden', target: 'Hidden', subpath: undefined },
    { text: 'hidden', target: 'hidden', subpath: undefined },
    { text: 'Other > ^blk', target: 'Other', subpath: '^blk' },
    { text: 'Shared', target: 'Shared', subpath: undefined },
  ]);
  assert.deepEqual(drawn.widths, [null, '40px', null]);
  // An escaped span and a code span keep their brackets; the fence keeps its own.
  assert.deepEqual(drawn.raw, ['ref ![alt][label] and ![[alt][label]] and [text]', 'opaque code `[[a]]` and www.example and [[`a`]]', 'escaped [[no]] and [[code]]', '[[incode]] \\[[esc]]', '[[inhtml]]']);
  // A wiki link opens the note it names, and a heading link lands on the heading.
  await panel.locator('.cm-md-wiki').first().click();
  await landedOn(page, other, '# Other');
  await backButton(page).click();
  await waitForPath(panel, file);
  await panel.locator('.cm-md-wiki').nth(2).click();
  await landedOn(page, other, '## Head');
  await backButton(page).click();
  await waitForPath(panel, file);
  // A folder beside a note of the same name does not win: the link opens the note.
  await panel.locator('.cm-md-wiki').nth(7).click();
  await landedOn(page, join(home, 'notes', 'Dir.md'), '# Dir');
  await backButton(page).click();
  await waitForPath(panel, file);
  // A link with no target names the note it sits in; a degenerate heading chain opens the note without a jump.
  await panel.locator('.cm-md-wiki').nth(8).click();
  await landedOn(page, file, '## Self');
  await backButton(page).click();
  await waitForPath(panel, file);
  await panel.locator('.cm-md-wiki').nth(9).click();
  await landedOn(page, other, '# Other');
  await backButton(page).click();
  await waitForPath(panel, file);
  // A name the path does not name is found anywhere in the workspace, shortest path first, case-insensitively.
  await panel.locator('.cm-md-wiki').nth(10).click();
  await landedOn(page, hidden, '# Hidden');
  await backButton(page).click();
  await waitForPath(panel, file);
  await panel.locator('.cm-md-wiki').nth(11).click();
  await landedOn(page, hidden, '# Hidden');
  await backButton(page).click();
  await waitForPath(panel, file);
  // A block reference lands on the line carrying its id.
  await panel.locator('.cm-md-wiki').nth(12).click();
  await landedOn(page, other, 'text ^blk');
  await backButton(page).click();
  await waitForPath(panel, file);
  // A relative wiki target resolves from the workspace root, not the note's directory.
  await panel.locator('.cm-md-wiki').nth(13).click();
  await landedOn(page, rootShared, '# Root Shared');
  await backButton(page).click();
  await waitForPath(panel, file);
  // The caret's line keeps the source, brackets and all.
  const seeLine = await lineBoxes(panel).filter({ hasText: 'see' }).boundingBox();
  await page.mouse.click(seeLine.x + 2, seeLine.y + seeLine.height / 2);
  await until(() => lineBoxes(panel).filter({ hasText: 'see' }).evaluate((line) => line.textContent.includes('[[Other]]')));
  // Edit mode reads as source: the markup is dimmed and nothing wears the grammar's link colour.
  await until(() => lineBoxes(panel).filter({ hasText: 'see' }).evaluate((line) => line.querySelectorAll('.cm-md-syntax').length > 0));
  const editing = await lineBoxes(panel).filter({ hasText: 'see' }).evaluate((line) => ({
    linked: [...line.querySelectorAll('.cm-md-link')].length,
    dimmed: [...line.querySelectorAll('.cm-md-syntax')].map((span) => span.textContent),
  }));
  assert.equal(editing.linked, 0);
  assert.deepEqual(editing.dimmed, ['[[', ']]', '[[', '|', ']]', '[[', '#', ']]']);
  // Code inside a link or a wiki span stays literal: no wiki widget is drawn over it.
  assert.equal(await lineBoxes(panel).filter({ hasText: 'opaque' }).evaluate((line) => line.querySelectorAll('.cm-md-wiki').length), 0);
  // An escaped pair on the caret line keeps its grammar colour: no syntax dimming over it.
  const escapedLine = await lineBoxes(panel).filter({ hasText: 'escaped' }).boundingBox();
  await page.mouse.click(escapedLine.x + 2, escapedLine.y + escapedLine.height / 2);
  await until(() => lineBoxes(panel).filter({ hasText: 'escaped' }).evaluate((line) => line.textContent.includes('\\[[no]]')));
  assert.deepEqual(await lineBoxes(panel).filter({ hasText: 'escaped' }).evaluate((line) => [...line.querySelectorAll('.cm-md-syntax')].map((span) => span.textContent)), ['\\', '`', '`']);
  // URL-shaped text inside a wiki span is not an autolink: it reads as source too.
  const urlLine = await lineBoxes(panel).filter({ hasText: 'url www.example' }).boundingBox();
  await page.mouse.click(urlLine.x + 2, urlLine.y + urlLine.height / 2);
  await until(() => lineBoxes(panel).filter({ hasText: 'url [[www.example]]' }).evaluate((line) => line.querySelectorAll('.cm-md-syntax').length > 0));
  const urls = await lineBoxes(panel).filter({ hasText: 'url [[www.example]]' }).evaluate((line) => ({
    linked: [...line.querySelectorAll('.cm-md-link')].length,
    dimmed: [...line.querySelectorAll('.cm-md-syntax')].map((span) => span.textContent),
  }));
  assert.equal(urls.linked, 0);
  assert.deepEqual(urls.dimmed, ['[[', ']]', '[[', '|', ']]', '[[', ']]']);
  // Ordinary reference and inline links keep their own colour, even inside an extra bracket pair.
  const refLine = await lineBoxes(panel).filter({ hasText: 'ref ![alt][label]' }).boundingBox();
  await page.mouse.click(refLine.x + 2, refLine.y + refLine.height / 2);
  await until(() => lineBoxes(panel).filter({ hasText: 'ref ![alt][label]' }).evaluate((line) => line.textContent.includes('![alt][label]')));
  const ordinary = await lineBoxes(panel).filter({ hasText: 'ref ![alt][label]' }).evaluate((line) =>
    [...line.querySelectorAll('span')].filter((span) => getComputedStyle(span).textDecorationLine.includes('underline')).length);
  assert.ok(ordinary >= 3, `ordinary links kept no colour: ${ordinary}`);
  // An embed on the caret line reads the same way: the grammar's image colour is taken back too.
  await panel.locator('.cm-md-image').first().click();
  await until(() => lineBoxes(panel).filter({ hasText: '![[pic.png]]' }).first().evaluate((line) => line.querySelectorAll('.cm-md-syntax').length > 0));
  const embed = await lineBoxes(panel).filter({ hasText: '![[pic.png]]' }).first().evaluate((line) => ({
    linked: [...line.querySelectorAll('.cm-md-link')].length,
    dimmed: [...line.querySelectorAll('.cm-md-syntax')].map((span) => span.textContent),
  }));
  assert.equal(embed.linked, 0);
  assert.deepEqual(embed.dimmed, ['[[', ']]']);
  assert.deepEqual(errors, []);
}));

test('a local image renders as a loaded picture, and a missing one keeps its card', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-image', lists, async ({ home, page, errors }) => {
  writeFileSync(join(home, 'pic.png'), pngOf(24, 16, [214, 66, 112]));
  writeFileSync(join(home, 'my image.png'), pngOf(8, 8, [2, 4, 8]));
  writeFileSync(join(home, 'chart(1).png'), pngOf(8, 8, [2, 4, 8]));
  writeFileSync(join(home, 'pic.constructor'), 'plain text');
  const file = join(home, 'image.md');
  await showWritten(page, file, '# Pic\n\n![a picture](./pic.png)\n\n![space](<my image.png>)\n\n![chart](chart(1).png "Chart")\n\n![gone](./missing.png)\n\n![bad](./100%.png)\n\n![unknown](./pic.constructor)\n\ntail\n', 'tail');
  // The present image's bytes come through the channel and draw; the missing and the malformed keep the named card.
  await until(async () => (await shownPanel(page).locator('.cm-md-image img').count()) > 0 && loadedPicture(page), { timeout: 30000 });
  for (const alt of ['space', 'chart']) await until(() => shownPanel(page).getByRole('img', { name: alt, exact: true }).evaluate(el => el.naturalWidth === 8));
  await until(async () => (await md(page, 'cm-md-image-missing').count()) === 3, { timeout: 30000 });
  // The image load schedules a CodeMirror measurement on the next animation frame. A number is laid out on its line
  // and then shifted onto the foot of the line's text, so the two are compared where they are laid out.
  await until(() => shownPanel(page).locator('.cm-editor').evaluate(editor => {
    const tops = new Map([...editor.querySelectorAll('.cm-lineNumbers .cm-gutterElement')].map(el => [el.textContent.trim(), el.offsetTop]));
    return [...editor.querySelectorAll('.cm-content .cm-line')].every((el, i) => {
      const top = tops.get(String(i + 1));
      return top !== undefined && Math.abs(top - el.offsetTop) < 3;
    });
  }));
  // The caret onto the picture's line brings its markdown back as text.
  await lineBoxes(shownPanel(page)).nth(2).click();
  await until(async () => (await drawnLines(page))[2] === '![a picture](./pic.png)');
  assert.deepEqual(errors, []);
}));

test('rendered Markdown and wiki pictures reload when their files change', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-image-watch', lists, async ({ home, page, errors }) => {
  const direct = join(home, 'pic.png'), embedded = join(home, 'embed.png');
  writeFileSync(direct, pngOf(24, 16, [214, 66, 112]));
  writeFileSync(embedded, pngOf(8, 8, [80, 140, 220]));
  const file = join(home, 'watch.md');
  await showWritten(page, file, '# Watch\n\n![direct](./pic.png)\n\n![[embed.png]]\n\ntail\n', 'tail');
  const panel = shownPanel(page);
  const picture = (name) => panel.getByRole('img', { name, exact: true });
  await until(() => picture('direct').evaluate(el => el.complete && el.naturalWidth === 24), { timeout: 30000 });
  await until(() => picture('embed.png').evaluate(el => el.complete && el.naturalWidth === 8), { timeout: 30000 });
  await until(() => picture('direct').evaluate(el => el.complete && el.naturalWidth === 32), {
    timeout: 30000,
    act: () => writeFileSync(direct, pngOf(32, 12, [10, 20, 30])),
  });
  await until(() => picture('embed.png').evaluate(el => el.complete && el.naturalWidth === 12), {
    timeout: 30000,
    act: () => writeFileSync(embedded, pngOf(12, 10, [40, 50, 60])),
  });
  assert.deepEqual(errors, []);
}));

test('refreshing a Markdown preview reloads its rendered pictures', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-image-refresh', lists, async ({ home, page, errors }) => {
  const direct = join(home, 'pic.png'), late = join(home, 'later.png');
  writeFileSync(direct, pngOf(24, 16, [214, 66, 112]));
  const file = join(home, 'refresh.md');
  await showWritten(page, file, '# Refresh\n\n![direct](./pic.png)\n\n![[later.png]]\n\ntail\n', 'tail');
  const panel = shownPanel(page);
  await until(() => panel.getByRole('img', { name: 'direct', exact: true }).evaluate(el => el.complete && el.naturalWidth === 24), { timeout: 30000 });
  await until(async () => (await md(page, 'cm-md-image-missing').count()) === 1, { timeout: 30000 });
  writeFileSync(direct, pngOf(40, 20, [10, 20, 30]));
  writeFileSync(late, pngOf(16, 12, [40, 50, 60]));
  await refreshButton(panel).click();
  await until(() => panel.getByRole('img', { name: 'direct', exact: true }).evaluate(el => el.complete && el.naturalWidth === 40), { timeout: 30000 });
  await until(() => panel.getByRole('img', { name: 'later.png', exact: true }).evaluate(el => el.complete && el.naturalWidth === 16), { timeout: 30000 });
  assert.deepEqual(errors, []);
}));

test('a multiline image renders once and reveals its full source while editing either line', () => withWindow('wangcai-editor-multiline-image', lists, async ({ home, page, errors }) => {
  writeFileSync(join(home, 'photo.png'), pngOf(8, 8, [2, 4, 8]));
  const first = 'before ![Photo](', second = 'photo.png) after';
  await showWritten(page, join(home, 'image.md'), ['# Start', '', first, second, '', 'end'].join('\n'), 'Start');
  const panel = shownPanel(page), picture = panel.getByRole('img', { name: 'Photo', exact: true });
  for (const row of [2, 3]) {
    await picture.waitFor({ timeout: 5000 });
    assert.equal(await picture.count(), 1);
    await until(() => picture.evaluate(el => el.naturalWidth === 8));
    assert.deepEqual((await drawnLines(page)).slice(2, 4), ['before ', ' after']);
    await lineBoxes(panel).nth(row).click();
    await until(async () => (await picture.count()) === 0);
    assert.deepEqual((await drawnLines(page)).slice(2, 4), [first, second]);
    await lineBoxes(panel).first().click();
  }
  await picture.waitFor();
  assert.deepEqual(errors, []);
}));

test('an image far down a long page renders on scroll without a click', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-image-scroll', lists, async ({ home, page, errors }) => {
  writeFileSync(join(home, 'deep.png'), pngOf(24, 16, [80, 140, 220]));
  const file = join(home, 'deep.md');
  const body = Array.from({ length: 6000 }, (_, k) => `## Section ${k + 1}\n\nParagraph ${k + 1} with **bold** text.\n`).join('\n') + '\n![deep picture](./deep.png)\n';
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'scheduling', { value: { isInputPending: () => true }, configurable: true });
  });
  await showWritten(page, file, body, 'Section 1');
  await until(async () => (await md(page, 'cm-md-h2').count()) > 0);
  // Scroll to the picture without touching the editor: it must parse, fetch its bytes and draw on its own.
  await shownPanel(page).locator('.cm-scroller').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  await until(async () => (await shownPanel(page).locator('.cm-md-image img').count()) > 0 && loadedPicture(page), { timeout: 30000 });
  assert.deepEqual(errors, []);
}));

test('YAML frontmatter is drawn as a block of properties', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-frontmatter', lists, async ({ home, page, errors }) => {
  const file = join(home, 'frontmatter.md');
  await showWritten(page, file, '---\ntags: [papers, distributed-systems]\ntitle: QuePaxa\n---\n\n# Heading\n\nbody text\ntail\n', 'tail');
  // The caret leaves the frontmatter so its lines collapse and the properties draw.
  await lineBoxes(shownPanel(page)).nth(8).click();
  await until(async () => (await md(page, 'cm-md-frontmatter').count()) > 0);
  const box = md(page, 'cm-md-frontmatter');
  assert.deepEqual(await box.locator('.cm-md-frontmatter-key').allInnerTexts(), ['tags', 'title']);
  assert.deepEqual(await box.locator('.cm-md-frontmatter-item').allInnerTexts(), ['papers', 'distributed-systems']);
  assert.equal(await box.locator('.cm-md-frontmatter-row').nth(1).locator('.cm-md-frontmatter-value').innerText(), 'QuePaxa');
  assert.ok(await md(page, 'cm-md-h1').count() > 0);
  assert.deepEqual(errors, []);
}));

test('k steps up into the collapsed frontmatter and reveals its source; j leaves it again', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-frontmatter-jk', lists, async ({ home, page, errors }) => {
  const file = join(home, 'fmjk.md');
  await showWritten(page, file, '---\ntags: [papers]\n---\n\n# Heading\n\ntail\n', 'tail');
  // The blank line just below the block: the caret there keeps the properties drawn.
  await lineBoxes(shownPanel(page)).nth(3).click();
  await until(async () => (await md(page, 'cm-md-frontmatter').count()) > 0);
  await page.keyboard.press('k');
  await until(() => cursorAt(page, '---'));
  await until(async () => (await md(page, 'cm-md-frontmatter').count()) === 0);
  assert.ok((await drawnLines(page)).some((l) => l.includes('tags: [papers]')));
  await page.keyboard.press('j');
  await until(async () => (await md(page, 'cm-md-frontmatter').count()) > 0);
  assert.deepEqual(errors, []);
}));

test('a leading rule followed by prose is not frontmatter', { timeout: 120000 }, () => withWindow('wangcai-editor-preview-frontmatter-rule', lists, async ({ home, page, errors }) => {
  const file = join(home, 'fmrules.md');
  await showWritten(page, file, '---\n# Heading\n\n---\n\ntail\n', 'tail');
  await lineBoxes(shownPanel(page)).nth(5).click();
  await until(async () => (await md(page, 'cm-md-h1').count()) > 0);
  assert.equal(await md(page, 'cm-md-frontmatter').count(), 0);
  assert.deepEqual(errors, []);
}));
