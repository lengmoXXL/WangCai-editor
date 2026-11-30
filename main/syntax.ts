import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import type * as TreeSitter from 'web-tree-sitter';
import wasmBinary from 'web-tree-sitter/web-tree-sitter.wasm';
import defaults from '../languages.json';
import type { SyntaxGrammar, SyntaxLanguages, SyntaxToken } from '../shared';
import { markdownTree } from './markdown';

const { Parser, Language, Query } = require('web-tree-sitter') as typeof TreeSitter;
declare const bundledSyntaxAssets: Record<string, string>;
const builtin: SyntaxLanguages = defaults;
let runtime: Promise<void> | undefined;

async function grammar(rule: SyntaxGrammar, assets: Record<string, string>) {
  await (runtime ??= Parser.init({ wasmBinary }));
  const bytes = (source: string) => Object.hasOwn(assets, source)
    ? Buffer.from(assets[source], 'base64') : gunzipSync(Buffer.from(bundledSyntaxAssets[source], 'base64'));
  const language = await Language.load(bytes(rule.wasm));
  const query = new Query(language, (rule.queries ?? []).map(source => bytes(source).toString('utf8')).join('\n'));
  return { language, query };
}

type Grammar = Awaited<ReturnType<typeof grammar>>;
type GrammarSet = Grammar & { inline?: Grammar };

function pack(node: TreeSitter.Node, captures: ReadonlyMap<number, string>, offset: number): SyntaxToken {
  const result: SyntaxToken = { name: node.type, from: offset + node.startIndex, to: offset + node.endIndex };
  const capture = captures.get(node.id);
  if (capture) result.capture = capture;
  if (node.childCount) result.children = node.children.filter(child => !child.isMissing && child.startIndex < child.endIndex)
    .map(child => pack(child, captures, offset));
  return result;
}

function registry(json: string): SyntaxLanguages {
  const rules: unknown = JSON.parse(json);
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new Error('需要一个按语言 ID 索引的对象');
  for (const [id, rule] of Object.entries(rules)) {
    if (!rule || !Array.isArray(rule.names) || !rule.names.length || rule.names.some((name: unknown) => typeof name !== 'string' || !name)) {
      throw new Error(`${id} 的 names 需要至少一个文件后缀或文件名`);
    }
    if (id === 'markdown' && !rule.inline) throw new Error(`${id} 缺少 inline`);
    for (const source of rule.inline ? [rule, rule.inline] : [rule]) {
      if (typeof source.wasm !== 'string' || !source.wasm) throw new Error(`${id} 缺少 wasm`);
      if (source.queries !== undefined && (!Array.isArray(source.queries) || source.queries.some((query: unknown) => typeof query !== 'string' || !query))) {
        throw new Error(`${id} 的 queries 需要填写查询文件列表`);
      }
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
  const grammars = new Map<string, Promise<GrammarSet>>();
  let preparing: Promise<void> | undefined;

  const prepare = async () => {
    const languages = registry(await readFile(file, 'utf8'));
    const sources = new Set(Object.values(languages).flatMap(rule =>
      (rule.inline ? [rule, rule.inline] : [rule]).flatMap(({ wasm, queries }) => [wasm, ...(queries ?? [])])));
    const assets = Object.fromEntries(await Promise.all([...sources].filter(source => !Object.hasOwn(bundledSyntaxAssets, source)).map(async source => {
      if (!/^https?:\/\//i.test(source)) return [source, (await readFile(resolve(directory, source), { signal })).toString('base64')];
      const response = await fetch(source, { signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
      if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
      return [source, Buffer.from(await response.arrayBuffer()).toString('base64')];
    })));
    const next = { languages, assets };
    const loaded = await Promise.all(Object.keys(languages).map(async id => [id, await load(id, next)] as const));
    await writeFile(`${cache}.tmp`, JSON.stringify(next));
    await rename(`${cache}.tmp`, cache);
    grammars.clear();
    for (const [id, parser] of loaded) grammars.set(id, Promise.resolve(parser));
    active = next;
    context.ui.publish('syntax-languages', active.languages);
  };

  async function load(id: string, { languages, assets }: typeof active): Promise<GrammarSet> {
    const rule = languages[id];
    try {
      const parser = await grammar(rule, assets);
      return rule.inline ? { ...parser, inline: await grammar(rule.inline, assets) } : parser;
    } catch (error) { throw new Error(`${id}: ${error instanceof Error ? error.message : String(error)}`); }
  }

  const loaded = (id: string) => {
    let grammar = grammars.get(id);
    if (!grammar) grammars.set(id, grammar = load(id, active));
    return grammar;
  };
  let parser: TreeSitter.Parser | undefined;
  const read = <T>(grammar: Grammar, text: string, readRoot: (root: TreeSitter.Node, captures: Map<number, string>) => T) => {
    const tree = (parser ??= new Parser()).setLanguage(grammar.language).parse(text);
    if (!tree) throw new Error('语法解析未完成');
    try {
      const root = tree.rootNode;
      return readRoot(root, new Map(grammar.query.captures(root).map(({ node, name }) => [node.id, name])));
    } finally { tree.delete(); }
  };
  return [
    context.ui.handle('syntax-languages', () => active.languages),
    context.ui.handle('syntax-prepare', () => preparing ??= prepare().finally(() => { preparing = undefined; })),
    context.ui.handle('syntax-parse', async ({ id, text }: { id: string; text: string }) => {
      if (!Object.hasOwn(active.languages, id)) return;
      const grammar = await loaded(id);
      if (id !== 'markdown' || !grammar.inline) return read(grammar, text, (root, captures) => pack(root, captures, 0));
      const inline = grammar.inline;
      let source = text.endsWith('\n') ? text : `${text}\n`;
      // Keep a leading rule and the following Markdown when the opening delimiter has no metadata below it.
      if (/^---[ \t]*\n/.test(source)) {
        const firstLine = source.split('\n', 2)[1];
        if (firstLine.trim() !== '---' && !firstLine.includes(':')) source = `***${source.slice(3)}`;
      }
      return read(grammar, source, (root, captures) => markdownTree(text, root, captures,
        (text, project) => read(inline, text, project),
        async (name, text, offset) => {
          const language = Object.entries(active.languages).find(([id, rule]) => id !== 'markdown' && rule.names.includes(name.toLowerCase()))?.[0];
          if (!language) return;
          return read(await loaded(language), text, (root, captures) => pack(root, captures, offset));
        }));
    }),
    () => { parser?.delete(); },
  ];
}
