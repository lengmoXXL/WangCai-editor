const { test } = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const { backButton, clickFile, closeWorkspace, codeShowing, codeSurface, cursorAt, diagnostics, dismiss, dismissSearch, editorFocused, hoverTips, landedOn, lineBoxes, lineShown, lists, lspDetail, lspDot, machine, notification, noServerReason, placeFileName, placeList, placeRows, placeText, queryApplied, search, searchInput, searchMarks, searchPanel, searchRowEntries, searchRowNamed, selectionMarks, showFile, shownPanel, showWritten, storedHistory, submitSearch, typeInto, waitForPath, workspaceTabs } = require('./editor-ui.cjs');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withWindow } = require('./shared-app.cjs');
const { areaNameAt, flatBody, flatNames, flatServer, languageServers, openRust, openTs, serverFor, treeBody, treeNames, treeServer, messageServer, serverSaid } = require('./lsp-fixtures.cjs');

const shapesName = 'shapes';
const stubName = 'Demo.ts';

const answerToken = 'answer';
const shapeToken = 'Shape';
const squareToken = 'Square';
const areaToken = 'area';
const answerLine = `export const ${answerToken} = 42;`;
const interfaceLine = `export interface ${shapeToken} {`;
const classLine = `export class ${squareToken} implements ${shapeToken} {`;
const subjectLine = `const shape: ${shapeToken} = new ${squareToken}();`;
const firstLine = `const first = ${answerToken};`;
const referencesTitle = '引用';
const implementationsTitle = '实现';
const jumpServer = (mode) => serverFor('typescript', ['node', join(__dirname, 'lsp-jump-server.cjs'), mode]);
const featuresServer = serverFor('typescript', ['node', join(__dirname, 'lsp-features-server.cjs')]);
const wideCompletionServer = serverFor('typescript', ['node', join(__dirname, 'lsp-features-server.cjs'), 'wide-completion']);
const pointServer = serverFor('typescript', ['node', join(__dirname, 'lsp-features-server.cjs'), 'point']);
const slowSignatureServer = serverFor('typescript', ['node', join(__dirname, 'lsp-features-server.cjs'), 'slow-signature']);
// What the jump stub logged so far, which is nothing until the server has been told about a file.
const logged = (home) => existsSync(join(home, 'lsp-events')) ? readFileSync(join(home, 'lsp-events'), 'utf8') : '';
// A view is built a moment after the window says its server is open, so the server hears of its file a moment later.
const openedOn = (home, name) => until(async () => logged(home).includes(`didOpen ${name}`));

const definitionKeys = ['g', 'd'];
const declarationKeys = ['g', 'D'];
const implementationKeys = ['g', 'i'];
const typeDefinitionKeys = ['g', 'T'];
const referencesKeys = ['g', 'r'];
const codeActionKeys = ['g', 'a'];
const jumpBackKey = 'Control+o';
const jumpForwardKey = 'Control+i';
const pickerKey = 'Control+f';
const shapeBlock = `${interfaceLine}\n  ${areaToken}(): number;\n}\n\n${classLine}\n  ${areaToken}(): number {\n    return 4;\n  }\n}`;
const shapesBody = `${answerLine}\n\n${shapeBlock}\n`;
// A type error the server can see at once: its underline says the project has been read, so a jump pressed after it is answered.
const readyLine = "const ready: number = 'x';";
const mainBody = `import { ${shapeToken}, ${squareToken}, ${answerToken} } from "./${shapesName}";\n\n${firstLine}\n${subjectLine}\n${readyLine}\n`;
const openShapes = async (home, page) => {
  const shapes = join(home, `${shapesName}.ts`);
  writeFileSync(shapes, shapesBody);
  const main = await openTs(home, page, mainBody, subjectLine);
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  return { main, shapes };
};

test('references in same-named files show the directories that distinguish them', () => withWindow('wangcai-editor-lsp-paths', lists, async ({ home, page, errors }) => {
  for (const directory of ['left', 'right']) {
    mkdirSync(join(home, directory));
    writeFileSync(join(home, directory, 'use.ts'), 'import { answer } from "../main";\nexport const result = answer;\n');
  }
  await openTs(home, page, answerLine + '\n', answerLine);
  const results = placeList(shownPanel(page), '引用');
  const left = results.getByRole('button', { name: 'left/use.ts 2:23', exact: true });
  const right = results.getByRole('button', { name: 'right/use.ts 2:23', exact: true });
  await until(() => left.isVisible(), {
    act: async () => {
      if (await results.count()) await dismiss(results);
      await pressOn(page, answerLine, answerToken, ...referencesKeys);
    },
    interval: 700,
  });
  await right.click();
  await landedOn(page, join(home, 'right', 'use.ts'), 'export const result = answer;');
  assert.deepEqual(errors, []);
}));

// Where a word is drawn: the editor draws one element per line, so the line is looked for by what it says and the word by
// the box of the character the server is asked about.
const tokenAt = (page, lineText, token) => lineBoxes(page).evaluateAll((lines, [lineText, token]) => {
  const line = lines.find((row) => row.textContent.includes(lineText));
  if (!line) return null;
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  for (let node; node = walker.nextNode();) {
    const at = node.textContent.indexOf(token);
    if (at < 0) continue;
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 1);
    const rect = range.getBoundingClientRect();
    return { x: rect.x + 1, y: rect.y + rect.height / 2 };
  }
  return null;
}, [lineText, token]);

// A tooltip that is already up does not ask again, so the pointer leaves the name and comes back on every attempt; what a
// hover says is read from the tooltip the editor draws over it. An attempt is given half a second, since the next one takes
// the pointer away again and an answer still on its way would be missed.
const hoverUntil = (page, at, phrase) => until(
  async () => (await hoverTips(page).allInnerTexts()).some((text) => text.replace(/\s+/g, ' ').includes(phrase)),
  { act: async () => { await page.mouse.move(at.x, at.y + 40); await page.mouse.move(at.x, at.y); }, interval: 500 },
);

