const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdirSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { activeLineBox, backButton, clickFile, closeWorkspace, codeContent, codeShowing, collectErrors, createWorkspace, cursorAt, drawnLines, editorFocused, editorPlugin, editorTab, filesColumn, filesPlugin, forwardButton, goToPath, landedOn, lineBoxes, lineShown, lists, machine, notification, openDirectoryButton, openEditorWorkspace, openWorkspaces, refreshButton, selectionClass, selectionMarks, showAfter, showFile, shownPanel, shows, showWritten, storedHistory, typePath, waitForPath, workspaceTabs } = require('./editor-ui.cjs');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withHome, withWindow } = require('./shared-app.cjs');

const windowTopic = (topic) => `\u001fwindow:${topic}`;
const firstLine = 'const first = 1;';
const visitTo = (path) => ({ type: 'file', machine, path });
const openVisit = async (page, visit, line) => {
  await clickFile(page, visit);
  await lineShown(page, line);
};

test('a path typed in the address box survives the workspace being read again', { timeout: 120000 }, () => withWindow('wangcai-editor-address', lists, async ({ home, page, errors }) => {
  const file = join(home, 'typed.md');
  writeFileSync(file, '# Typed\n');
  await openEditorWorkspace(page);
  const panel = shownPanel(page);
  const box = await typePath(panel, file);
  // A query for the workspace has the editor read its directory again, which says so on the page for a moment — shorter
  // than a poll, so the messages are recorded, the one already on the page included. What is typed stays in the box,
  // and Enter still goes to the file.
  const message = await panel.locator('.file-message').elementHandle();
  await message.evaluate((node) => {
    window.messages = [node.textContent ?? ''];
    new MutationObserver(() => {
      const next = node.textContent ?? '';
      if (window.messages.at(-1) !== next) window.messages.push(next);
    }).observe(node, { childList: true, subtree: true, characterData: true });
  });
  await page.evaluate(() => window.wangcai.call('publish', 'workspace:query', null));
  await until(async () => (await page.evaluate(() => window.messages)).includes('正在读取…'));
  await box.press('Enter');
  await codeShowing(panel, '# Typed').waitFor();
  assert.deepEqual(errors, []);
}));

test('Tab completes a unique path and offers matching options to choose with the arrow keys', { timeout: 120000 }, () => withWindow('wangcai-editor-path-completion', lists, async ({ home, page, errors }) => {
  const folder = join(home, 'notes');
  mkdirSync(folder);
  const alpha = join(home, 'alpha.md'), alpine = join(home, 'alpine.md');
  writeFileSync(alpha, '# Alpha\n');
  writeFileSync(alpine, '# Alpine\n');
  writeFileSync(join(folder, 'inside.txt'), 'inside\n');
  await openEditorWorkspace(page);
  const panel = shownPanel(page);
  const box = panel.getByRole('textbox', { name: '路径', exact: true });
  await waitForPath(panel, home);
  // An untouched workspace path lets Tab move focus on instead of trapping it in the field.
  await box.focus();
  await page.keyboard.press('Tab');
  await until(() => box.evaluate(el => document.activeElement !== el));
  await box.fill('no-such-prefix');
  await box.press('Tab');
  await page.waitForTimeout(300);
  await box.press('Tab');
  await until(() => box.evaluate(el => document.activeElement !== el));
  await box.fill(join(home, 'not'));
  await box.press('Tab');
  await until(async () => (await box.inputValue()) === `${folder}/`);
  await box.fill('notes/ins');
  await box.press('Tab');
  await until(async () => (await box.inputValue()) === 'notes/inside.txt');
  await box.fill('~/not');
  await box.press('Tab');
  await until(async () => (await box.inputValue()) === '~/notes/');
  await box.fill(join(home, 'al'));
  await box.press('Tab');
  const list = panel.getByRole('listbox', { name: '路径补全' });
  await list.waitFor();
  const options = list.getByRole('option');
  await until(async () => (await options.allInnerTexts()).join('|') === 'alpha.md|alpine.md');
  assert.equal(await options.nth(0).getAttribute('aria-selected'), 'true');
  await box.press('ArrowDown');
  await until(async () => (await options.nth(1).getAttribute('aria-selected')) === 'true');
  await until(async () => (await box.inputValue()) === alpine);
  await box.press('Escape');
  await until(async () => (await list.count()) === 0);
  await until(async () => (await box.inputValue()) === join(home, 'al'));
  await box.press('Tab');
  await list.waitFor();
  await until(async () => (await options.allInnerTexts()).join('|') === 'alpha.md|alpine.md');
  await box.press('ArrowDown');
  await until(async () => (await options.nth(1).getAttribute('aria-selected')) === 'true');
  await until(async () => (await box.inputValue()) === alpine);
  await box.press('Enter');
  await codeShowing(panel, '# Alpine').waitFor();
  await until(async () => (await box.inputValue()) === alpine);
  assert.equal(await list.count(), 0);
  // A click on an option opens that choice, and Tab still leaves a git URI untouched.
  await box.fill(join(home, 'al'));
  await box.press('Tab');
  await list.waitFor();
  await list.getByRole('option', { name: 'alpha.md', exact: true }).click();
  await codeShowing(panel, '# Alpha').waitFor();
  await box.fill('~/notes/inside.txt');
  await box.press('Enter');
  await codeShowing(panel, 'inside').waitFor();
  await until(async () => (await box.inputValue()) === join(folder, 'inside.txt'));
  await box.fill('git://example');
  await page.keyboard.press('Tab');
  await until(() => box.evaluate(el => document.activeElement !== el));
  assert.deepEqual(errors, []);
}));

