const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { join } = require('node:path');
const { once } = require('node:events');
const { withHome } = require('@lengmoxxl/wangcai-testkit');
const { clickFile, editorView, lists, machine, shownPanel, showWritten, viewMenu } = require('./editor-ui.cjs');

test('loading a language from the data directory applies it to the open file and keeps it available across launches', { timeout: 120000 }, () => withHome('wangcai-editor-syntax', lists, async ({ home, open }) => {
  const { page, close } = await open();
  const file = join(home, 'new-language.wc');
  const contents = 'const x = "中文😀";\n';
  await showWritten(page, file, contents, 'const x');
  const data = join(home, '.local/share/wangcai/data/editor');
  const config = join(data, 'tree-sitter.json');
  const languages = JSON.parse(readFileSync(config, 'utf8'));
  const grammar = createHash('sha256').update(languages.javascript.wasm).digest('hex');
  const wasm = readFileSync(join(__dirname, '../.tree-sitter-build', grammar));
  const server = createServer((_request, response) => response.end(wasm));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const setup = shownPanel(page).getByRole('button', { name: '加载语法高亮配置' });
  const keywords = (page) => shownPanel(page).locator('.cm-content span').filter({ hasText: /^const$/ });
  try {
    assert.equal(await keywords(page).count(), 0);
    writeFileSync(join(data, 'highlights.scm'), '"const" @keyword\n(string) @string\n');
    languages.custom = { names: ['wc'], wasm: `http://127.0.0.1:${server.address().port}/grammar.wasm`, queries: ['highlights.scm'] };
    writeFileSync(config, JSON.stringify(languages));
    const editor = await shownPanel(page).locator('.cm-content').elementHandle();
    await setup.click();
    await keywords(page).waitFor();
    assert.ok(await editor.evaluate(element => element.isConnected));

    writeFileSync(join(data, 'highlights.scm'), '(nonexistent_node) @keyword\n');
    await setup.click();
    await shownPanel(page).getByRole('alert').filter({ hasText: /加载语法高亮配置失败[\s\S]*custom/ }).waitFor();
    assert.equal(await keywords(page).count(), 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
  await close();
  const restored = await open();
  await viewMenu(restored.page).getByRole('button', { name: editorView, exact: true, includeHidden: true }).waitFor({ state: 'attached' });
  await clickFile(restored.page, { type: 'file', machine, path: file });
  await keywords(restored.page).waitFor();
}));