test('a code file hovers and underlines from a language server, which the dot restarts and a closing workspace drops', { timeout: 90000 }, () => withWindow('wangcai-editor-lsp', lists, async ({ home, page, errors }) => {
  // The answer file this case writes beside the one it opens, whose single line is the name they import.
  const answerBody = `${answerLine}\n`;
  writeFileSync(join(home, `${answerToken}.ts`), answerBody);
  // The line that uses the name, and the mistake the server underlines on the line after it.
  const answerUse = `${answerToken};`;
  const typeError = 'TYPE_ERROR';
  const useBody = [`import { ${answerToken} } from "./${answerToken}";`, answerUse, `const value: number = '${typeError}';`, ''].join('\n');
  await openTs(home, page, useBody, typeError);
  const dot = lspDot(shownPanel(page), 'open');
  const detail = lspDetail(shownPanel(page));
  await dot.hover();
  await detail.filter({ hasText: 'typescript-language-server' }).waitFor();
  await page.mouse.move(0, 0);
  // A diagnostic arrives as a marker, which the editor paints as an underline over the offending text.
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  const at = await tokenAt(page, answerUse, answerToken);
  await hoverUntil(page, at, `const ${answerToken}: 42`);
  // A restart drops the server of this file and starts another one, which the view follows: the hover answers again once
  // the new server has been told what the file holds.
  await dot.click();
  await dot.waitFor();
  // The new server answers about the same name again, which the editor shows in the tooltip of that line. A server that
  // has just started knows only the import at first, so what it answers is not judged by the type it has yet to read.
  await hoverUntil(page, at, `import ${answerToken}`);
  // A server started again is a process of its own, which takes its moment to appear where it is looked for.
  await until(() => languageServers(home).length === 1);
  // Closing the workspace takes the server with it: no file of this window is left to need it.
  await closeWorkspace(workspaceTabs(page).first());
  await until(() => !languageServers(home).length);
  assert.deepEqual(errors, []);
}));

test('a hover wider than the page wraps inside it instead of covering the panels beside it', { timeout: 90000 }, () => withWindow('wangcai-editor-lsp-hoverwidth', lists, async ({ home, page, errors }) => {
  const long = 'x'.repeat(160);
  await openTs(home, page, `const msg = '${long}';\n`, 'const msg');
  const at = await tokenAt(page, 'const msg', 'msg');
  await hoverUntil(page, at, 'const msg');
  const tip = await hoverTips(page).first().boundingBox();
  const panel = await shownPanel(page).boundingBox();
  assert.ok(tip.x >= panel.x - 1 && tip.x + tip.width <= panel.x + panel.width + 1);
  assert.ok(tip.y >= panel.y - 1 && tip.y + tip.height <= panel.y + panel.height + 1);
  assert.deepEqual(errors, []);
}));

test('a server message goes over the page as a notification card, which leaves by itself', { timeout: 90000 }, () => withWindow('wangcai-editor-message', messageServer, async ({ home, page, errors }) => {
  const saidLine = 'export const said = 1;';
  const main = join(home, 'main.ts');
  await showWritten(page, main, `${saidLine}\n`, saidLine);
  // The server's own line is said over the page, and not kept in the client's dialog, which waits to be closed.
  const said = notification(page, 'info').filter({ hasText: serverSaid });
  await said.waitFor({ timeout: 60000 });
  assert.equal(await page.locator('.cm-lsp-message').count(), 0);
  // Nothing keeps it up: it goes by itself.
  await said.waitFor({ state: 'detached', timeout: 15000 });
  assert.deepEqual(errors, []);
}));

test('the right-click menu answers definitions, type definitions, and references, its rows are walked with the vim keys, and it stays shut where there is no word', { timeout: 120000 }, () => withWindow('wangcai-editor-menu', lists, async ({ home, page, errors }) => {
  const { main, shapes } = await openShapes(home, page);
  const menu = shownPanel(page).getByRole('menu', { name: '语言服务' });
  // The menu is offered only for a word, and only once the server has answered the handshake, so the click is given again
  // until the menu it asked for is up with the cursor on the line it landed on.
  const openMenu = async (lineText, token) => {
    let at;
    await until(async () => {
      // A menu left by an earlier round would answer the count below at once, so it is closed first.
      if (await menu.count()) await dismiss(menu);
      at = await tokenAt(page, lineText, token);
      if (!at) return false;
      await page.mouse.click(at.x, at.y, { button: 'right' });
      await menu.waitFor({ timeout: 1500 }).catch(() => undefined);
      return (await menu.count()) > 0 && (await cursorAt(page, lineText));
    });
    const box = await menu.boundingBox();
    assert.ok(Math.abs(box.x - at.x) <= 2 && Math.abs(box.y - at.y) <= 2, `menu at ${box.x},${box.y}, click at ${at.x},${at.y}`);
  };
  const clickEntry = (name) => menu.getByRole('menuitem', { name }).click();
  const pick = async (lineText, token, take) => {
    await openMenu(lineText, token);
    await take();
    await menu.waitFor({ state: 'detached' });
  };
  const jump = async (lineText, token, take, path, landedText) => {
    await pick(lineText, token, take);
    await landedOn(page, path, landedText);
  };
  const back = async () => {
    await backButton(page).click();
    await landedOn(page, main, subjectLine);
  };
  // The entries the menu offers for a word the server knows, in the order it offers them.
  const definitionEntry = '转到定义';
  const implementationEntry = '转到实现';
  const typeDefinitionEntry = '转到类型定义';
  const referencesEntry = '查找引用';
  const codeActionEntry = '代码操作';
  const languageMenu = [definitionEntry, implementationEntry, typeDefinitionEntry, referencesEntry, codeActionEntry];
  await openMenu(subjectLine, squareToken);
  assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), languageMenu);
  // The class of a type annotation is a file of its own, which the jump opens at the class with the cursor in it.
  await jump(subjectLine, squareToken, () => clickEntry(definitionEntry), shapes, classLine);
  // The jump is recorded against the file it left.
  const leftEntry = Object.values(await storedHistory(page)).flatMap((history) => history.entries).filter((entry) => entry.path === main).at(-1);
  assert.equal(leftEntry.line, mainBody.split('\n').indexOf(subjectLine) + 1);
  assert.ok(await editorFocused(page));
  await back();
  assert.ok(await editorFocused(page));
  // The type of the annotation is the interface the class implements.
  await jump(subjectLine, shapeToken, () => clickEntry(typeDefinitionEntry), shapes, interfaceLine);
  await back();
  // The menu takes the keys a panel of places takes. The name opened is the annotation, whose definition is the interface
  // and whose implementation is the class, so the two entries land on different lines.
  await jump(subjectLine, shapeToken, async () => {
    await page.keyboard.press('j');
    await page.keyboard.press('Enter');
  }, shapes, classLine);
  await back();
  await pick(firstLine, answerToken, () => clickEntry(referencesEntry));
  const places = placeList(shownPanel(page), referencesTitle);
  await places.waitFor();
  const row = placeRows(places).filter({ hasText: basename(shapes) });
  await row.waitFor();
  const referenced = await placeText(row, shapesBody);
  await row.click();
  await landedOn(page, shapes, referenced);
  assert.ok(await editorFocused(page));
  // The menu follows what the server answers, not where the cursor is: a declaration offers the jumps too.
  await openMenu(answerLine, answerToken);
  assert.deepEqual(await menu.getByRole('menuitem').allTextContents(), languageMenu);
  await dismiss(menu);
  // A menu that must not open is given the moment it would have taken to appear before the absence is asserted.
  const noMenu = async (click) => {
    await click();
    await page.waitForTimeout(500);
    assert.equal(await menu.count(), 0);
  };
  // A right click below the last line opens nothing.
  const editorBox = await codeSurface(shownPanel(page)).boundingBox();
  await noMenu(() => page.mouse.click(editorBox.x + 200, editorBox.y + editorBox.height - 40, { button: 'right' }));
  // A file no language server answers gets no menu at all.
  const notes = join(home, 'notes.txt');
  const notesLine = 'notes';
  const notesBody = `${notesLine}\n`;
  writeFileSync(notes, notesBody);
  await showFile(shownPanel(page), notes, notesLine);
  const plainAt = await tokenAt(page, notesLine, notesLine);
  await noMenu(() => page.mouse.click(plainAt.x, plainAt.y, { button: 'right' }));
  assert.deepEqual(errors, []);
}));

