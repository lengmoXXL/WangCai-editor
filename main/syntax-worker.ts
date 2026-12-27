import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { gunzipSync } from 'node:zlib';
import type * as TreeSitter from 'web-tree-sitter';
import wasmBinary from 'web-tree-sitter/web-tree-sitter.wasm';
import defaults from '../languages.json';
import { errorMessage, languageForPath, languageNamed, type SyntaxGrammar, type SyntaxLanguages, type SyntaxStatus, type SyntaxToken } from '../shared';
import { syntaxSources } from '../syntax-sources.mjs';
import { markdownTree } from './markdown';
import type { SyntaxDocument, SyntaxReply, SyntaxRequest } from './syntax';

// The ESM entry uses import.meta.url to initialize Node modules, so the CommonJS bundle needs the require entry.
const { Parser, Language, Query } = require('web-tree-sitter') as typeof TreeSitter;
declare const bundledSyntaxAssets: Record<string, string>;
let runtime: Promise<void> | undefined;

async function grammar(rule: SyntaxGrammar, assets: Record<string, string>) {
  await (runtime ??= Parser.init({ wasmBinary }));
  const bytes = (source: string) => Object.hasOwn(assets, source)
    ? Buffer.from(assets[source], 'base64') : gunzipSync(Buffer.from(bundledSyntaxAssets[source], 'base64'));
  const language = await Language.load(bytes(rule.wasm));
  const compile = (sources: string[]) => new Query(language, sources.map(source => bytes(source).toString('utf8')).join('\n'));
  return { language, query: compile(rule.queries ?? []), injections: rule.injections?.length ? compile(rule.injections) : undefined };
}

type Grammar = Awaited<ReturnType<typeof grammar>>;
type GrammarSet = Grammar & { inline?: Grammar };

function registry(json: string): SyntaxLanguages {
  const rules: unknown = JSON.parse(json);
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new Error('需要一个按语言 ID 索引的对象');
  for (const [id, rule] of Object.entries(rules)) {
    if (!rule || !Array.isArray(rule.names) || !rule.names.length || rule.names.some((name: unknown) => typeof name !== 'string' || !name)) {
      throw new Error(`${id} 的 names 需要至少一个文件后缀或文件名`);
    }
    rule.names = rule.names.map((name: string) => name.toLowerCase());
    if (id === 'markdown' && !rule.inline) throw new Error(`${id} 缺少 inline`);
    for (const source of rule.inline ? [rule, rule.inline] : [rule]) {
      if (typeof source.wasm !== 'string' || !source.wasm) throw new Error(`${id} 缺少 wasm`);
      for (const field of ['queries', 'injections'] as const) {
        const queries = source[field];
        if (queries !== undefined && (!Array.isArray(queries) || queries.some(query => typeof query !== 'string' || !query))) {
          throw new Error(`${id} 的 ${field} 需要填写查询文件列表`);
        }
      }
    }
    const { comment } = rule;
    if (comment !== undefined && typeof comment !== 'string' &&
        (!Array.isArray(comment) || comment.length !== 2 || comment.some(mark => typeof mark !== 'string'))) {
      throw new Error(`${id} 的 comment 需要填写行注释或一对块注释标记`);
    }
    if (rule.indentAfter !== undefined) {
      if (typeof rule.indentAfter !== 'string' || !rule.indentAfter) {
        throw new Error(`${id} 的 indentAfter 需要填写触发缩进的正则表达式`);
      }
      new RegExp(rule.indentAfter, 'i');
    }
  }
  return rules as SyntaxLanguages;
}

const directory = workerData as string;
const port = parentPort!;

const file = join(directory, 'tree-sitter.json');
const cache = join(directory, 'tree-sitter-cache.json');
const configured = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
// Fingerprints of the generated tables before Starlark and before the language expansion.
const previousDefaultHashes = new Set([
  '757adf78be33d435e0cef1668ad1e6828aa788811f5a9cdabcf1d0bc23dd3945',
  '11b427234de08138efc9d65dd09a97205640a9202ca88c05006a7d9b9ebf4d14',
]);
const isPreviousDefault = (table: unknown) => previousDefaultHashes.has(createHash('sha256').update(JSON.stringify(table)).digest('hex'));
let useDefaults = configured === undefined;
if (configured !== undefined) {
  try { useDefaults = isPreviousDefault(JSON.parse(configured)); } catch { /* The registry reports invalid user configuration. */ }
}
let active: { languages: SyntaxLanguages; assets: Record<string, string> } = existsSync(cache)
  ? JSON.parse(readFileSync(cache, 'utf8')) : { languages: defaults, assets: {} };