test('a file link opens as its text, and a path that cannot be read says so', { timeout: 180000 }, () => withWindow('wangcai-editor-open', lists, async ({ home, page, errors }) => {
  const code = join(home, 'sample.ts');
  const markdown = join(home, '说明 file.md');
  const binary = join(home, 'binary.bin');
  const asText = 'CODE_AS_TEXT';
  const asTextBody = `${firstLine}\nconst second = "${asText}";\n`;
  const markdownLine = '# Markdown source';
  const markdownBody = `${markdownLine}\n`;
  writeFileSync(code, asTextBody);
  writeFileSync(markdown, markdownBody);
  writeFileSync(binary, Buffer.from([0, 1, 255, 2]));
  await openEditorWorkspace(page);
  await openVisit(page, visitTo(code), asText);
  assert.ok(await shows(shownPanel(page), code));
  // A page is a file like any other here: its own text is what is drawn.
  await showFile(shownPanel(page), markdown, markdownLine);
  await page.screenshot({ path: 'test/output/screenshots/editor-text.png' });
  // A file the editor cannot show as text says why in a card; its page stays empty.
  await goToPath(shownPanel(page), binary);
  await notification(page, 'error').filter({ hasText: '暂不支持二进制或非 UTF-8 文件' }).waitFor();
  assert.equal(await shownPanel(page).locator('.file-message').count(), 0);
  await goToPath(shownPanel(page), join(home, 'missing.ts'));
  await notification(page, 'error').filter({ hasText: '路径不存在' }).waitFor();
  // A path that cannot be opened leaves the address where it was.
  await until(async () => (await shownPanel(page).locator('.editor-path').inputValue()) === binary);
  assert.deepEqual(errors, []);
}));

test('a path the tab has shown opens again even after it is deleted', { timeout: 120000 }, () => withWindow('wangcai-editor-known-missing', lists, async ({ home, page, errors }) => {
  const file = join(home, 'known.txt');
  await showWritten(page, file, 'known\n', 'known');
  unlinkSync(file);
  await goToPath(shownPanel(page), file);
  await notification(page, 'error').filter({ hasText: '文件不存在' }).waitFor();
  await until(async () => (await shownPanel(page).locator('.editor-path').inputValue()) === file);
  assert.deepEqual(errors, []);
}));

test('a file with nothing in it opens as an empty page', { timeout: 120000 }, () => withWindow('wangcai-editor-empty', lists, async ({ home, page, errors }) => {
  const empty = join(home, 'empty.ts');
  await showWritten(page, empty, '');
  assert.deepEqual(await drawnLines(page), ['']);
  assert.deepEqual(errors, []);
}));