// A click puts the cursor on the name the keys are about, the way a reader would; the keys follow one at a time, since the
// vim layer holds a prefix like `g` open until the next key.
const pressOn = async (page, lineText, token, ...keys) => {
  // The box of the word is asked for until one comes back: its line is drawn a moment after the file is shown.
  let at;
  await until(async () => (at = await tokenAt(page, lineText, token)) !== null);
  await page.mouse.click(at.x, at.y);
  for (const key of keys) { await page.keyboard.press(key); await page.waitForTimeout(60); }
};

// The press is made again until the list is there: a server answers a request only once it has read the file, and its answer
// about a file it has just been told of may name nothing yet.
//
// The click goes with every press, since it is what puts the caret on the word the question is about.
const untilPlace = async (page, title, lineText, token, ...keys) => {
  const list = placeList(shownPanel(page), title);
  await until(async () => (await list.count()) > 0, {
    act: async () => pressOn(page, lineText, token, ...keys),
    // Longer than a double click, which would select that word instead of putting the caret in it.
    interval: 700,
  });
  return list;
};

// The ids the stub logged for one kind of line, in the order it logged them.
const loggedIds = (events, kind) => [...events.matchAll(new RegExp(`^${kind} (\\d+)$`, 'gm'))].map(([, id]) => id);

test('the jump keys ask the server, walk back through where they were made, and open the picker', { timeout: 120000 }, () => withWindow('wangcai-editor-jump-keys', lists, async ({ home, page, errors }) => {
  const { main, shapes } = await openShapes(home, page);
  await pressOn(page, subjectLine, squareToken, ...implementationKeys);
  await landedOn(page, shapes, classLine);
  // The tab's history holds where the key started and where it landed, and the pair is walked both ways.
  await pressOn(page, classLine, squareToken, jumpBackKey);
  await landedOn(page, main, subjectLine);
  await page.keyboard.press(jumpForwardKey);
  await landedOn(page, shapes, classLine);
  await page.keyboard.press(jumpBackKey);
  await landedOn(page, main, subjectLine);
  await pressOn(page, subjectLine, shapeToken, ...typeDefinitionKeys);
  await landedOn(page, shapes, interfaceLine);
  await page.keyboard.press(jumpBackKey);
  await landedOn(page, main, subjectLine);
  // `gd` takes the same road for a definition, and `gr` lists what it found rather than moving the page.
  const places = await untilPlace(page, referencesTitle, firstLine, answerToken, ...referencesKeys);
  // The declaration, the import of it, and the line that uses it.
  assert.equal(await placeRows(places).count(), 3);
  await dismiss(places);
  await pressOn(page, firstLine, answerToken, ...definitionKeys);
  await landedOn(page, shapes, answerLine);
  // `<C-f>` opens the picker, which owns the keyboard until it is dismissed.
  await pressOn(page, answerLine, answerToken, pickerKey);
  await searchPanel(page).waitFor();
  await dismissSearch(page);
  assert.deepEqual(errors, []);
}));

test('gD asks the server for a declaration while gT asks for a type definition', { timeout: 120000 }, () => withWindow('wangcai-editor-declaration', featuresServer, async ({ home, page, errors }) => {
  const firstLine = 'const target = value;';
  const main = await openTs(home, page, `${firstLine}\nconst declaration = 1;\nconst type = 2;\n`, firstLine);
  await pressOn(page, firstLine, 'value', ...declarationKeys);
  await landedOn(page, main, 'const declaration = 1;');
  await page.keyboard.press(jumpBackKey);
  await landedOn(page, main, firstLine);
  await pressOn(page, firstLine, 'value', ...typeDefinitionKeys);
  await landedOn(page, main, 'const type = 2;');
  await page.keyboard.press(jumpBackKey);
  await landedOn(page, main, firstLine);
  await pressOn(page, firstLine, 'value', ...implementationKeys);
  await landedOn(page, main, 'const declaration = 1;');
  const events = logged(home);
  assert.match(events, /^declaration$/m);
  assert.match(events, /^typeDefinition$/m);
  assert.match(events, /^implementation$/m);
  assert.deepEqual(errors, []);
}));

