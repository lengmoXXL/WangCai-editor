import type { FileClick, Profile } from '@lengmoxxl/sdk';
export type { FileClick } from '@lengmoxxl/sdk';
export const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

// The path a `file://` URI names, with a line suffix from the query or the path itself.
export function parseFileUri(uri: string): { path: string; line?: number; column?: number } | undefined {
  if (!/^file:\/\//i.test(uri)) return undefined;
  let url: URL;
  try { url = new URL(uri); } catch { return undefined; }
  if (url.protocol !== 'file:') return undefined;
  if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return undefined;
  let path: string;
  try { path = decodeURIComponent(url.pathname); } catch { return undefined; }
  const number = (value: string | null) => value !== null && /^\d+$/.test(value) && Number(value) > 0 ? Number(value) : undefined;
  let line = number(url.searchParams.get('line'));
  let column = number(url.searchParams.get('column'));
  if (line === undefined) {
    const suffix = /^(.*?):(\d+)(?::(\d+))?$/.exec(path);
    if (suffix) {
      path = suffix[1];
      line = number(suffix[2]);
      column = number(suffix[3] ?? null);
    }
  }
  if (!path) return undefined;
  return { path, line, column };
}
// Each side of a comparison has its own cursor and scroll position.
export type HistoryEntry = FileClick & { top?: number; side?: 'a' | 'b' };
export type History = { entries: HistoryEntry[]; index: number };
export type Cursor = FileClick & { line: number; column: number };

// `workspace` is the directory of the workspace the file is shown in, on the file's own machine, when there is one.
export type OpenOptions = { machine: FileClick['machine']; path: string; language: string; workspace?: string };
// `owner` is the window token that keeps each window's language server processes separate.
export type LspOpenOptions = OpenOptions & { owner: string };
export type LspProcess = { session: string; generation: number };
export type LspSession = LspProcess & {
  server: string; root: string; exit?: { code?: number };
  initializationOptions?: unknown; settings?: unknown; diagnostics?: boolean; timeout?: number;
};
// The channel is JSON, so language-server bytes travel as base64.
export type LspData = LspProcess & { data: string };
export type LspExit = LspProcess & { code?: number };

export type SearchHit = { path: string; line: number; column: number; text: string };

// Local images cross the same JSON channel.
export type ImageBytes = { mime: string; data: string };
// A completion preserves the style the path was typed in and marks a directory with a trailing slash.
export type PathCompletion = { name: string; path: string; isDirectory: boolean };

// What reading a file ends in: its text, a file that is not there, a file the preview draws instead, or why it cannot be shown.
export type ReadResult = { text: string } | { missing: true } | { preview: true } | { reason: string } | { notText: string };
export type SyntaxGrammar = {
  wasm: string;
  queries?: string[];
  injections?: string[];
};
export type SyntaxLanguage = SyntaxGrammar & {
  names: string[];
  inline?: SyntaxGrammar;
  comment?: string | string[];
  indentAfter?: string;
};
export type SyntaxLanguages = Record<string, SyntaxLanguage>;
export type SyntaxStatus = { language?: string; abbreviation?: string; installed: boolean };
export type SyntaxToken = { name: string; from: number; to: number; capture?: string; children?: SyntaxToken[] };

export const languageNamed = (languages: SyntaxLanguages, lowercaseName: string) => Object.entries(languages)
  .find(([, rule]) => rule.names.includes(lowercaseName))?.[0];

export function languageForPath(languages: SyntaxLanguages, path: string) {
  const lowercasePath = path.toLowerCase();
  const basename = lowercasePath.slice(lowercasePath.lastIndexOf('/') + 1);
  const extension = basename.slice(basename.lastIndexOf('.') + 1);
  const rules = Object.entries(languages);
  return rules.find(([, { names }]) => names.some(alias =>
    alias.includes('/') && (lowercasePath === alias || lowercasePath.endsWith(`/${alias}`))
  ))?.[0]
    ?? languageNamed(languages, basename)
    ?? languageNamed(languages, extension)
    ?? rules.find(([, { names }]) => names.some(alias => alias.endsWith('.*') && basename.startsWith(alias.slice(0, -1))))?.[0];
}

// Different hosts can share a machine ID.
export const machineKey = (machine: FileClick['machine']) => `${machine.id}|${machine.host ?? ''}`;
export const fileKey = (file: Pick<FileClick, 'machine' | 'path'>) => `${machineKey(file.machine)}|${file.path}`;
export const directoryOf = (file: FileClick) => (file.type === 'directory' ? file.path : file.path.slice(0, file.path.lastIndexOf('/')) || '/');

// Obsidian's wiki links and embeds: the spans the preview draws, per line, with the flags each process needs — the
// embed prefix and whether an escape backslash leaves the pair literal.
export type WikiSpan = { from: number; to: number; embed: boolean; escaped: boolean };
export const wikiSpans = (text: string): WikiSpan[] =>
  [...text.matchAll(/(!?)\[\[([^[\]\n]*)\]\]/g)].map((m) => ({ from: m.index, to: m.index + m[0].length, embed: m[1] === '!', escaped: text[m.index - 1] === '\\' }));

type Font = { family: string; size: number; lineHeight?: number };
type MarkdownFontSize = { size: number; codeSize: number };
type ServerOverride = {
  command?: string[];
  // The project root, relative to the workspace directory or absolute.
  root?: string;
  env?: Record<string, string>;
  // Path globs that get no server: `*` stays inside one segment, `**` crosses them, and a directory covers what is under it.
  exclude?: string[];
  initializationOptions?: unknown;
  // Sent as `workspace/didChangeConfiguration` once the server is initialized.
  settings?: unknown;
  diagnostics?: boolean;
  // How long a request may take, in milliseconds. Defaults to 10000.
  timeout?: number;
};
export type Settings = Profile & {
  font: Font;
  fontSizes?: Record<string, number | MarkdownFontSize>;
  lsp?: Record<string, ServerOverride | false>;
};

export interface Diff { oldText: string; newText: string; notice?: string; tooLarge?: number }
export interface GitUri { path: string; base: string; head: string; oldPath?: string }
export interface DiffRequest extends GitUri { machine: FileClick['machine']; force?: boolean }