test('the header hands the directory the shown file sits in to the files view', { timeout: 120000 }, () => withWindow('wangcai-editor-files', { ...lists, tabs: [...lists.tabs, filesPlugin] }, async ({ home, page, errors }) => {
  // A directory of its own under the workspace, so the column asked for below is not also the workspace root's.
  const directory = join(home, 'inner');
  mkdirSync(directory);
  const listedName = 'listed.ts';
  const file = join(directory, listedName);
  await showWritten(page, file, '');
  await openDirectoryButton(page).click();
  await filesColumn(page, directory).getByText(listedName, { exact: true }).waitFor();
  assert.deepEqual(errors, []);
}));

// The window's leader, which the keys below start from.
const leader = 'Control+Space';

test('the leader keys hand the file on show to the preview, and its directory to the files view', { timeout: 120000 }, () => withWindow('wangcai-editor-leader', { ...lists, tabs: [...lists.tabs, filesPlugin] }, async ({ home, page, errors }) => {
  // A directory of its own, so the column read below is not also the workspace root's.
  const directory = join(home, 'leader');
  mkdirSync(directory);
  const file = join(directory, 'shown.ts');
  // A sibling that sorts first, so the cursor landing on the revealed file is the reveal's doing, not the first entry's.
  writeFileSync(join(directory, 'aaa.md'), '');
  await showWritten(page, file, '');
  // What the preview is handed is taken off the bus: the press is what is under test, not that view.
  await page.evaluate((topic) => {
    window.previews = [];
    window.wangcai.subscribe(topic, (data) => window.previews.push(data.path));
  }, windowTopic('preview:open'));
  for (const key of [leader, 'g', 'p']) await page.keyboard.press(key);
  await until(async () => (await page.evaluate(() => window.previews.length)) === 1);
  assert.deepEqual(await page.evaluate(() => window.previews), [file]);
  // The same leader, then `gf`: files opens the directory the file sits in.
  for (const key of [leader, 'g', 'f']) await page.keyboard.press(key);
  const column = filesColumn(page, directory);
  await column.getByText('shown.ts', { exact: true }).waitFor();
  await page.evaluate((topic) => {
    window.fileClicks = [];
    window.wangcai.subscribe(topic, (entry) => window.fileClicks.push(entry.path));
  }, windowTopic('onclick'));
  await page.keyboard.press('Enter');
  await until(async () => (await page.evaluate(() => window.fileClicks)).includes(file));
  // They are this page's keys, so a press made with the keyboard nowhere in it answers nothing.
  await page.evaluate(() => document.activeElement?.blur());
  for (const key of [leader, 'g', 'p']) await page.keyboard.press(key);
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.previews.length), 1);
  assert.deepEqual(errors, []);
}));

test('a picture and a file too large to read are handed to the preview once the editor shows their path', { timeout: 120000 }, () => withWindow('wangcai-editor-forward', lists, async ({ home, page, errors }) => {
  const picture = join(home, 'photo.png');
  const pixels = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  writeFileSync(picture, pixels);
  const large = join(home, 'large.txt');
  writeFileSync(large, Buffer.alloc(17 * 1024 * 1024, 'a'));
  const binary = join(home, 'blob.bin');
  writeFileSync(binary, Buffer.from([0, 1, 2, 3]));
  // What the preview is handed is taken off the bus: the click is what is under test, not that view.
  await page.evaluate((topic) => {
    window.previews = [];
    window.wangcai.subscribe(topic, (data) => window.previews.push(data.path));
  }, windowTopic('preview:open'));
  await openEditorWorkspace(page);
  const panel = shownPanel(page);
  await clickFile(page, { type: 'file', machine, path: picture });
  await until(async () => (await page.evaluate(() => window.previews.length)) === 1);
  // The editor went to the path all the same, and has nothing of its own to say about the file.
  assert.equal(await panel.locator('.editor-path').inputValue(), picture);
  assert.equal(await panel.locator('.editor-code').count(), 0);
  assert.equal(await page.locator('.notification.error').count(), 0);
  // A file that changes is not a new visit, so the preview is not asked for it again.
  writeFileSync(picture, Buffer.concat([pixels, Buffer.from('\n')]));
  await page.waitForTimeout(1500);
  assert.equal(await page.evaluate(() => window.previews.length), 1);
  // Past 16 MiB the node reads nothing at all, so the editor does not read it either.
  await clickFile(page, { type: 'file', machine, path: large });
  await until(async () => (await page.evaluate(() => window.previews.length)) === 2);
  assert.equal(await panel.locator('.editor-path').inputValue(), large);
  // What neither view draws is still this page's to say.
  await clickFile(page, { type: 'file', machine, path: binary });
  await notification(page, 'error').filter({ hasText: '暂不支持二进制文件' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.previews), [picture, large]);
  assert.deepEqual(errors, []);
}));

