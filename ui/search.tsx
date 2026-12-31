import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from 'react';
import fuzzysort from 'fuzzysort';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { directoryOf, errorMessage, fileKey, type FileClick, type HistoryEntry, type SearchHit } from '../shared';
import { serviceFor, type FileSymbol, type LanguageServices } from './lsp';
import { languageOf, subscribeModes } from './mode';
import { Glass } from './chrome';

const rowLimit = 200;
// Contiguous matches typically score above .7 and scattered letters around .3.
const matchThreshold = 0.6;

type SearchMode = 'files' | 'grep' | 'symbols';
const emptyMessage: Record<SearchMode, string> = {
  files: '没有匹配的文件', grep: '没有匹配的内容', symbols: '没有匹配的符号',
};

type SearchRow = { key: string; title: string; detail?: string; depth?: number; target: Pick<FileClick, 'path' | 'line' | 'column'>; marks?: ReadonlyArray<number> };
type SearchRequest = { machine: FileClick['machine']; path: string; args: string[]; query?: string };
type SearchResults<T> = { request: SearchRequest; rows: T[]; failed?: boolean };
export const searchLocationKey = (file: FileClick) => JSON.stringify([fileKey(file), file.line, file.column]);

// Flags after a standalone -- go to rg.
const rgQuery = (query: string) => {
  const split = /(?:^|\s)--(?:\s|$)/.exec(query);
  if (!split) return { flags: [], needle: query.trim() };
  const flags: string[] = [];
  const args = query.slice(split.index + split[0].length);
  let word = '', quote = '', started = false;
  for (let i = 0; i < args.length; i++) {
    const ch = args[i];
    if (!quote && /\s/.test(ch)) {
      if (started) flags.push(word);
      word = ''; started = false;
      continue;
    }
    started = true;
    if (quote && ch === quote) quote = '';
    else if (!quote && (ch === '"' || ch === "'")) quote = ch;
    else if (ch === '\\' && quote !== "'" && /[\s"'\\]/.test(args[i + 1] ?? '')) word += args[++i];
    else word += ch;
  }
  if (started) flags.push(word);
  return { flags, needle: query.slice(0, split.index).trim() };
};

export function Search({ context, services, visited, workspace, lspWorkspace, workspaceLoading, visitedReady, peek, navigate, close }: { context: UiContext; services?: LanguageServices; visited?: HistoryEntry; workspace: FileClick; lspWorkspace?: FileClick; workspaceLoading?: boolean; visitedReady: boolean; peek: (file: FileClick) => void; navigate: (file: FileClick) => void; close: () => void }) {
  const [query, setQuery] = useState('');
  // Opening the picker must keep the current file visible until a row is selected.
  const [chosen, setChosen] = useState<string>();
  const [symbols, setSymbols] = useState<FileSymbol[]>();
  const [symbolsFailed, setSymbolsFailed] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const machine = workspace.machine;
  const directory = directoryOf(workspace);
  const scope = fileKey({ machine, path: directory });
  const mode: SearchMode = query.startsWith('>') ? 'grep' : query.startsWith('@') ? 'symbols' : 'files';
  const { flags, needle } = mode === 'symbols'
    ? { flags: [], needle: query.slice(1).trim() }
    : rgQuery(mode === 'files' ? query : query.slice(1));
  const args = JSON.stringify(flags);
  const fileRequest = useMemo(() => mode === 'files' && !workspaceLoading
    ? { machine, path: directory, args: flags } : undefined, [context, mode, workspaceLoading, scope, args]);
  const grepRequest = useMemo(() => mode === 'grep' && needle && !workspaceLoading
    ? { machine, path: directory, query: needle, args: flags } : undefined, [context, mode, workspaceLoading, scope, args, needle]);
  const language = useSyncExternalStore(subscribeModes, () => visited ? languageOf(visited.path) : undefined);
  const [fileResults, setFileResults] = useState<SearchResults<string>>();
  const [grepResults, setGrepResults] = useState<SearchResults<SearchHit>>();
  const listed = fileResults?.request === fileRequest ? fileResults : undefined;
  const grepped = grepResults?.request === grepRequest ? grepResults : undefined;
  const files = listed?.rows;
  const matches = grepped?.rows;
  useEffect(() => {
    if (fileRequest === undefined) return;
    let alive = true;
    const timer = setTimeout(() => {
      void context.ui.request<string[]>('find-files', fileRequest)
        .then((rows) => { if (alive) setFileResults({ request: fileRequest, rows }); })
        .catch((problem: unknown) => {
          if (!alive) return;
          setFileResults({ request: fileRequest, rows: [], failed: true });
          context.log.error(errorMessage(problem));
          context.notify.error('搜索失败');
        });
    }, 150);
    return () => { alive = false; clearTimeout(timer); };
  }, [fileRequest, context]);
  useEffect(() => {
    if (grepRequest === undefined) return;
    let alive = true;
    const timer = setTimeout(() => {
      void context.ui.request<SearchHit[]>('grep', grepRequest)
        .then((rows) => { if (alive) setGrepResults({ request: grepRequest, rows }); })
        .catch((problem: unknown) => {
          if (!alive) return;
          setGrepResults({ request: grepRequest, rows: [], failed: true });
          context.log.error(errorMessage(problem));
          context.notify.error('搜索失败');
        });
    }, 150);
    return () => { alive = false; clearTimeout(timer); };
  }, [grepRequest, context]);
  useEffect(() => {
    if (mode !== 'symbols' || !visited) return;
    if (workspaceLoading) { setSymbols(undefined); return; }
    // A cross-file preview drops the visited file from the ones a server is kept for. Show it again before asking for its symbols.
    if (!visitedReady) { peek(visited); setSymbols(undefined); return; }
    const options = services && lspWorkspace && serviceFor(visited, lspWorkspace);
    setSymbolsFailed(false);
    if (!options) { setSymbols([]); return; }
    let alive = true;
    void services.symbols(options)
      .then((found) => { if (alive) { setSymbols(found); } })
      .catch((problem: unknown) => {
        if (!alive) return;
        setSymbols([]);
        setSymbolsFailed(true);
        context.log.error(errorMessage(problem));
        context.notify.error('搜索失败');
      });
    return () => { alive = false; };
  }, [mode, services, visitedReady, peek, visited, context, language, lspWorkspace, workspaceLoading]);
  const { rows, answered } = useMemo(() => {
    const capped = (answered: boolean, drawn: SearchRow[]) => ({ answered, rows: drawn.slice(0, rowLimit) });
    const prefix = directory.endsWith('/') ? directory : `${directory}/`;
    const shownPath = (path: string) => path.startsWith(prefix) ? path.slice(prefix.length) : path;
    if (mode === 'grep') {
      return capped(matches !== undefined, (matches ?? []).map((hit) => ({
        key: `${hit.path}:${hit.line}`, title: hit.text,
        detail: `${shownPath(hit.path)}:${hit.line}`,
        target: { path: hit.path, line: hit.line, column: hit.column },
      })));
    }
    // Keep unmatched ancestors so filtering preserves the matching declaration's context.
    if (mode === 'symbols') {
      if (!visited) return capped(false, []);
      const branch = (entries: FileSymbol[], depth: number): SearchRow[] => entries.flatMap((entry) => {
        // `single` takes no threshold, so this name is asked through `go`, which is what applies `matchThreshold`.
        const hit = needle ? fuzzysort.go(needle, [entry.name], { threshold: matchThreshold })[0] : undefined;
        const below = branch(entry.children ?? [], depth + 1);
        if (needle && hit === undefined && below.length === 0) return [];
        return [{
          key: `${entry.line}:${entry.column}`, title: entry.name, depth, marks: hit?.indexes,
          target: { path: visited.path, line: entry.line, column: entry.column },
        }, ...below];
      });
      return capped(symbols !== undefined, branch(symbols ?? [], 0));
    }
    const candidates: SearchRow[] = (files ?? []).map((path) => ({
      key: path, title: shownPath(path),
      target: { path },
    }));
    if (!needle) return capped(files !== undefined, candidates);
    // Apply our row cap after restoring input order for equal scores.
    const found = fuzzysort.go(needle, candidates, { key: 'title', threshold: matchThreshold, limit: 0 });
    const positions = new Map(candidates.map((candidate, index) => [candidate, index]));
    return capped(files !== undefined, [...found]
      .sort((a, b) => b.score - a.score || positions.get(a.obj)! - positions.get(b.obj)!)
      .map((one) => ({ ...one.obj, marks: one.indexes })));
  }, [mode, needle, directory, visited?.path, files, matches, symbols]);
  const note = mode === 'symbols' && !visited ? '请先打开一个文件'
    : workspaceLoading ? '正在读取工作区…'
    : mode === 'grep' && grepRequest && !grepped ? '正在搜索…' : undefined;
  // A failed request keeps its own note: an empty list after a failure is not a search with no results.
  const failed = mode === 'grep' ? !!grepped?.failed : mode === 'symbols' ? symbols !== undefined && symbolsFailed : !!listed?.failed;
  const at = chosen === 'match'
    ? rows.findIndex((row) => mode !== 'symbols' || !needle || !!row.marks?.length)
    : rows.findIndex(row => row.key === chosen);
  const fileFor = (row: SearchRow): FileClick => ({ type: 'file', machine: mode === 'symbols' && visited ? visited.machine : machine, ...row.target });
  const selected = rows[at] && fileFor(rows[at]);
  const selectedKey = selected && searchLocationKey(selected);
  useEffect(() => { list.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' }); }, [at, rows]);
  // A name typed a letter at a time would otherwise read a file per letter, so the row under the selection is taken
  // once the selection rests.
  useEffect(() => {
    if (!selected) return;
    const timer = setTimeout(() => peek(selected), 120);
    return () => clearTimeout(timer);
  }, [peek, selectedKey]);
  // fuzzysort reports UTF-16 offsets. Merge adjacent offsets so a surrogate pair stays in one highlight.
  const marked = (text: string, marks?: ReadonlyArray<number>) => {
    if (!marks?.length) return text;
    const runs: [number, number][] = [];
    for (const index of [...marks].sort((a, b) => a - b)) {
      const last = runs[runs.length - 1];
      if (last && last[1] === index) last[1] += 1;
      else runs.push([index, index + 1]);
    }
    const parts: ReactNode[] = [];
    let from = 0;
    for (const [start, end] of runs) {
      if (start > from) parts.push(text.slice(from, start));
      parts.push(<b key={start}>{text.slice(start, end)}</b>);
      from = end;
    }
    if (from < text.length) parts.push(text.slice(from));
    return parts;
  };

  return <div className="search-panel" role="dialog" aria-label="搜索">
    <div className="search-head">
      <Glass className="search-glass" />
      <input className="search-input" aria-label="搜索" autoFocus value={query} spellCheck={false}
        placeholder={visited ? '搜索文件，-- 后传 rg 参数，> 搜内容，@ 列符号' : '搜索文件，-- 后传 rg 参数，> 搜内容'}
        onChange={(event) => { setQuery(event.target.value); setChosen('match'); }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') { event.preventDefault(); close(); }
          else if (event.key === 'Enter') { event.preventDefault(); if (selected) navigate(selected); }
          else if (event.key === 'ArrowDown') { event.preventDefault(); setChosen(rows[Math.min(at + 1, rows.length - 1)]?.key ?? 'match'); }
          else if (event.key === 'ArrowUp') { event.preventDefault(); setChosen(rows[Math.max(at - 1, 0)]?.key ?? 'match'); }
        }} />
      <button className="search-close" type="button" aria-label="关闭搜索" title="关闭" onClick={close}>×</button>
    </div>
    {note && <div className="search-note" role="status">{note}</div>}
    <div className="search-list" ref={list}>
      {rows.map((row, index) => <button key={row.key} type="button" className="search-row" aria-current={index === at || undefined} style={{ '--depth': row.depth ?? 0 } as CSSProperties} onClick={() => navigate(fileFor(row))} onMouseMove={() => setChosen(row.key)}>
        <span className="search-title">{marked(row.title, row.marks)}</span>
        {row.detail && <span className="search-detail">{row.detail}</span>}
      </button>)}
      {answered && !rows.length && !note && <div className="file-message">{failed ? '搜索失败' : emptyMessage[mode]}</div>}
    </div>
  </div>;
}