test('typing in insert mode completes names from the language server', { timeout: 120000 }, () => withWindow('wangcai-editor-completion', wideCompletionServer, async ({ home, page, errors }) => {
  const line = 'const result = ';
  const main = await openTs(home, page, `${line}\n`, line);
  await until(() => editorFocused(page));
  await page.keyboard.press('A');
  await page.keyboard.type('va');
  const popup = shownPanel(page).locator('.cm-tooltip-autocomplete');
  await popup.waitFor({ timeout: 15000 });
  await popup.getByText('answerValue', { exact: true }).waitFor();
  const info = popup.locator('.cm-completionInfo');
  await info.waitFor({ timeout: 15000 });
  assert.equal(await popup.evaluate((element) => getComputedStyle(element).overflow), 'visible');
  assert.match(await info.getAttribute('class'), /cm-completionInfo-(below|above)/);
  const [listBox, infoBox] = await Promise.all([popup.boundingBox(), info.boundingBox()]);
  const separate = infoBox.x >= listBox.x + listBox.width || infoBox.x + infoBox.width <= listBox.x
    || infoBox.y >= listBox.y + listBox.height || infoBox.y + infoBox.height <= listBox.y;
  assert.ok(separate, `completion info ${JSON.stringify(infoBox)} overlaps list ${JSON.stringify(listBox)}`);
  await page.keyboard.press('Enter');
  await codeShowing(shownPanel(page), `${line}answerValue`).waitFor();
  await page.keyboard.press('Escape');
  await until(() => readFileSync(main, 'utf8').includes('const result = answerValue'));
  assert.match(logged(home), /^completion /m);
  assert.deepEqual(errors, []);
}));

test('Backspace deletes the character before a diagnostic point at the caret while inserting', { timeout: 120000 }, () => withWindow('wangcai-editor-point-backspace', pointServer, async ({ home, page, errors }) => {
  const line = 'const result = 42;';
  const main = await openTs(home, page, `${line}\n`, line);
  await shownPanel(page).locator('.cm-lintPoint').first().waitFor({ state: 'attached', timeout: 60000 });
  await lineBoxes(shownPanel(page)).filter({ hasText: line }).click();
  await page.keyboard.press('A');
  await page.keyboard.press('Backspace');
  await until(() => readFileSync(main, 'utf8').startsWith('const result = 42\n'));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Backspace');
  await lineBoxes(shownPanel(page)).filter({ hasText: 'const result = 42' }).waitFor();
  await page.keyboard.press('x');
  await until(() => readFileSync(main, 'utf8').startsWith('const result = 2\n'));
  const box = await lineBoxes(shownPanel(page)).filter({ hasText: 'const result = 2' }).boundingBox();
  await page.mouse.move(box.x + 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 80, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await selectionMarks(shownPanel(page)).count()) > 0);
  assert.deepEqual(errors, []);
}));

test('typing a call parenthesis shows signature help', { timeout: 120000 }, () => withWindow('wangcai-editor-signature', featuresServer, async ({ home, page, errors }) => {
  const line = 'const result = greet';
  await openTs(home, page, `${line}\n`, line);
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  await until(() => editorFocused(page));
  await page.keyboard.press('A');
  await page.keyboard.type('(');
  await codeShowing(shownPanel(page), 'const result = greet(').waitFor();
  const tips = shownPanel(page).locator('.cm-tooltip');
  await until(async () => (await tips.allInnerTexts()).some((text) => text.replace(/\s+/g, ' ').includes('greet(name: string, times: number): void')), { timeout: 15000 });
  assert.match(logged(home), /^signatureHelp$/m);
  await page.keyboard.press('Escape');
  await until(() => shownPanel(page).locator('.cm-lsp-signature-tooltip').count().then(n => n === 0));
  assert.deepEqual(errors, []);
}));

test('leaving insert mode before signature help answers does not show it', { timeout: 120000 }, () => withWindow('wangcai-editor-signature-pending', slowSignatureServer, async ({ home, page, errors }) => {
  const line = 'const result = greet';
  await openTs(home, page, `${line}\n`, line);
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  await until(() => editorFocused(page));
  await page.keyboard.press('A');
  await page.keyboard.type('(');
  await until(() => logged(home).includes('signatureHelp'));
  await page.keyboard.press('Escape');
  await until(() => logged(home).includes('signatureReply'), { timeout: 10000 });
  await page.waitForTimeout(200);
  assert.equal(await shownPanel(page).locator('.cm-lsp-signature-tooltip').count(), 0);
  assert.deepEqual(errors, []);
}));

test('Escape cancels signature help requested outside insert mode', { timeout: 120000 }, () => withWindow('wangcai-editor-signature-normal-pending', slowSignatureServer, async ({ home, page, errors }) => {
  const line = 'const result = greet';
  await openTs(home, page, `${line}\n`, line);
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  await until(() => editorFocused(page));
  const events = (name) => (logged(home).match(new RegExp(`^${name}$`, 'gm')) ?? []).length;
  await page.keyboard.press('Meta+Shift+Space');
  await until(() => events('signatureHelp') === 1);
  await page.keyboard.press('v');
  await until(async () => (await selectionMarks(shownPanel(page)).count()) > 0);
  await page.keyboard.press('Escape');
  await until(async () => (await selectionMarks(shownPanel(page)).count()) === 0);
  await until(() => events('signatureReply') === 1, { timeout: 10000 });
  await page.waitForTimeout(200);
  assert.equal(await shownPanel(page).locator('.cm-lsp-signature-tooltip').count(), 0);
  await page.keyboard.press('Meta+Shift+Space');
  await until(() => events('signatureHelp') === 2);
  await page.keyboard.press('R');
  await page.keyboard.press('Escape');
  await until(() => events('signatureReply') === 2, { timeout: 10000 });
  await page.waitForTimeout(200);
  assert.equal(await shownPanel(page).locator('.cm-lsp-signature-tooltip').count(), 0);
  assert.deepEqual(errors, []);
}));