test('a selection is painted on the line the cursor is on, which gives up its own fill', { timeout: 120000 }, () => withWindow('wangcai-editor-selection', lists, async ({ home, page, errors }) => {
  // The colour a layer that paints nothing reports, which is what "painted" is measured against: a layer painting none
  // lets what is beneath it show.
  const noPaint = 'rgba(0, 0, 0, 0)';
  // What fills each of the points of the page, in one read of it: the first thing under the pointer that paints a colour.
  // Read off the page, so it says what the reader sees rather than what a stylesheet meant.
  const paintedAt = (points) => page.evaluate(({ points, noPaint }) => points.map(({ x, y }) => {
    for (const element of document.elementsFromPoint(x, y)) {
      const color = getComputedStyle(element).backgroundColor;
      if (color !== noPaint) return { name: String(element.className), color };
    }
  }), { points, noPaint });
  const file = join(home, 'selection.ts');
  const selectionBody = `${firstLine}\nconst second = 2;\nconst third = 3;\n`;
  await showWritten(page, file, selectionBody, firstLine);
  // Dragging down from the first line selects it and the next one, which leaves the cursor — the editor's active line — on
  // the second of the two.
  const [start, end] = await lineBoxes(page).evaluateAll((lines) => lines.slice(0, 2).map((line) => {
    const box = line.getBoundingClientRect();
    return { x: box.x + 40, y: box.y + box.height / 2 };
  }));
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  await page.mouse.move(end.x, end.y, { steps: 5 });
  await page.mouse.up();
  // The marks are drawn again as the view measures, so a point of each kind — on the cursor's line and off it — is read in
  // one go, and the read is asked for again until both are there.
  let offLine;
  let onLine;
  await until(async () => {
    const cursorTop = (await activeLineBox(page).boundingBox())?.y;
    if (cursorTop === undefined) return false;
    const markPoints = await selectionMarks(page).evaluateAll((marks, cursorTop) => marks.map((mark) => {
      const box = mark.getBoundingClientRect();
      return { x: box.x + Math.min(10, box.width / 2), y: box.y + box.height / 2, onCursorLine: Math.abs(box.y - cursorTop) < 2 };
    }), cursorTop);
    offLine = markPoints.find((point) => !point.onCursorLine);
    onLine = markPoints.find((point) => point.onCursorLine);
    return Boolean(offLine && onLine);
  });
  const [paintedOff, paintedOn] = await paintedAt([offLine, onLine]);
  assert.ok(paintedOff.name.split(' ').includes(selectionClass), `painted ${JSON.stringify(paintedOff)}`);
  assert.deepEqual(paintedOn, paintedOff);
  // The drag is a visual selection, and visual mode drops the caret-line fill so the selection reads as one band; leaving
  // visual mode brings the fill back.
  const lineFill = () => activeLineBox(page).evaluate((line) => getComputedStyle(line, '::before').backgroundColor);
  await until(async () => (await lineFill()) === noPaint);
  await page.keyboard.press('Escape');
  await until(async () => (await lineFill()) !== noPaint);
  assert.deepEqual(errors, []);
}));

