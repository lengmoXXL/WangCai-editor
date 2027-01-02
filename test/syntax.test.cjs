const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { dirname, join } = require('node:path');
const { once } = require('node:events');
const { until } = require('@lengmoxxl/wangcai-testkit');
const { withHome, withWindow } = require('./shared-app.cjs');
const { clickFile, collectErrors, editorTab, lineBoxes, lists, machine, notification, openEditorWorkspace, shownPanel, showWritten } = require('./editor-ui.cjs');
const previousLanguageTable = require('./fixtures/tree-sitter-defaults-before-expansion.json');

test('a configured grammar loads automatically and stays available across launches', { timeout: 120000 }, () => withHome('wangcai-editor-syntax', lists, async ({ home, open }) => {
  const { page, close } = await open();
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  const file = join(home, 'Examplefile');
  const contents = 'const x = "中文😀";\n';
  const highlights = '"const" @keyword\n(string) @string\n';
  await showWritten(page, file, contents, 'const x');
  const data = join(home, '.local/share/wangcai/data/editor');
  const config = join(data, 'tree-sitter.json');
  const languages = JSON.parse(readFileSync(config, 'utf8'));
  const grammar = createHash('sha256').update(languages.javascript.wasm).digest('hex');
  const wasm = readFileSync(join(__dirname, '../.tree-sitter-build', grammar));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const panel = shownPanel(page);
  const badge = panel.getByRole('status', { name: '语法高亮' });
  const detail = panel.locator('.editor-syntax-detail');
  const ready = badge.and(panel.locator('[data-state="ready"]'));
  const loading = badge.and(panel.locator('[data-state="loading"]'));
  const missing = badge.and(panel.locator('[data-state="pending"]'));
  const color = () => badge.evaluate(element => getComputedStyle(element).color);
  const keywords = (page) => shownPanel(page).locator('.cm-content span').filter({ hasText: /^const$/ });
  try {
    assert.equal(await keywords(page).count(), 0);
    assert.equal(await badge.count(), 0);
    writeFileSync(join(data, 'highlights.scm'), highlights);
    languages.custom = { names: ['Examplefile', 'wc'], wasm: `http://127.0.0.1:${server.address().port}/grammar.wasm`, queries: ['highlights.scm'] };
    languages.unrelated = { names: ['unknownfile'], wasm: 'missing.wasm' };
    writeFileSync(config, JSON.stringify(languages));
    const editor = await shownPanel(page).locator('.cm-content').elementHandle();
    const requested = once(server, 'request');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await loading.waitFor();
    assert.equal(await badge.textContent(), 'WC');
    assert.equal(await badge.evaluate(element => getComputedStyle(element).animationName), 'editor-syntax-loading');
    const grey = await color();
    await badge.hover();
    await detail.filter({ hasText: 'custom · 正在加载 Tree-sitter' }).waitFor();
    const [, response] = await requested;
    response.end(wasm);
    await ready.waitFor();
    await keywords(page).waitFor();
    await detail.filter({ hasText: /^custom · Tree-sitter 已加载$/ }).waitFor();
    assert.notEqual(await color(), grey);
    assert.equal(await badge.evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)');
    assert.equal(await notification(page, 'error').count(), 0);
    assert.ok(await editor.evaluate(element => element.isConnected));

    writeFileSync(join(data, 'highlights.scm'), '(nonexistent_node) @keyword\n');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await missing.waitFor();
    await detail.filter({ hasText: /^custom · Tree-sitter 未加载$/ }).waitFor();
    await notification(page, 'error').filter({ hasText: /加载 Tree-sitter 失败[\s\S]*custom/ }).waitFor();
    assert.equal(await color(), grey);
    assert.equal(await keywords(page).count(), 1);

    const original = languages.custom.names;
    languages.custom.names = ['unused'];
    languages.replacement = { names: original, wasm: `http://127.0.0.1:${server.address().port}/missing.wasm` };
    writeFileSync(config, JSON.stringify(languages));
    const replacement = once(server, 'request');
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    const [, missingWasm] = await replacement;
    assert.equal(await keywords(page).count(), 1);
    missingWasm.writeHead(404).end();
    await notification(page, 'error').filter({ hasText: /加载 Tree-sitter 失败[\s\S]*HTTP 404/ }).waitFor();
    assert.equal(await keywords(page).count(), 1);
    languages.custom.names = original;
    delete languages.replacement;
    writeFileSync(config, JSON.stringify(languages));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  writeFileSync(join(data, 'highlights.scm'), highlights);
  await close();
  const restored = await open();
  await editorTab(restored.page).waitFor();
  await clickFile(restored.page, { type: 'file', machine, path: file });
  await keywords(restored.page).waitFor();
  const restoredPanel = shownPanel(restored.page);
  await restoredPanel.getByRole('status', { name: '语法高亮' }).hover();
  await restoredPanel.getByRole('tooltip').filter({ hasText: /^custom · Tree-sitter 已加载$/ }).waitFor();
}));

test('embedded HTML code is coloured and Vim keeps indentation on new lines', { timeout: 120000 }, () => withWindow('wangcai-editor-syntax-code', lists, async ({ home, page, errors }) => {
  const html = join(home, 'embedded.html');
  await showWritten(page, html, '<script>const word = "works";\nconst content = "";\n</script>\n<style>strong { color: red; }</style>\n<main>\n</main>\n', 'const word');
  const spans = shownPanel(page).locator('.cm-content span');
  for (const text of [/^const$/, /^"works"$/, /^strong$/]) await spans.filter({ hasText: text }).first().waitFor();

  const lines = lineBoxes(shownPanel(page));
  await lines.filter({ hasText: '<main>' }).click();
  await page.keyboard.press('o');
  await page.keyboard.type('pass');
  await page.keyboard.press('Escape');
  assert.equal(await lines.nth(5).textContent(), '  pass');
  await lines.last().click();
  await page.keyboard.press('i');
  await page.keyboard.type('<section>text');
  await page.keyboard.press('Escape');
  assert.equal(await lines.last().textContent(), '<section>text</section>');
  const script = lines.filter({ hasText: 'const content' });
  await script.click();
  for (const key of ['0', 'f', '"', 'a']) await page.keyboard.press(key);
  await page.keyboard.type('<section>', { delay: 20 });
  await page.keyboard.press('Escape');
  assert.equal(await script.textContent(), 'const content = "<section>";');
  for (const [name, source, previous, at, expected] of [
    ['block.py', 'def hello():\n  return 0\n', 'def hello():', 1, '  pass'],
    ['items.yaml', 'outer:\n  items:\n    - name: hello\n      value: 0\n', '- name: hello', 3, '      pass'],
  ]) {
    const path = join(home, name);
    writeFileSync(path, source);
    await clickFile(page, { type: 'file', machine, path });
    await lines.filter({ hasText: previous }).click();
    await page.keyboard.press('o');
    await page.keyboard.type('pass');
    await page.keyboard.press('Escape');
    assert.equal(await lines.nth(at).textContent(), expected);
  }
  assert.deepEqual(errors, []);
}));

test('switching back to a file reuses its highlighted tree without repainting', { timeout: 120000 }, () => withHome('wangcai-editor-syntax-cache', lists, async ({ home, open }) => {
  const first = join(home, 'cached-a.ts');
  const second = join(home, 'cached-b.ts');
  writeFileSync(first, 'const alpha = "A";\n'.repeat(400));
  writeFileSync(second, 'let beta = 2;\n'.repeat(400));
  const { desktop } = await open();
  // The first window is the startup page, which closes once the Core window opens.
  await until(() => desktop.windows().some(window => !window.isClosed() && window.url().startsWith('wangcai-core://')));
  const page = desktop.windows().find(window => !window.isClosed() && window.url().startsWith('wangcai-core://'));
  const errors = [];
  collectErrors(page, errors);
  await openEditorWorkspace(page);
  const spans = (pattern) => shownPanel(page).locator('.cm-content span').filter({ hasText: pattern }).first();
  await clickFile(page, { type: 'file', machine, path: first });
  await spans(/^const$/).waitFor();
  await clickFile(page, { type: 'file', machine, path: second });
  await spans(/^let$/).waitFor();
  await page.evaluate(() => {
    window.flashes = 0;
    requestAnimationFrame(function sample() {
      const content = [...document.querySelectorAll('.sidebar-panel')].find(panel => panel.checkVisibility())?.querySelector('.cm-content');
      if (content?.textContent.includes('alpha') && ![...content.querySelectorAll('span')].some(span => span.textContent === 'const')) window.flashes++;
      if (!window.stopSample) requestAnimationFrame(sample);
    });
  });
  await clickFile(page, { type: 'file', machine, path: first });
  await spans(/^const$/).waitFor();
  await page.waitForTimeout(300);
  await page.evaluate(() => { window.stopSample = true; });
  assert.equal(await page.evaluate(() => window.flashes), 0);
  // A changed file is parsed again when it is opened later.
  await shownPanel(page).locator('.cm-content .cm-line').first().click();
  await page.keyboard.press('A');
  await page.keyboard.type('const beta = 2;');
  await page.keyboard.press('Escape');
  await until(() => readFileSync(first, 'utf8').includes('const beta = 2;'));
  await clickFile(page, { type: 'file', machine, path: second });
  await spans(/^let$/).waitFor();
  await clickFile(page, { type: 'file', machine, path: first });
  const firstLine = shownPanel(page).locator('.cm-content .cm-line').first();
  await until(async () => (await firstLine.innerText()).includes('const beta = 2;'));
  const keywords = firstLine.locator('span').filter({ hasText: /^const$/ });
  await until(async () => (await keywords.count()) === 2);
  assert.equal(await keywords.count(), 2);
  assert.deepEqual(errors, []);
}));

test('changing a Markdown filename alias updates the preview in the open editor', { timeout: 120000 }, () => withWindow('wangcai-editor-syntax-markdown', lists, async ({ home, page, errors }) => {
  const data = join(home, '.local/share/wangcai/data/editor');
  const config = join(data, 'tree-sitter.json');
  await until(() => { try { readFileSync(config); return true; } catch { return false; } });
  const languages = JSON.parse(readFileSync(config, 'utf8'));
  languages.fence = { ...languages.javascript, names: ['fence-demo'] };
  writeFileSync(config, JSON.stringify(languages));
  await showWritten(page, join(home, 'draft.md'), '# Notes\n\n- listed item\n\n```fence-demo\nconst name = "embedded";\n```\n', 'Notes');
  const panel = shownPanel(page);
  const bullet = panel.locator('.cm-md-bullet');
  await bullet.waitFor();
  const names = languages.markdown.names;
  const badge = panel.getByRole('status', { name: '语法高亮' });
  const detail = panel.locator('.editor-syntax-detail');
  const preview = panel.getByRole('button', { name: '切换实时预览' });
  await detail.filter({ hasText: /^markdown · Tree-sitter 已加载$/ }).waitFor({ state: 'attached' });
  await panel.locator('.cm-content span').filter({ hasText: /^const$/ }).waitFor();
  assert.equal(await badge.textContent(), 'MD');
  languages.markdown.names = names.filter(name => name !== 'md');
  writeFileSync(config, JSON.stringify(languages));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await preview.waitFor({ state: 'hidden' });
  await bullet.waitFor({ state: 'hidden' });
  await badge.waitFor({ state: 'hidden' });
  assert.equal(await panel.getByRole('separator', { name: '调整渲染宽度' }).count(), 0);
  languages.markdown.names = names;
  writeFileSync(config, JSON.stringify(languages));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await preview.waitFor();
  await bullet.waitFor();
  await detail.filter({ hasText: /^markdown · Tree-sitter 已加载$/ }).waitFor({ state: 'attached' });
  assert.deepEqual(errors, []);
}));

function seedLanguageTable(home, languages) {
  const data = join(home, '.local/share/wangcai/data/editor');
  const config = join(data, 'tree-sitter.json');
  const cache = join(data, 'tree-sitter-cache.json');
  mkdirSync(data, { recursive: true });
  writeFileSync(config, JSON.stringify(languages, null, 2) + '\n');
  writeFileSync(cache, JSON.stringify({ languages, assets: {} }));
  return { config, cache };
}

test('Bazel files use Starlark highlights after updating the generated language table', { timeout: 120000 }, () => withHome('wangcai-editor-syntax-bazel', lists, async ({ home, open }) => {
  const { starlark, ...previousDefaults } = previousLanguageTable;
  const { config, cache } = seedLanguageTable(home, previousDefaults);
  const { page, close } = await open();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await showWritten(page, join(home, 'BUILD'), 'load("//tools:defs.bzl", "demo")\ndemo(name = "demo-build")\n', 'demo-build');
  const panel = shownPanel(page);
  const highlighted = text => panel.locator('.cm-content span').filter({ hasText: text }).first();
  const badge = panel.getByRole('status', { name: '语法高亮' });
  const pathBox = panel.getByRole('textbox', { name: '路径' });
  const installed = panel.locator('.editor-syntax-detail').filter({ hasText: /^starlark · Tree-sitter 已加载$/ });
  await highlighted('"//tools:defs.bzl"').waitFor();
  await highlighted('"demo"').waitFor();
  await highlighted('"demo-build"').waitFor();
  await pathBox.hover();
  await installed.waitFor({ state: 'attached' });
  assert.equal(await badge.textContent(), 'BZL');
  assert.equal(await installed.isVisible(), false);
  await badge.hover();
  await installed.waitFor();
  await pathBox.hover();
  await installed.waitFor({ state: 'hidden' });
  await pathBox.press('Tab');
  await installed.waitFor();
  for (const [name, source, string] of [
    ['BUILD.bazel', 'filegroup(name = "demo-group")\n', '"demo-group"'],
    ['WORKSPACE', 'workspace(name = "demo-workspace")\n', '"demo-workspace"'],
    ['MODULE.bazel', 'module(name = "demo-module")\n', '"demo-module"'],
    ['defs.bzl', 'def label():\n    return "demo-label"\n', '"demo-label"'],
  ]) {
    const path = join(home, name);
    writeFileSync(path, source);
    await clickFile(page, { type: 'file', machine, path });
    await highlighted(string).waitFor();
    await installed.waitFor({ state: 'attached' });
  }
  const languages = JSON.parse(readFileSync(config, 'utf8'));
  assert.deepEqual(languages.starlark, starlark);
  languages.custom = { names: ['examplefile'], wasm: 'custom.wasm' };
  writeFileSync(config, JSON.stringify(languages));
  languages.starlark.names.push('testfile');
  writeFileSync(config, JSON.stringify(languages));
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await until(() => JSON.parse(readFileSync(cache, 'utf8')).languages.starlark.names.includes('testfile'));
  await highlighted('"demo-label"').waitFor();
  assert.deepEqual(errors, []);
  await close();
  const restored = await open();
  await editorTab(restored.page).waitFor();
  await clickFile(restored.page, { type: 'file', machine, path: join(home, 'BUILD') });
  await shownPanel(restored.page).locator('.cm-content span').filter({ hasText: '"demo-build"' }).first().waitFor();
}));

test('the expanded language table highlights named files, config paths, and embedded code after an upgrade', { timeout: 120000 }, () => withHome('wangcai-editor-syntax-expanded', lists, async ({ home, open }) => {
  const { config, cache } = seedLanguageTable(home, previousLanguageTable);
  const { page } = await open();
  await openEditorWorkspace(page);
  const panel = shownPanel(page);
  for (const [name, language, source, token] of [
    ['Dockerfile.dev', 'dockerfile', 'FROM alpine:3.20\n', 'FROM'],
    ['Containerfile.prod', 'dockerfile', 'FROM alpine:3.19\nLABEL kind=demo\n', 'LABEL'],
    ['CMakeLists.txt', 'cmake', 'project("demo-target")\n', '"demo-target"'],
    ['.git/config', 'git_config', '[core]\n  editor = vim\n', 'vim'],
    ['.env.local', 'dotenv', 'APP_PORT=8432\n', '8432'],
    ['.vscode/settings.json', 'json5', '{\n  // Comment\n  "editor.fontSize": 14,\n}\n', '14'],
    ['main.tf', 'hcl', 'resource "demo" "example" {}\n', 'resource'],
    ['App.vue', 'vue', '<template><p>Demo</p></template>\n<script lang="ts">const version: number = 417;</script>\n', '417'],
    ['Dockerfile.md', 'markdown', '# Docker\n\n```dockerfile\nFROM alpine:3.20\n```\n', 'FROM'],
  ]) {
    const path = join(home, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
    await clickFile(page, { type: 'file', machine, path });
    await panel.locator('.editor-syntax-detail').filter({ hasText: `${language} · Tree-sitter 已加载` }).waitFor({ state: 'attached' });
    await panel.locator('.cm-content span').filter({ hasText: token }).first().waitFor();
  }
  const defaults = require('../languages.json');
  assert.deepEqual(JSON.parse(readFileSync(config, 'utf8')), defaults);
  assert.deepEqual(JSON.parse(readFileSync(cache, 'utf8')).languages, defaults);
}));