test('Escape closes active completion together with signature help', { timeout: 120000 }, () => withWindow('wangcai-editor-completion-signature', featuresServer, async ({ home, page, errors }) => {
  const line = 'const result = greet';
  await openTs(home, page, `${line}\n`, line);
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  await until(() => editorFocused(page));
  await page.keyboard.press('A');
  await page.keyboard.type('(');
  const panel = shownPanel(page);
  await panel.locator('.cm-lsp-signature-tooltip').waitFor({ timeout: 15000 });
  await page.keyboard.type('va');
  const popup = panel.locator('.cm-tooltip-autocomplete');
  await popup.waitFor({ timeout: 15000 });
  const info = popup.locator('.cm-completionInfo');
  await info.waitFor({ timeout: 15000 });
  assert.match(await info.getAttribute('class'), /cm-completionInfo-(left|right)/);
  const [listBox, infoBox] = await Promise.all([popup.boundingBox(), info.boundingBox()]);
  const separate = infoBox.x >= listBox.x + listBox.width || infoBox.x + infoBox.width <= listBox.x
    || infoBox.y >= listBox.y + listBox.height || infoBox.y + infoBox.height <= listBox.y;
  assert.ok(separate, `completion info ${JSON.stringify(infoBox)} overlaps list ${JSON.stringify(listBox)}`);
  await page.keyboard.press('Escape');
  await popup.waitFor({ state: 'detached' });
  await until(() => panel.locator('.cm-lsp-signature-tooltip').count().then(n => n === 0));
  assert.deepEqual(errors, []);
}));

test('code actions list quick fixes and source actions, resolve, and apply edits', { timeout: 180000 }, () => withWindow('wangcai-editor-code-actions', featuresServer, async ({ home, page, errors }) => {
  const line = 'const oldName = 1;';
  const main = await openTs(home, page, `${line}\nconst other = 2;\n`, line);
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  const openPicker = async (text, token) => {
    await pressOn(page, text, token, ...codeActionKeys);
    const dialog = placeList(shownPanel(page), '代码操作');
    await dialog.waitFor({ timeout: 15000 });
    return dialog;
  };
  const pick = async (dialog, title) => {
    await placeRows(dialog).filter({ hasText: title }).click();
    await dialog.waitFor({ state: 'detached' });
  };
  const first = await openPicker(line, 'oldName');
  assert.deepEqual((await placeRows(first).allInnerTexts()).map((text) => text.trim()), [
    'Replace oldName with freshName', 'Insert resolved marker', 'Organize Imports', 'Fix all',
  ]);
  await pick(first, 'Replace oldName with freshName');
  await codeShowing(shownPanel(page), 'const freshName = 1;').waitFor();
  await until(() => readFileSync(main, 'utf8').includes('const freshName = 1;'));
  const second = await openPicker('const freshName = 1;', 'freshName');
  await pick(second, 'Insert resolved marker');
  await codeShowing(shownPanel(page), '// resolved').waitFor();
  await until(() => readFileSync(main, 'utf8').includes('// resolved'));
  assert.match(logged(home), /^resolve /m);
  assert.match(logged(home), /^command demo\.apply$/m);
  const third = await openPicker('const freshName = 1;', 'freshName');
  await pick(third, 'Organize Imports');
  await codeShowing(shownPanel(page), 'import { answerValue } from "./answer";').waitFor();
  await until(() => readFileSync(main, 'utf8').includes('import { answerValue } from "./answer";'));
  const events = logged(home);
  assert.match(events, /"only":\["source\.organizeImports","source\.fixAll"\]/);
  assert.match(events, /demo diagnostic/);
  assert.deepEqual(errors, []);
}));

test('going back to a file reuses the document the server already has open', { timeout: 120000 }, () => withWindow('wangcai-editor-jump-document', jumpServer('answer'), async ({ home, page, errors }) => {
  const target = join(home, 'target.ts');
  writeFileSync(target, `export const ${answerToken} = 42;\n`);
  const main = await openTs(home, page, 'import { answer } from "./target";\nconst use = answer;\n', 'const use = answer;');
  await openedOn(home, 'main.ts');
  for (let round = 0; round < 2; round++) {
    await pressOn(page, 'const use = answer;', answerToken, ...definitionKeys);
    await landedOn(page, target, `export const ${answerToken} = 42;`);
    if (round === 0) {
      await page.keyboard.press(jumpBackKey);
      await landedOn(page, main, 'const use = answer;');
    }
  }
  const events = () => logged(home).trim().split('\n');
  const documents = () => events().filter((event) => event.startsWith('didOpen') || event.startsWith('didClose'));
  // The document stays open across the round trip, while each jump still asks the server.
  assert.deepEqual(documents(), ['didOpen main.ts', 'didOpen target.ts']);
  assert.equal(events().filter((event) => event.startsWith('request')).length, 2);
  // Once the file has been left for the whole retention window, the server is told to close it.
  await until(async () => documents().includes('didClose main.ts'), { timeout: 90000, unbounded: true });
  assert.deepEqual(documents(), ['didOpen main.ts', 'didOpen target.ts', 'didClose main.ts']);
  assert.deepEqual(errors, []);
}));

test('moving the cursor cancels a jump the server has not answered yet', { timeout: 120000 }, () => withWindow('wangcai-editor-jump-cancel', jumpServer('cancel'), async ({ home, page, errors }) => {
  const main = await openTs(home, page, 'const use = answer;\nconst other = 1;\n', 'const use = answer;');
  await pressOn(page, 'const use = answer;', answerToken, ...definitionKeys);
  const events = () => logged(home);
  await until(async () => events().includes('request'));
  await page.keyboard.press('j');
  await until(async () => events().includes('cancel'));
  assert.deepEqual(loggedIds(events(), 'cancel'), loggedIds(events(), 'request'));
  assert.equal(await shownPanel(page).locator('input').first().inputValue(), main);
  assert.deepEqual(errors, []);
}));