test('a file is shown again where it was left', { timeout: 120000 }, () => withWindow('wangcai-editor-position', lists, async ({ home, page, errors }) => {
  const long = join(home, 'long.ts');
  const other = join(home, 'other.ts');
  // Every line of the long file looks the same apart from its number, and the other file holds one line.
  const longLine = (index) => `const line${index} = ${index};`;
  const lastLine = 400;
  const otherLine = 'export const other = 1;';
  const otherBody = `${otherLine}\n`;
  const longBody = Array.from({ length: lastLine }, (_, index) => longLine(index + 1)).join('\n') + '\n';
  await showWritten(page, long, longBody, longLine(1));
  writeFileSync(other, otherBody);
  // Down at the end of the file, which is where the offset is written down as the editor scrolls.
  await page.keyboard.press('G');
  await lineShown(page, longLine(lastLine));
  await goToPath(shownPanel(page), other);
  await landedOn(page, other, otherLine);
  await backButton(page).click();
  await waitForPath(shownPanel(page), long);
  // The editor comes back where it was left rather than at its top: what it draws is far into the file.
  await until(async () => (await drawnLines(page)).some((line) => line === longLine(lastLine)));
  // The caret comes back with it rather than staying at the first line: `G` left it on the empty line the file ends
  // with, so `k` steps onto the last line of text, and the view stays down there instead of jumping to the top.
  await page.keyboard.press('k');
  await until(() => cursorAt(page, longLine(lastLine)));
  assert.ok(!(await drawnLines(page)).includes(longLine(1)));
  assert.deepEqual(errors, []);
}));

test('jumping to either end of a selection collapses it and reuses a visit at the same cursor', () => withWindow('wangcai-editor-selection-jump', lists, async ({ home, page, errors }) => {
  const file = join(home, 'selected.txt');
  await showWritten(page, file, 'abcdefghijk', 'abcdefghijk');
  const content = codeContent(shownPanel(page));
  await content.focus();
  for (const [column, visits] of [[9, 1], [3, 2]]) {
    await page.keyboard.press('Escape');
    await page.keyboard.type('0llv5l');
    await until(() => content.evaluate(element => {
      const selection = element.ownerDocument.getSelection();
      return selection.anchorOffset === 2 && selection.focusOffset === 8;
    }));
    await clickFile(page, { ...visitTo(file), line: 1, column });
    await until(() => content.evaluate((element, column) => {
      const selection = element.ownerDocument.getSelection();
      return selection.isCollapsed && selection.focusOffset === column - 1;
    }, column));
    await until(async () => {
      const [history] = Object.values(await storedHistory(page));
      return history?.entries.length === visits && history.entries[history.index].column === column;
    });
  }
  assert.deepEqual(errors, []);
}));

test('a visit loaded in a hidden pane restores its offset when scrolling becomes possible', () => withWindow('wangcai-editor-hidden-position', lists, async ({ home, page, errors }) => {
  const file = join(home, 'long.txt');
  writeFileSync(file, Array.from({ length: 400 }, (_, i) => `row ${i + 1}`).join('\n'));
  await showWritten(page, join(home, 'start.txt'), 'start', 'start');
  const panel = shownPanel(page), top = 2400;
  const hidden = await page.addStyleTag({ content: '.editor-code { display: none !important }' });
  const clipped = await page.addStyleTag({ content: '.editor-code .cm-scroller { overflow: clip !important }' });
  await clickFile(page, { ...visitTo(file), line: 200, column: 1, top });
  await waitForPath(panel, file);
  const scroller = panel.locator('.cm-scroller');
  await scroller.waitFor({ state: 'attached' });
  await scroller.evaluate(async element => {
    if (element.clientHeight) throw new Error('the editor must load while hidden');
    for (let frame = 0; frame < 65; frame++) await new Promise(requestAnimationFrame);
  });
  await hidden.evaluate(style => style.remove());
  await scroller.evaluate(async element => {
    for (let frame = 0; frame < 4; frame++) await new Promise(requestAnimationFrame);
    if (!element.clientHeight || element.scrollTop) throw new Error('the visible editor must still be clipped');
  });
  await clipped.evaluate(style => style.remove());
  await until(() => scroller.evaluate((element, top) => element.scrollTop === top, top));
  assert.deepEqual(errors, []);
}));

