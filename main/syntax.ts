import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import type * as TreeSitter from 'web-tree-sitter';
import wasmBinary from 'web-tree-sitter/web-tree-sitter.wasm';
import defaults from '../languages.json';
import type { SyntaxLanguage, SyntaxLanguages, SyntaxToken } from '../shared';

const { Parser, Language, Query } = require('web-tree-sitter') as typeof TreeSitter;
declare const bundledSyntaxAssets: Record<string, string>;
const builtin: SyntaxLanguages = defaults;
let runtime: Promise<void> | undefined;

async function grammar(rule: SyntaxLanguage, assets: Record<string, string>) {
  await (runtime ??= Parser.init({ wasmBinary }));
  const bytes = (source: string) => Object.hasOwn(assets, source)
    ? Buffer.from(assets[source], 'base64') : gunzipSync(Buffer.from(bundledSyntaxAssets[source], 'base64'));
  const language = await Language.load(bytes(rule.wasm!));
  const query = new Query(language, (rule.queries ?? []).map(source => bytes(source).toString('utf8')).join('\n'));
  return { language, query };
}

function registry(json: string): SyntaxLanguages {
  const rules: unknown = JSON.parse(json);
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new Error('需要一个按语言 ID 索引的对象');
  for (const [id, rule] of Object.entries(rules)) {
    if (!rule || !Array.isArray(rule.names) || !rule.names.length || rule.names.some((name: unknown) => typeof name !== 'string' || !name)) {
      throw new Error(`${id} 的 names 需要至少一个文件后缀或文件名`);
    }
    if (id !== 'markdown' && (typeof rule.wasm !== 'string' || !rule.wasm)) throw new Error(`${id} 缺少 wasm`);
    if (rule.queries !== undefined && (!Array.isArray(rule.queries) || rule.queries.some((query: unknown) => typeof query !== 'string' || !query))) {
      throw new Error(`${id} 的 queries 需要填写查询文件列表`);
    }
    const { comment } = rule;
    if (comment !== undefined && typeof comment !== 'string' &&
        (!Array.isArray(comment) || comment.length !== 2 || comment.some(mark => typeof mark !== 'string'))) {
      throw new Error(`${id} 的 comment 需要填写行注释或一对块注释标记`);
    }
  }
  return rules as SyntaxLanguages;
}

export function registerSyntax(context: MainContext, signal: AbortSignal) {
  const directory = context.host.dataDirectory;
  const file = join(directory, 'tree-sitter.json');
  const cache = join(directory, 'tree-sitter-cache.json');
  if (!existsSync(file)) writeFileSync(file, JSON.stringify(defaults, null, 2) + '\n');
  let active: { languages: SyntaxLanguages; assets: Record<string, string> } = existsSync(cache)
    ? JSON.parse(readFileSync(cache, 'utf8')) : { languages: builtin, assets: {} };
  const grammars = new Map<string, ReturnType<typeof grammar>>();
  let preparing: Promise<void> | undefined;

  const prepare = async () => {
    const languages = registry(await readFile(file, 'utf8'));
    const sources = new Set(Object.values(languages).flatMap(rule => rule.wasm ? [rule.wasm, ...(rule.queries ?? [])] : []));
    const assets = Object.fromEntries(await Promise.all([...sources].filter(source => !Object.hasOwn(bundledSyntaxAssets, source)).map(async source => {
      if (!/^https?:\/\//i.test(source)) return [source, (await readFile(resolve(directory, source), { signal })).toString('base64')];
      const response = await fetch(source, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
      if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
      return [source, Buffer.from(await response.arrayBuffer()).toString('base64')];
    })));
    const next = { languages, assets };
    const loaded = await Promise.all(Object.entries(languages).filter(([, rule]) => rule.wasm).map(async ([id, rule]) => {
      try { return [id, await grammar(rule, assets)] as const; }
      catch (error) { throw new Error(`${id}: ${error instanceof Error ? error.message : String(error)}`); }
    }));
    await writeFile(`${cache}.tmp`, JSON.stringify(next));
    await rename(`${cache}.tmp`, cache);
    for (const previous of grammars.values()) void previous.then(({ query }) => query.delete(), () => {});
    grammars.clear();
    for (const [id, parser] of loaded) grammars.set(id, Promise.resolve(parser));
    active = next;
    context.ui.publish('syntax-languages', active.languages);
  };

  let parser: TreeSitter.Parser | undefined;
  return [
    context.ui.handle('syntax-languages', () => active.languages),
    context.ui.handle('syntax-prepare', () => preparing ??= prepare().finally(() => { preparing = undefined; })),
    context.ui.handle('syntax-parse', async ({ id, text }: { id: string; text: string }) => {
      const rule = Object.hasOwn(active.languages, id) ? active.languages[id] : undefined;
      if (!rule?.wasm) return;
      if (!grammars.has(id)) grammars.set(id, grammar(rule, active.assets));
      const { language, query } = await grammars.get(id)!;
      const tree = (parser ??= new Parser()).setLanguage(language).parse(text);
      if (!tree) return;
      try {
        const root = tree.rootNode;
        const captures = new Map(query.captures(root).map(({ node, name }) => [node.id, name]));
        const pack = (node: TreeSitter.Node): SyntaxToken => {
          const result: SyntaxToken = { name: node.type, from: node.startIndex, to: node.endIndex };
          const capture = captures.get(node.id);
          if (capture) result.capture = capture;
          if (node.childCount) result.children = node.children.filter(child => !child.isMissing && child.startIndex < child.endIndex).map(pack);
          return result;
        };
        return pack(root);
      } finally { tree.delete(); }
    }),
    async () => {
      parser?.delete();
      for (const { query } of await Promise.allSettled(grammars.values()).then(results => results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []))) query.delete();
    },
  ];
}