test('leaving the file cancels a jump the server has not answered yet', { timeout: 120000 }, () => withWindow('wangcai-editor-jump-leave', jumpServer('cancel'), async ({ home, page, errors }) => {
  const target = join(home, 'target.ts');
  writeFileSync(target, `export const ${answerToken} = 42;\n`);
  await openTs(home, page, 'const use = answer;\nconst other = 1;\n', 'const use = answer;');
  await pressOn(page, 'const use = answer;', answerToken, ...definitionKeys);
  const events = () => logged(home);
  await until(async () => events().includes('request'));
  await clickFile(page, { type: 'file', machine, path: target });
  await until(async () => events().includes('cancel'));
  assert.deepEqual(loggedIds(events(), 'cancel'), loggedIds(events(), 'request'));
  assert.deepEqual(errors, []);
}));

test('a report that arrives while the file is kept open with no view is shown once the file is back', { timeout: 120000 }, () => withWindow('wangcai-editor-jump-report', jumpServer('late'), async ({ home, page, errors }) => {
  const target = join(home, 'target.ts');
  writeFileSync(target, `export const ${answerToken} = 42;\n`);
  const main = await openTs(home, page, 'const use = answer;\n', 'const use = answer;');
  await openedOn(home, 'main.ts');
  await clickFile(page, { type: 'file', machine, path: target });
  await landedOn(page, target, `export const ${answerToken} = 42;`);
  // The server reports on the file it still holds once another file is opened, which the client does only after the
  // view of it is gone.
  await until(async () => logged(home).includes('publish main.ts'));
  await clickFile(page, { type: 'file', machine, path: main });
  await waitForPath(shownPanel(page), main);
  const mark = diagnostics(shownPanel(page)).first();
  await mark.waitFor();
  assert.equal(await mark.textContent(), 'con');
  assert.deepEqual(errors, []);
}));

test('a server that takes no changes reads a file again when it is back', { timeout: 120000 }, () => withWindow('wangcai-editor-jump-once', jumpServer('once'), async ({ home, page, errors }) => {
  const target = join(home, 'target.ts');
  writeFileSync(target, `export const ${answerToken} = 42;\n`);
  const main = await openTs(home, page, 'const use = answer;\n', 'const use = answer;');
  await openedOn(home, 'main.ts');
  await clickFile(page, { type: 'file', machine, path: target });
  await landedOn(page, target, `export const ${answerToken} = 42;`);
  await clickFile(page, { type: 'file', machine, path: main });
  await waitForPath(shownPanel(page), main);
  const events = () => logged(home).trim().split('\n');
  await until(async () => events().filter((event) => event === 'didOpen main.ts').length === 2);
  // Nothing is kept for it: each file is closed when it is left and opened again when it is back.
  assert.deepEqual(events().filter((event) => event.startsWith('didOpen') || event.startsWith('didClose')), ['didOpen main.ts', 'didClose main.ts', 'didOpen target.ts', 'didClose target.ts', 'didOpen main.ts']);
  assert.deepEqual(errors, []);
}));

test('an edit the server was not told about closes the kept document and opens it again with what the file now says', { timeout: 120000 }, () => withWindow('wangcai-editor-jump-edit', jumpServer('answer'), async ({ home, page, errors }) => {
  const target = join(home, 'target.ts');
  writeFileSync(target, `export const ${answerToken} = 42;\n`);
  const main = await openTs(home, page, 'const use = answer;\n', 'const use = answer;');
  await openedOn(home, 'main.ts');
  // The editor's debounced sync is frozen, so the edit is still unsent when the file is left.
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await until(() => editorFocused(page));
  await page.keyboard.press('i');
  await page.keyboard.type('const typed = 1;');
  await clickFile(page, { type: 'file', machine, path: target });
  await landedOn(page, target, `export const ${answerToken} = 42;`);
  await clickFile(page, { type: 'file', machine, path: main });
  await waitForPath(shownPanel(page), main);
  await lineShown(page, 'const typed = 1;');
  const events = () => logged(home).trim().split('\n');
  await until(async () => events().at(-1)?.includes('const typed = 1;'));
  assert.deepEqual(events().filter((event) => event.startsWith('didOpen') || event.startsWith('didClose')), ['didOpen main.ts', 'didOpen target.ts', 'didClose main.ts', 'didOpen main.ts']);
  assert.deepEqual(errors, []);
}));

test('Back from a definition restores the viewport of the visit that requested it', { timeout: 120000 }, () => withWindow('wangcai-editor-definition-back', lists, async ({ home, page, errors }) => {
  const shapes = join(home, `${shapesName}.ts`);
  writeFileSync(shapes, answerLine);
  const first = `import { ${answerToken} } from "./${shapesName}";`;
  const line = 230;
  const main = await openTs(home, page, `${first}\n${readyLine}\n${'\n'.repeat(line - 3)}${firstLine}\n${'\n'.repeat(60)}`, first);
  await diagnostics(shownPanel(page)).first().waitFor({ timeout: 60000 });
  await clickFile(page, { type: 'file', machine, path: main, line });
  await landedOn(page, main, firstLine);
  const scroller = shownPanel(page).locator('.cm-scroller');
  await until(() => scroller.evaluate(el => el.scrollTop > el.clientHeight));
  const top = await scroller.evaluate(el => {
    const caret = el.querySelector('.cm-activeLine').getBoundingClientRect();
    el.scrollTop += caret.top - el.getBoundingClientRect().top - el.clientHeight / 4;
    return el.scrollTop;
  });
  const [server] = languageServers(home);
  assert.ok(server);
  process.kill(Number(server), 'SIGSTOP');
  try {
    await pressOn(page, firstLine, answerToken, ...definitionKeys);
    // The viewport moves on while the answer is still on its way, so where the visit asked from is not where it ended up.
    await scroller.evaluate(el => { el.scrollTop += 200; });
  } finally { process.kill(Number(server), 'SIGCONT'); }
  await landedOn(page, shapes, answerLine);
  await page.keyboard.press(jumpBackKey);
  await until(() => scroller.evaluate((el, top) => Math.abs(el.scrollTop - top) <= 1, top), { timeout: 10000 });
  await landedOn(page, main, firstLine);
  assert.deepEqual(errors, []);
}));

