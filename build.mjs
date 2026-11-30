import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import esbuild from 'esbuild';
import languages from './languages.json' with { type: 'json' };

const source = import.meta.dirname;

// Built-in languages are available on the first launch, including offline.
const grammarCache = join(source, '.tree-sitter-build');
await mkdir(grammarCache, { recursive: true });
const urls = new Set(Object.values(languages).flatMap(({ wasm, queries, inline }) =>
  [wasm, ...queries, ...(inline ? [inline.wasm, ...inline.queries] : [])]));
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
  return [url, gzipSync(bytes).toString('base64')];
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

// The app loads what this writes: main.cjs runs in the main process, ui.js is the renderer entry and
// ui.css sits next to it. Everything the runtime needs is bundled, so the app never needs this repository's
// dependencies and never compiles a plugin itself.
await esbuild.build({ ...mainOptions, absWorkingDir: source, entryPoints: ['main/index.ts'], outfile: join(source, 'main.cjs') });
await esbuild.build({
  ...uiOptions, absWorkingDir: source, outdir: source,
  entryPoints: { ui: 'ui/index.tsx' },
  plugins: [{ name: 'node-sdk-boundary', setup(builder) {
    builder.onResolve({ filter: /^@lengmoxxl\/sdk$/ }, () => ({ errors: [{ text: '@lengmoxxl/sdk is only available in the main process' }] }));
  } }],
});