test('a visit that names no place is the file at its top, which the jump after it comes back to', { timeout: 180000 }, () => withWindow('wangcai-editor-jump-top', lists, async ({ home, page, errors }) => {
  const file = join(home, 'long.ts');
  const longLine = (index) => `const line${index} = ${index};`;
  const body = Array.from({ length: 300 }, (_, index) => longLine(index + 1)).join('\n') + '\n';
  await showWritten(page, file, body, longLine(1));
  // A link that names a line of the file already on show is a visit of its own.
  await clickFile(page, { ...visitTo(file), line: 200, column: 1 });
  await landedOn(page, file, longLine(200));
  await page.keyboard.press('Control+o');
  await landedOn(page, file, longLine(1));
  await page.keyboard.press('Control+i');
  await landedOn(page, file, longLine(200));

  // Typing at the visited line keeps a manual scroll while the caret is still visible.
  await page.keyboard.press('i');
  await page.keyboard.type('X');
  await lineShown(page, `X${longLine(200)}`);
  const scroller = shownPanel(page).locator('.cm-scroller');
  const top = await scroller.evaluate(el => {
    const line = el.querySelector('.cm-activeLine');
    el.scrollTop += line.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 3;
    return el.scrollTop;
  });
  await page.keyboard.type('Y');
  await lineShown(page, `XY${longLine(200)}`);
  const after = await scroller.evaluate(el => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.scrollTop)))));
  assert.ok(Math.abs(after - top) < 2, `typing moved the viewport from ${top} to ${after}`);
  assert.deepEqual(errors, []);
}));

test('navigation history recovers its position and follows workspace tab ownership', { timeout: 180000 }, () => withHome('wangcai-editor-recover', { ...lists, tabs: [editorPlugin] }, async ({ home, open }) => {
  let { page, close } = await open();
  const code = join(home, 'first.ts');
  const middle = join(home, 'middle.md');
  const latest = join(home, 'latest.md');
  const recoveredLine = 'const recovered = true;';
  const middleLine = 'middle-body';
  const latestLine = 'latest-body';
  const codeBody = `${firstLine}\n${recoveredLine}\n`;
  const middleBody = `# Middle page\n\n${middleLine}\n`;
  const latestBody = `# Latest page\n\n${latestLine}\n`;
  writeFileSync(code, codeBody);
  writeFileSync(middle, middleBody);
  writeFileSync(latest, latestBody);
  const codeVisit = visitTo(code);
  // A visit that names a place in the file, which the history records as it was given rather than by the line alone.
  const recoveredColumn = 3;
  const recoveredVisit = { ...codeVisit, line: codeBody.split('\n').indexOf(recoveredLine) + 1, column: recoveredColumn };
  const middleVisit = visitTo(middle);
  const latestVisit = visitTo(latest);
  const errors = [];
  collectErrors(page, errors);
  // The window closed and opened again on the same files, which is what the two readings below it start from.
  const reopen = async () => {
    await close();
    ({ page, close } = await open());
    collectErrors(page, errors);
  };
  // Every workspace draws the permanent editor tab once its default content opens, and the clicks below go to it.
  await createWorkspace(page);
  const firstWorkspace = (await openWorkspaces(page))[0].id;
  await editorTab(page).waitFor();
  await openVisit(page, recoveredVisit, recoveredLine);
  await openVisit(page, middleVisit, middleLine);
  await openVisit(page, latestVisit, latestLine);
  await showAfter(page, backButton(page), middleLine);
  assert.deepEqual((await storedHistory(page))[firstWorkspace], { entries: [recoveredVisit, middleVisit, latestVisit], index: 1 });
  await reopen();
  await lineShown(page, middleLine);
  assert.ok(await backButton(page).isEnabled());
  assert.ok(await forwardButton(page).isEnabled());
  await openVisit(page, middleVisit, middleLine);
  await goToPath(shownPanel(page), code);
  await showAfter(page, backButton(page), middleLine);
  await createWorkspace(page);
  const secondWorkspace = (await openWorkspaces(page))[1].id;
  await openVisit(page, latestVisit, latestLine);
  const history = await storedHistory(page);
  assert.deepEqual(history[firstWorkspace], { entries: [recoveredVisit, middleVisit, codeVisit], index: 1 });
  assert.deepEqual(history[secondWorkspace], { entries: [latestVisit], index: 0 });
  await reopen();
  assert.deepEqual(await storedHistory(page), history);
  const workspaces = workspaceTabs(page);
  await workspaces.first().click();
  const onlyTab = editorTab(page);
  await onlyTab.waitFor();
  assert.equal(await onlyTab.count(), 1);
  await showAfter(page, onlyTab, middleLine);
  const back = backButton(page);
  const forward = forwardButton(page);
  assert.ok(await shows(shownPanel(page), middle));
  assert.ok(await back.isEnabled());
  assert.ok(await forward.isEnabled());
  const historyPath = join(home, '.local/share/wangcai/data/editor/history.json');
  const mtimeBefore = statSync(historyPath, { bigint: true }).mtimeNs;
  await showAfter(page, refreshButton(page), middleLine);
  await onlyTab.click();
  // Asking for the history is a read: the file it comes from is not written again for it.
  await storedHistory(page);
  assert.equal(statSync(historyPath, { bigint: true }).mtimeNs, mtimeBefore);
  await showAfter(page, forward, recoveredLine);
  await showAfter(page, back, middleLine);
  await showAfter(page, back, recoveredLine);
  assert.ok(await shows(shownPanel(page), code));
  assert.ok(await back.isDisabled());
  await showFile(shownPanel(page), middle, middleLine);
  assert.ok(await forward.isDisabled());
  assert.deepEqual((await storedHistory(page))[firstWorkspace], {
    entries: [recoveredVisit, middleVisit], index: 1,
  });
  await workspaces.last().click();
  await showAfter(page, onlyTab, latestLine);
  assert.ok(await back.isDisabled());
  assert.ok(await forward.isDisabled());
  await closeWorkspace(workspaces.last());
  await until(async () => (await workspaceTabs(page).count()) === 1);
  await until(async () => !(secondWorkspace in (await storedHistory(page))));
  const remaining = await storedHistory(page);
  assert.ok(!(secondWorkspace in remaining));
  assert.ok(firstWorkspace in remaining);
  // The workspace that is left still has its tab, and the entry it was left on.
  await workspaces.first().click();
  await showAfter(page, editorTab(page), middleLine);
  assert.ok(await back.isEnabled());
  assert.ok(await forward.isDisabled());
  assert.deepEqual(errors, []);
}));

