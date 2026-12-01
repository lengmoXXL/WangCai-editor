import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import esbuild from 'esbuild';
import languages from './languages.json' with { type: 'json' };
import { syntaxSources } from './syntax-sources.mjs';

const source = import.meta.dirname;

// Built-in languages are available on the first launch, including offline.
const grammarCache = join(source, '.tree-sitter-build');
await mkdir(grammarCache, { recursive: true });
const rules = Object.values(languages);
const urls = new Set(rules.flatMap(syntaxSources));
const highlightQueries = new Set(rules.flatMap(({ queries, inline }) => [...(queries ?? []), ...(inline?.queries ?? [])]));
// web-tree-sitter compiles pattern properties. Neovim queries can also attach properties to captures.
const captureProperties = /\(#set!\s+@[\w.-]+\s+[\w.-]+\s+(?:@[\w.-]+|"(?:[^"\\]|\\.)*")\)/g;
const syntaxAssets = Object.fromEntries(await Promise.all([...urls].map(async (url) => {
  const path = join(grammarCache, createHash('sha256').update(url).digest('hex'));
  let bytes;
  try { bytes = await readFile(path); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
    await writeFile(path, bytes);
  }
  const asset = highlightQueries.has(url) ? bytes.toString('utf8').replace(captureProperties, '') : bytes;
  return [url, gzipSync(asset).toString('base64')];
})));

/** @type {import('esbuild').BuildOptions} */
const mainOptions = {
  bundle: true, platform: 'node', target: 'node22', sourcemap: 'linked',
  supported: { 'dynamic-import': false },
  loader: { '.wasm': 'binary' },
  define: { bundledSyntaxAssets: JSON.stringify(syntaxAssets) },
};
/** @type {import('esbuild').BuildOptions} */
const uiOptions = {
  bundle: true, format: 'esm', target: 'chrome140', jsx: 'automatic', sourcemap: 'linked',
  define: { 'process.env.NODE_ENV': '"production"' },
};

// The app loads main.cjs and ui.js with ui.css. The main process starts syntax.cjs to parse files off its event loop.
await esbuild.build({
  ...mainOptions, absWorkingDir: source, outdir: source, outExtension: { '.js': '.cjs' },
  entryPoints: { main: 'main/index.ts', syntax: 'main/syntax-worker.ts' },
});
await esbuild.build({
  ...uiOptions, absWorkingDir: source, outdir: source,
  entryPoints: { ui: 'ui/index.tsx' },
  plugins: [{ name: 'node-sdk-boundary', setup(builder) {
    builder.onResolve({ filter: /^@lengmoxxl\/sdk$/ }, () => ({ errors: [{ text: '@lengmoxxl/sdk is only available in the main process' }] }));
  } }],
});