if (useDefaults && isPreviousDefault(active.languages)) {
  active.languages = defaults;
  const temporary = `${cache}.tmp`;
  writeFileSync(temporary, JSON.stringify(active));
  renameSync(temporary, cache);
}
if (useDefaults) writeFileSync(file, JSON.stringify(defaults, null, 2) + '\n');
const grammars = new Map<string, Promise<GrammarSet>>();
const preparing = new Map<string, Promise<void>>();
const embeddedFailures = new Map<string, string>();
let embeddedConfig: string | undefined;
const remote = /^https?:\/\//i;
const readRegistry = () => readFile(file, 'utf8').then(registry);

const status = async (path: string): Promise<SyntaxStatus> => {
  // A missing or invalid user registry leaves status to the built-in languages.
  const languages = await readRegistry().catch(() => undefined);
  const current = languageForPath(active.languages, path);
  const target = languages && languageForPath(languages, path);
  const language = current ?? target;
  const rule = current ? active.languages[current] : language ? languages?.[language] : undefined;
  if (language === 'markdown' || rule?.injections?.length) {
    const signature = JSON.stringify(languages);
    if (signature !== embeddedConfig || embeddedFailures.size) {
      embeddedConfig = signature;
      embeddedFailures.clear();
      port.postMessage({ languages: active.languages } satisfies SyntaxReply);
    }
  }
  const abbreviation = rule?.names.find(name => /^[a-z0-9+#]{1,3}$/i.test(name)) ?? language?.slice(0, 4);
  const unchanged = !!current && target === current && JSON.stringify(rule) === JSON.stringify(languages?.[current]);
  const installed = unchanged && !!rule
    && (await Promise.all([...new Set(syntaxSources(rule))].map(async source => {
      if (Object.hasOwn(bundledSyntaxAssets, source)) return true;
      if (!Object.hasOwn(active.assets, source)) return false;
      if (remote.test(source)) return true;
      return readFile(resolve(directory, source)).then(bytes => bytes.toString('base64') === active.assets[source], () => {
        // An unreadable local asset counts as not installed, so the caller can prepare it again.
        return false;
      });
    }))).every(Boolean);
  return { language, abbreviation: abbreviation?.toUpperCase(), installed };
};

function prepareRule(id: string, languages: SyntaxLanguages) {
  const pending = preparing.get(id);
  if (pending) return pending;
  const task = (async () => {
    const rule = Object.hasOwn(languages, id) ? languages[id] : undefined;
    const sources = new Set(rule ? syntaxSources(rule) : []);
    const external = [...sources].filter(source => !Object.hasOwn(bundledSyntaxAssets, source));
    const assets = Object.fromEntries(await Promise.all(external.map(async (source): Promise<[string, string]> => {
      if (!remote.test(source)) return [source, (await readFile(resolve(directory, source))).toString('base64')];
      if (Object.hasOwn(active.assets, source)) return [source, active.assets[source]];
      const response = await fetch(source, { signal: AbortSignal.timeout(30000) });
      if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
      return [source, Buffer.from(await response.arrayBuffer()).toString('base64')];
    })));
    const compiled = rule && await load(id, { languages, assets });
    const rules = { ...active.languages, ...(rule && { [id]: rule }) };
    if (!rule) delete rules[id];
    const ordered = Object.keys({ ...languages, ...rules }).filter(key => Object.hasOwn(rules, key));
    const used = new Set(Object.values(rules).flatMap(syntaxSources));
    const next = {
      languages: Object.fromEntries(ordered.map(key => [key, rules[key]])),
      assets: Object.fromEntries(Object.entries({ ...active.assets, ...assets }).filter(([source]) => used.has(source))),
    };
    const assetsChanged = Object.entries(assets).some(([source, value]) => Object.hasOwn(active.assets, source) && active.assets[source] !== value);
    const temporary = `${cache}.tmp`;
    writeFileSync(temporary, JSON.stringify(next));
    renameSync(temporary, cache);
    active = next;
    if (assetsChanged) grammars.clear();
    else grammars.delete(id);
    if (compiled) grammars.set(id, Promise.resolve(compiled));
    embeddedFailures.delete(id);
    port.postMessage({ languages: next.languages } satisfies SyntaxReply);
  })().finally(() => { preparing.delete(id); });
  preparing.set(id, task);
  return task;
}

async function prepare(path: string) {
  const languages = await readRegistry();
  const current = languageForPath(active.languages, path);
  const target = languageForPath(languages, path);
  if (target) await prepareRule(target, languages);
  if (current && current !== target && languageForPath(active.languages, path) !== target) await prepareRule(current, languages);
}

async function load(id: string, { languages, assets }: typeof active): Promise<GrammarSet> {
  const rule = languages[id];
  try {
    const primaryGrammar = await grammar(rule, assets);
    return rule.inline ? { ...primaryGrammar, inline: await grammar(rule.inline, assets) } : primaryGrammar;
  } catch (error) { throw new Error(`${id}: ${errorMessage(error)}`); }
}

const loaded = (id: string) => {
  let grammar = grammars.get(id);
  if (!grammar) grammars.set(id, grammar = load(id, active));
  return grammar;
};

async function embeddedGrammar(languages: SyntaxLanguages, name: string) {
  const alias = name.toLowerCase();
  const id = languageNamed(languages, alias);
  if (!id) return;
  const signature = JSON.stringify(languages[id]);
  if (signature !== JSON.stringify(active.languages[id]) && embeddedFailures.get(id) !== signature) {
    void prepareRule(id, languages).catch(() => {
      // Embedded highlighting degrades gracefully; this signature suppresses retrying the same failed grammar.
      embeddedFailures.set(id, signature);
    });
  }
  if (Object.hasOwn(active.languages, id)) return loaded(id);
}
let parser: TreeSitter.Parser | undefined;
const read = <T>(grammar: Grammar, text: string, readRoot: (root: TreeSitter.Node, captures: Map<number, string>) => T) => {
  const tree = (parser ??= new Parser()).setLanguage(grammar.language).parse(text);
  if (!tree) throw new Error('语法解析未完成');
  try {
    const root = tree.rootNode;
    const captures = new Map<number, string>();
    for (const { node, name } of grammar.query.captures(root)) {
      if (name !== 'spell' && name !== 'nospell' && name !== 'conceal') captures.set(node.id, name);
    }
    return readRoot(root, captures);
  } finally { tree.delete(); }
};
const codeTree = (grammar: Grammar, text: string, offset = 0, languages?: SyntaxLanguages): Promise<SyntaxToken> =>
  read(grammar, text, (root, captures) => {
    const injections = new Map<number, string>();
    if (languages && grammar.injections) {
      for (const match of grammar.injections.matches(root)) {
        const name = match.setProperties?.['injection.language']
          ?? match.captures.find(capture => capture.name === 'injection.language')?.node.text;
        if (!name || !languageNamed(languages, name.toLowerCase())) continue;
        for (const capture of match.captures) {
          if (capture.name === 'injection.content') injections.set(capture.node.id, name);
        }
      }
    }
    const pending: Promise<void>[] = [];
    const pack = (node: TreeSitter.Node): SyntaxToken => {
      const result: SyntaxToken = { name: node.type, from: offset + node.startIndex, to: offset + node.endIndex };
      const capture = captures.get(node.id);
      if (capture) result.capture = capture;
      const embed = injections.get(node.id);
      if (embed && languages) {
        const source = node.text;
        pending.push(embeddedGrammar(languages, embed).then(async nested => {
          if (nested) result.children = [await codeTree(nested, source, result.from)];
        }));
      } else if (node.childCount) {
        result.children = node.children.filter(child => child.startIndex < child.endIndex).map(pack);
      }
      return result;
    };
    const tree = pack(root);
    return Promise.all(pending).then(() => tree);
  });

async function parse({ id, text }: SyntaxDocument) {
  if (!Object.hasOwn(active.languages, id)) return;
  const grammar = await loaded(id);
  // A missing or invalid user registry falls back to the languages already active.
  const languages = id === 'markdown' || grammar.injections ? await readRegistry().catch(() => active.languages) : active.languages;
  if (id !== 'markdown') return codeTree(grammar, text, 0, languages);
  const inline = grammar.inline!;
  return markdownTree(text,
    (text, project) => read(grammar, text, project),
    (text, project) => read(inline, text, project),
    async (name, source, offset) => {
      const nested = await embeddedGrammar(languages, name);
      if (nested) return codeTree(nested, source, offset);
    });
}

port.on('message', async (request: SyntaxRequest) => {
  const { serial } = request;
  try {
    let result: string | SyntaxLanguages | SyntaxStatus | undefined;
    if (request.method === 'parse') {
      // Move the tree as JSON so the main process can forward it without walking all its nodes.
      result = JSON.stringify(await parse(request.document));
    } else if (request.method === 'languages') result = active.languages;
    else if (request.method === 'status') result = await status(request.path);
    else await prepare(request.path);
    port.postMessage({ serial, result } satisfies SyntaxReply);
  } catch (error) {
    port.postMessage({ serial, error: errorMessage(error) } satisfies SyntaxReply);
  }
});