test('a language named in fontSizes reads at that size, and one unnamed keeps font.size', { timeout: 180000 }, () => withWindow('wangcai-editor-fontsizes', { ...lists, tabs: lists.tabs.map((id) => id === editorPlugin ? { id, config: { font: { size: 12 }, fontSizes: { markdown: 16 } } } : id) }, async ({ home, page, errors }) => {
  const note = join(home, 'note.md');
  const code = join(home, 'code.ts');
  writeFileSync(note, '# Sized note\n\n```ts\nconst sample = 1;\n```\n');
  writeFileSync(code, `${firstLine}\n`);
  await openEditorWorkspace(page);
  const sizeOf = (locator = codeContent(shownPanel(page))) => locator.evaluate(element => getComputedStyle(element).fontSize);
  await openVisit(page, visitTo(note), 'Sized note');
  assert.equal(await sizeOf(), '16px');
  assert.equal(await sizeOf(shownPanel(page).locator('.cm-md-codeblock-start')), '16px');
  await showFile(shownPanel(page), code, firstLine);
  assert.equal(await sizeOf(), '12px');
  await showFile(shownPanel(page), note, 'Sized note');
  assert.equal(await sizeOf(), '16px');
  for (const name of ['constructor', 'note.__proto__']) {
    const plain = join(home, name);
    writeFileSync(plain, name);
    await showFile(shownPanel(page), plain, name);
    assert.equal(await sizeOf(), '12px');
  }
  assert.deepEqual(errors, []);
}));

test('the cursor ask answers with the file and line the tab shows', { timeout: 120000 }, () => withWindow('wangcai-editor-cursor', lists, async ({ home, page, errors }) => {
  const code = join(home, 'sample.ts');
  await showWritten(page, code, 'const first = 1;\nconst second = 2;\nconst third = 3;', 'const first');
  await until(() => editorFocused(page));
  await page.keyboard.press('G');
  await lineShown(page, 'const third');
  const cursor = () => page.evaluate(() => window.wangcai.call('request', 'editor', 'status'));
  const last = { ...visitTo(code), line: 3, column: 1 };
  assert.deepEqual(await cursor(), last);
  await clickFile(page, { ...last, line: 9999 });
  await until(async () => Object.values(await storedHistory(page)).some(history => history.entries.length === 2));
  assert.deepEqual(await cursor(), last);
  assert.deepEqual(errors, []);
}));