test('the search box offers the symbols of the file the tab is on', { timeout: 90000 }, () => withWindow('wangcai-editor-symbols', lists, async ({ home, page, errors }) => {
  const computeToken = 'computeTotal';
  const counterToken = 'counter';
  const bodyClassToken = 'BodyClass';
  const sameToken = 'Same';
  const echoToken = 'echo';
  const symbolsBody = `${answerLine}\n\nlet ${counterToken} = 0;\n\nexport function ${computeToken}() {\n  class ${bodyClassToken} {}\n  return ${counterToken};\n}\n\n${shapeBlock}\n\nexport namespace ${sameToken} {\n  export namespace ${sameToken} {\n    export function ${echoToken}() {}\n  }\n}\n`;
  const main = await openTs(home, page, symbolsBody, computeToken);
  // A leading @ asks the file's server for its symbols, and a row jumps into the declaration it names.
  await search(page, `@${shapeToken}`);
  await searchRowNamed(page, shapeToken).waitFor({ timeout: 60000 });
  await submitSearch(page);
  await landedOn(page, main, interfaceLine);
  await search(page, '@');
  await searchRowNamed(page, areaToken).first().waitFor({ timeout: 60000 });
  assert.equal(await searchRowNamed(page, answerToken).count(), 1);
  assert.equal(await searchRowNamed(page, computeToken).count(), 1);
  assert.equal(await searchRowNamed(page, counterToken).count(), 0);
  assert.equal(await searchRowNamed(page, bodyClassToken).count(), 0);
  const entries = await searchRowEntries(page);
  assert.deepEqual(entries.filter((row) => row.text === areaToken), [
    { text: areaToken, depth: 1, holder: shapeToken },
    { text: areaToken, depth: 1, holder: squareToken },
  ]);
  assert.deepEqual(entries.filter((row) => row.text === sameToken), [
    { text: sameToken, depth: 0, holder: undefined },
    { text: sameToken, depth: 1, holder: sameToken },
  ]);
  assert.deepEqual(entries.find((row) => row.text === echoToken), { text: echoToken, depth: 2, holder: sameToken });
  await dismissSearch(page);
  assert.deepEqual(errors, []);
}));

test('a server that answers with a tree has its members listed under the holder they sit in', { timeout: 90000 }, () => withWindow('wangcai-editor-tree-symbols', treeServer, async ({ home, page, errors }) => {
  const demo = join(home, stubName);
  await showWritten(page, demo, treeBody);
  const areaRow = searchRowNamed(page, treeNames.area);
  assert.equal(await areaRow.count(), 0);
  await search(page, '@');
  await areaRow.waitFor({ timeout: 60000 });
  const unlisted = [treeNames.local, treeNames.value];
  for (const name of Object.values(treeNames)) {
    assert.equal(await searchRowNamed(page, name).count(), unlisted.includes(name) ? 0 : 1, name);
  }
  const entries = await searchRowEntries(page);
  assert.deepEqual(entries.find((row) => row.text === treeNames.area), { text: treeNames.area, depth: 2, holder: treeNames.shape });
  assert.deepEqual(entries.find((row) => row.text === treeNames.run), { text: treeNames.run, depth: 1, holder: treeNames.module });
  await searchInput(page).fill(`@${treeNames.area}`);
  await queryApplied(page);
  assert.deepEqual(await searchRowEntries(page), [
    { text: treeNames.space, depth: 0, holder: undefined },
    { text: treeNames.shape, depth: 1, holder: treeNames.space },
    { text: treeNames.area, depth: 2, holder: treeNames.shape },
  ]);
  assert.deepEqual(await searchMarks(searchRowNamed(page, treeNames.space)), []);
  assert.deepEqual(await searchMarks(searchRowNamed(page, treeNames.shape)), []);
  assert.equal(await areaRow.getAttribute('aria-current'), 'true');
  await submitSearch(page);
  // Typing checks the exact cursor column; seeing the line alone would miss an incorrect selectionRange.
  const nameLineText = treeBody.split('\n')[areaNameAt.line];
  await landedOn(page, demo, nameLineText);
  const typedChar = 'X';
  await typeInto(page, typedChar);
  await codeShowing(shownPanel(page), `${nameLineText.slice(0, areaNameAt.character)}${typedChar}${nameLineText.slice(areaNameAt.character)}`).waitFor();
  assert.deepEqual(errors, []);
}));

test('switching to @ after a file preview finds symbols in the file where Ctrl+F was opened', { timeout: 90000 }, () => withWindow('wangcai-editor-preview-symbols', lists, async ({ home, page, errors }) => {
  const origin = join(home, 'editing.ts');
  const other = 'preview.txt';
  const otherText = 'another file';
  const name = 'originFunction';
  const declaration = `export function ${name}() {}`;
  writeFileSync(join(home, other), otherText);
  await showWritten(page, origin, `${answerLine}\n${declaration}\n`, declaration);
  await lspDot(shownPanel(page), 'open').waitFor();
  await until(() => editorFocused(page));
  await page.keyboard.press(pickerKey);
  const preview = searchRowNamed(page, other);
  await until(async () => {
    await preview.hover();
    return await preview.getAttribute('aria-current') === 'true';
  });
  await codeShowing(shownPanel(page), otherText).waitFor();
  await page.keyboard.type(`@${name}`);
  await searchRowNamed(page, name).waitFor({ timeout: 10000 });
  await landedOn(page, origin, declaration);
  await dismissSearch(page);
  await landedOn(page, origin, answerLine);
  assert.deepEqual(errors, []);
}));

test('a flat answer files each entry under the holder it names, as the tree form does', { timeout: 90000 }, () => withWindow('wangcai-editor-flat-symbols', flatServer, async ({ home, page, errors }) => {
  await showWritten(page, join(home, stubName), flatBody);
  await search(page, '@');
  await searchRowNamed(page, flatNames.area).waitFor({ timeout: 60000 });
  assert.deepEqual(await searchRowEntries(page), [
    { text: flatNames.inner, depth: 0, holder: undefined },
    { text: flatNames.inner, depth: 1, holder: flatNames.inner },
    { text: flatNames.area, depth: 1, holder: flatNames.inner },
    { text: flatNames.alone, depth: 0, holder: undefined },
    { text: flatNames.stand, depth: 1, holder: flatNames.alone },
  ]);
  await dismissSearch(page);
  assert.deepEqual(errors, []);
}));

test('an implementation jump lists every place the server found, and the row opened is the one clicked', { timeout: 120000 }, () => withWindow('wangcai-editor-implementations', lists, async ({ home, page, errors }) => {
  // An interface and two classes implementing it, so a jump has more than one place to offer.
  const circleToken = 'Circle';
  const twoShapes = `${shapeBlock}\n\nexport class ${circleToken} implements ${shapeToken} {\n  ${areaToken}(): number {\n    return 3;\n  }\n}\n`;
  const main = await openTs(home, page, twoShapes, areaToken);
  const rows = placeRows(await untilPlace(page, implementationsTitle, interfaceLine, shapeToken, ...implementationKeys));
  assert.equal(await rows.count(), 2);
  // The row opened is the one clicked, rather than whichever place the server named first.
  const second = rows.nth(1);
  const text = await placeText(second, twoShapes);
  await second.click();
  await landedOn(page, main, text);
  assert.deepEqual(errors, []);
}));

test('the list of references is walked with the vim keys and opened with Enter', { timeout: 120000 }, () => withWindow('wangcai-editor-reference-keys', lists, async ({ home, page, errors }) => {
  const { main, shapes } = await openShapes(home, page);
  const focusIndex = (rows) => rows.evaluateAll((all) => all.indexOf(document.activeElement));
  const walk = async (rows, key, at) => {
    await page.keyboard.press(key);
    await until(async () => (await focusIndex(rows)) === at);
  };
  // The references of the answer on the first line, which both openings below ask for.
  const openReferences = () => untilPlace(page, referencesTitle, firstLine, answerToken, ...referencesKeys);
  const places = await openReferences();
  const rows = placeRows(places);
  assert.equal(await focusIndex(rows), 0);
  await walk(rows, 'j', 1);
  await walk(rows, 'k', 0);
  // A panel closed without opening anything gives the keys back: the row that held them went with it.
  await dismiss(places);
  assert.ok(await editorFocused(page));
  // The panel opened again, and the row below the first, which is the one Enter is to open.
  const reopened = await openReferences();
  const reopenedRows = placeRows(reopened);
  await walk(reopenedRows, 'j', 1);
  const second = reopenedRows.nth(1);
  const opened = { [basename(main)]: { path: main, body: mainBody }, [basename(shapes)]: { path: shapes, body: shapesBody } };
  const file = opened[await placeFileName(second)];
  const text = await placeText(second, file.body);
  await page.keyboard.press('Enter');
  await reopened.waitFor({ state: 'detached' });
  await landedOn(page, file.path, text);
  // The keys come back with the text as well, whether the jump rebuilt the view or landed in the file already shown.
  assert.ok(await editorFocused(page));
  assert.deepEqual(errors, []);
}));

// A command this machine does not have, which a case gives a language's server so that it cannot start.
const missingCommand = 'no-such-language-server';

test('a language with no server on this machine says so on its dot, and the page stays quiet', { timeout: 120000 }, () => withWindow('wangcai-editor-missing-server', serverFor('rust', [missingCommand]), async ({ home, page, errors }) => {
  await openRust(home, page);
  // The reason a server is not there is read on the dot, and the page raises nothing of its own about it.
  assert.match(await noServerReason(page), new RegExp(missingCommand));
  assert.equal(await notification(page).count(), 0);
  assert.deepEqual(errors, []);
}));

test('a java file is read as java, so the command java names is the one it asks about', { timeout: 120000 }, () => withWindow('wangcai-editor-java-server', serverFor('java', [missingCommand]), async ({ home, page, errors }) => {
  await showWritten(page, join(home, 'Demo.java'), '');
  // The language the file is read as is what picks the entry, so a file read as anything else asks about another command.
  assert.match(await noServerReason(page), new RegExp(missingCommand));
  assert.deepEqual(errors, []);
}));

// Markdown is served by markdown-oxide: a wiki link jumps to the note it names, and the headings are the symbols the
// picker lists, nested under the heading they sit in.
test('markdown jumps over a link and lists its headings as symbols', { timeout: 120000 }, () => withWindow('wangcai-editor-lsp-markdown', lists, async ({ home, page, errors }) => {
  // The notes sit in separate folders under the workspace: the server indexes all of it, so a link crosses folders.
  mkdirSync(join(home, 'vault'), { recursive: true });
  const beta = join(home, 'vault', 'Beta.md');
  writeFileSync(beta, '# Beta\n\ntext\n');
  mkdirSync(join(home, 'notes'), { recursive: true });
  const alpha = join(home, 'notes', 'Alpha.md');
  const linkLine = 'see [[Beta]] here';
  await showWritten(page, alpha, `# Alpha\n\n${linkLine}\n\n## Sub\n`, 'Alpha');
  await lspDot(shownPanel(page), 'open').waitFor({ timeout: 60000 });
  await search(page, '@');
  await searchRowNamed(page, 'Sub').waitFor({ timeout: 60000 });
  assert.deepEqual(await searchRowEntries(page), [
    { text: 'Alpha', depth: 0, holder: undefined },
    { text: 'Sub', depth: 1, holder: 'Alpha' },
  ]);
  await searchRowNamed(page, 'Sub').click();
  await landedOn(page, alpha, '## Sub');
  await lineBoxes(shownPanel(page)).nth(2).click();
  await pressOn(page, linkLine, 'Beta', ...definitionKeys);
  await landedOn(page, beta, '# Beta');
  assert.deepEqual(errors, []);
}));
