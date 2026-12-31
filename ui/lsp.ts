import { LSPClient, LSPPlugin, Workspace, hoverTooltips, serverCompletionSource, serverDiagnostics, signatureHelp, type Transport, type WorkspaceFile } from '@codemirror/lsp-client';
import { acceptCompletion, autocompletion, closeCompletion, completionKeymap, completionStatus, moveCompletionSelection, startCompletion, type CompletionSource } from '@codemirror/autocomplete';
import { Direction, EditorView, ViewPlugin, keymap, tooltips, type Rect } from '@codemirror/view';
import { Compartment, Facet, Prec, type Extension } from '@codemirror/state';
import { getCM } from '@replit/codemirror-vim';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { errorMessage, fileKey, machineKey, type FileClick, type LspData, type LspExit, type LspProcess, type LspSession, type OpenOptions, type ReadResult } from '../shared';
import { changesBetween } from './merge';
import { languageOf } from './mode';
import { inserting } from './view';

export const serviceFor = (file: FileClick, workspace?: FileClick): OpenOptions | undefined => {
  const language = languageOf(file.path);
  if (!language) return undefined;
  // A file on another machine than the workspace's has no workspace root to share.
  const scoped = workspace && machineKey(workspace.machine) === machineKey(file.machine) ? workspace.path : undefined;
  return { machine: file.machine, path: file.path, language, workspace: scoped };
};

const features = {
  documentSymbol: { method: 'textDocument/documentSymbol', capability: 'documentSymbolProvider' },
  definition: { method: 'textDocument/definition', capability: 'definitionProvider' },
  declaration: { method: 'textDocument/declaration', capability: 'declarationProvider' },
  implementation: { method: 'textDocument/implementation', capability: 'implementationProvider' },
  typeDefinition: { method: 'textDocument/typeDefinition', capability: 'typeDefinitionProvider' },
  references: { method: 'textDocument/references', capability: 'referencesProvider' },
  codeAction: { method: 'textDocument/codeAction', capability: 'codeActionProvider' },
} as const;
export type LocationFeature = Exclude<keyof typeof features, 'documentSymbol' | 'codeAction'>;

type LspDiagnostic = { range: Range } & Record<string, unknown>;
type TextEdit = { range: Range; newText: string };
type Command = { title: string; command: string; arguments?: unknown[] };
type WorkspaceEdit = {
  changes?: Record<string, TextEdit[]>;
  documentChanges?: ({ textDocument: { uri: string; version?: number | null }; edits: TextEdit[] } | { kind: string; uri?: string; oldUri?: string; newUri?: string })[];
};
type LspCodeAction = {
  title: string; kind?: string; isPreferred?: boolean; disabled?: { reason?: string };
  edit?: WorkspaceEdit; command?: Command; data?: unknown;
};
export type CodeActionEntry = { title: string; kind?: string; action: LspCodeAction };

const normalizeAction = (item: LspCodeAction | Command): LspCodeAction | undefined => {
  if (!item || typeof item !== 'object' || typeof item.title !== 'string') return undefined;
  if (typeof (item as Command).command === 'string') {
    const command = item as Command;
    return { title: command.title, command };
  }
  return item as LspCodeAction;
};
const comparePos = (a: LspPosition, b: LspPosition) => a.line - b.line || a.character - b.character;
const rangesOverlap = (a: Range, b: Range) => comparePos(a.start, b.end) <= 0 && comparePos(b.start, a.end) <= 0;

const lineData = (text: string) => {
  const starts = [0], ends: number[] = [], endings: string[] = [];
  for (let index = 0; index < text.length;) {
    if (text[index] === '\r' && text[index + 1] === '\n') {
      ends.push(index);
      endings.push('\r\n');
      index += 2;
      starts.push(index);
    } else if (text[index] === '\r' || text[index] === '\n') {
      ends.push(index);
      endings.push(text[index]);
      index += 1;
      starts.push(index);
    } else index += 1;
  }
  ends.push(text.length);
  return { starts, ends, endings };
};

const applyTextEdits = (text: string, edits: TextEdit[]) => {
  const lines = lineData(text);
  const column = (position: LspPosition) => {
    const line = Math.min(Math.max(position.line, 0), lines.ends.length - 1);
    return { line, offset: lines.starts[line] + Math.min(Math.max(position.character, 0), lines.ends[line] - lines.starts[line]) };
  };
  const changes = edits.map((edit, index) => {
    const start = column(edit.range.start), end = column(edit.range.end);
    const ending = lines.endings[start.line] ?? lines.endings[start.line - 1] ?? '\n';
    return {
      index,
      from: Math.min(start.offset, end.offset),
      to: Math.max(start.offset, end.offset),
      text: edit.newText.replace(/\r\n?|\n/g, ending),
    };
  }).sort((a, b) => b.from - a.from || b.to - a.to || b.index - a.index);
  let result = text;
  for (const change of changes) result = result.slice(0, change.from) + change.text + result.slice(change.to);
  return result;
};

// Completion is only useful while inserting; Vim's normal-mode keys stay with Vim.
const completionInInsertMode: CompletionSource = (context) => !context.view || inserting(context.view) ? serverCompletionSource(context) : null;
const whileInserting = (run: (view: EditorView) => boolean) => (view: EditorView) => inserting(view) && run(view);
const navigateCompletion = (forward: boolean) => (view: EditorView) => {
  if (!inserting(view)) return false;
  return completionStatus(view.state) === 'active' ? moveCompletionSelection(forward)(view) : startCompletion(view);
};

// Signature help repeats while the server answers; leaving insert mode cancels a pending request and closes its
// tooltip, and Escape cancels or closes it outside insert mode. Reconfiguring waits for the current update to finish.
const signature = new Compartment();
const resetSignature = (view: EditorView) => {
  queueMicrotask(() => {
    if (!view.dom.isConnected) return;
    view.dispatch({ effects: signature.reconfigure([]) });
    view.dispatch({ effects: signature.reconfigure(signatureHelp()) });
  });
};

const placeCompletionInfo = (view: EditorView, list: Rect, option: Rect, info: Rect, space: Rect, tooltip?: HTMLElement) => {
  const scaleX = tooltip?.offsetWidth ? (list.right - list.left) / tooltip.offsetWidth : 1;
  const scaleY = tooltip?.offsetHeight ? (list.bottom - list.top) / tooltip.offsetHeight : 1;
  const rtl = view.textDirection === Direction.RTL;
  const margin = 8;
  const leftRoom = list.left - space.left;
  const rightRoom = space.right - list.right;
  const width = info.right - info.left;
  const height = info.bottom - info.top;
  const side = rtl
    ? width <= leftRoom - margin ? 'left' : width <= rightRoom - margin ? 'right' : undefined
    : width <= rightRoom - margin ? 'right' : width <= leftRoom - margin ? 'left' : undefined;
  if (side) {
    const available = side === 'left' ? leftRoom : rightRoom;
    const top = Math.max(space.top, Math.min(option.top, space.bottom - height)) - list.top;
    const horizontal = side === 'left' ? 'right' : 'left';
    return {
      style: `top: ${top / scaleY}px; ${horizontal}: calc(100% + 4px); max-width: ${Math.min(400, available - margin) / scaleX}px`,
      class: `cm-completionInfo-${side}`,
    };
  }
  const below = space.bottom - list.bottom;
  const above = list.top - space.top;
  const drop = below >= height || below >= above;
  const alignLeft = rightRoom >= leftRoom;
  const available = alignLeft ? space.right - list.left : list.right - space.left;
  const maxWidth = Math.max(0, Math.min(400, available - margin));
  const vertical = drop ? 'top' : 'bottom';
  const horizontal = alignLeft ? 'left' : 'right';
  return {
    style: `${vertical}: calc(100% + 4px); ${horizontal}: 0; max-width: ${maxWidth / scaleX}px`,
    class: drop ? 'cm-completionInfo-below' : 'cm-completionInfo-above',
  };
};
const completionExtensions: Extension = [
  autocompletion({ override: [completionInInsertMode], defaultKeymap: false, positionInfo: placeCompletionInfo }),
  Prec.highest(keymap.of([
    ...completionKeymap.filter(binding => binding.key !== 'Ctrl-Space' && binding.key !== 'Escape').map(binding => {
      if (!binding.run) return binding;
      return { ...binding, run: whileInserting(binding.run) };
    }),
    { key: 'Escape', run: (view) => {
      if (!inserting(view) || completionStatus(view.state) !== 'active') return false;
      resetSignature(view);
      return closeCompletion(view);
    } },
    { key: 'Tab', run: whileInserting(acceptCompletion) },
    { key: 'Ctrl-n', run: navigateCompletion(true) },
    { key: 'Ctrl-p', run: navigateCompletion(false) },
    { key: 'Ctrl-c', run: (view) => { closeCompletion(view); return false; } },
    { key: 'Ctrl-[', run: (view) => { closeCompletion(view); return false; } },
  ])),
  EditorView.updateListener.of((update) => {
    if (!completionStatus(update.state) || inserting(update.view)) return;
    queueMicrotask(() => {
      const view = update.view;
      if (view.dom.isConnected && completionStatus(view.state) && !inserting(view)) closeCompletion(view);
    });
  }),
];

const signatureDismiss = [
  ViewPlugin.fromClass(class {
    private readonly cm: ReturnType<typeof getCM>;
    private readonly onMode: (event: { mode?: string }) => void;
    private wasInserting: boolean;
    constructor(view: EditorView) {
      this.cm = getCM(view);
      this.wasInserting = inserting(view);
      this.onMode = (event) => {
        const current = event?.mode === 'insert';
        if (this.wasInserting && !current) resetSignature(view);
        this.wasInserting = current;
      };
      this.cm?.on('vim-mode-change', this.onMode);
    }
    destroy() { this.cm?.off('vim-mode-change', this.onMode); }
  }),
  Prec.highest(keymap.of([{
    key: 'Escape',
    run: (view) => {
      if (!inserting(view)) resetSignature(view);
      return false;
    },
  }])),
];

const codeActionCapabilities = {
  clientCapabilities: {
    textDocument: {
      codeAction: {
        codeActionLiteralSupport: {
          codeActionKind: { valueSet: ['', 'quickfix', 'refactor', 'refactor.extract', 'refactor.inline', 'refactor.rewrite', 'source', 'source.organizeImports', 'source.fixAll'] },
        },
        dataSupport: true,
        resolveSupport: { properties: ['edit', 'command'] },
        isPreferredSupport: true,
        disabledSupport: true,
      },
    },
    workspace: {
      applyEdit: true,
      workspaceEdit: { documentChanges: true, failureHandling: 'abort' },
      executeCommand: { dynamicRegistration: false },
    },
  },
};

export type Target = { path: string; line: number; column: number };

const uriOf = (path: string) => `file://${path.split('/').map(encodeURIComponent).join('/')}`;
const pathOf = (uri: string) => decodeURIComponent(uri.replace(/^file:\/\//, ''));

export type LspPosition = { line: number; character: number };
type Range = { start: LspPosition; end: LspPosition };
type State = 'connecting' | 'open' | 'closed';
export type ServiceStatus = { server: string; root?: string; state: State | 'missing'; error?: string };

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const base64 = (bytes: Uint8Array) => {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
};
const unbase64 = (text: string) => Uint8Array.from(atob(text), (character) => character.charCodeAt(0));

const frame = (message: string) => {
  const body = encoder.encode(message);
  const header = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
  const bytes = new Uint8Array(header.length + body.length);
  bytes.set(header);
  bytes.set(body, header.length);
  return bytes;
};

// A server's output arrives in arbitrary chunks: a frame is the header, a blank line, and a JSON body the header measures
// in bytes, so a chunk boundary in any of them has to wait for the rest.
class Frames {
  private buffered = new Uint8Array(0);

  push(bytes: Uint8Array) {
    const joined = new Uint8Array(this.buffered.length + bytes.length);
    joined.set(this.buffered);
    joined.set(bytes, this.buffered.length);
    const messages: string[] = [];
    let offset = 0;
    for (;;) {
      let end = -1;
      for (let index = offset; index + 3 < joined.length && end < 0; index++) {
        if (joined[index] === 13 && joined[index + 1] === 10 && joined[index + 2] === 13 && joined[index + 3] === 10) end = index;
      }
      if (end < 0) break;
      const length = Number(/content-length:\s*(\d+)/i.exec(decoder.decode(joined.subarray(offset, end)))?.[1]);
      const start = end + 4;
      // A server writing to stdout behind the protocol would otherwise stall every frame behind it.
      if (!Number.isFinite(length)) { offset = start; continue; }
      if (joined.length - start < length) break;
      messages.push(decoder.decode(joined.subarray(start, start + length)));
      offset = start + length;
    }
    this.buffered = joined.slice(offset);
    return messages;
  }
}

const bufferText = Facet.define<() => string>();
const diagnostics = serverDiagnostics();
// A file whose last view goes away stays open briefly, so a jump back to it does not make the server read it again.
const documentRetention = 30_000;
type EditorFile = WorkspaceFile & { views: Set<EditorView>; diagnostics?: () => boolean; closing?: ReturnType<typeof setTimeout> };

// The server opens one document per URI even when several workspace tabs display that file.
class EditorWorkspace extends Workspace {
  files: EditorFile[] = [];
  private version = 0;
  private reporting?: EditorView;

  private showDiagnostics(view: EditorView, publish: () => boolean) {
    this.reporting = view;
    try { return publish(); } finally { this.reporting = undefined; }
  }

  publishDiagnostics(uri: string, version: number | null | undefined, publish: () => boolean) {
    const file = this.files.find(file => file.uri === uri);
    if (!file) return false;
    let handled = false;
    for (const view of file.views) if (this.showDiagnostics(view, publish)) handled = true;
    // A report that arrives while the file has no view is kept for the view that comes back, as long as it is current.
    if (handled || (!file.views.size && (version == null || version === file.version))) file.diagnostics = publish;
    return handled;
  }

  private closeDocument(file: EditorFile) {
    clearTimeout(file.closing);
    const index = this.files.indexOf(file);
    if (index >= 0) this.files.splice(index, 1);
    this.client.didClose(file.uri);
  }

  closeRetained(uri: string) {
    const file = this.files.find(file => file.uri === uri);
    if (!file || file.views.size) return;
    this.closeDocument(file);
  }

  private alignView(view: EditorView, file: EditorFile) {
    const plugin = LSPPlugin.get(view);
    if (!plugin) return;
    if (view.state.doc.eq(file.doc)) plugin.clear();
    else if (!plugin.syncedDoc.eq(file.doc)) {
      // A peer holding the same text knows which occurrence of a repeated line was edited.
      let changes;
      for (const other of file.views) {
        const peer = LSPPlugin.get(other);
        if (peer?.syncedDoc.eq(file.doc) && other.state.doc.eq(view.state.doc)) {
          changes = peer.unsyncedChanges;
          break;
        }
      }
      plugin.syncedDoc = file.doc;
      plugin.unsyncedChanges = changes ?? changesBetween(file.doc.toString(), view.state.doc.toString());
    }
  }

  openFile(uri: string, languageId: string, view: EditorView) {
    const existing = this.files.find(file => file.uri === uri);
    // A document kept open with no view is taken back only while it still says what the server was told. An edit the
    // server has not been sent closes it and opens the file again, as it would have been without the retention.
    if (existing && !existing.views.size && !view.state.doc.eq(existing.doc)) {
      this.closeDocument(existing);
    } else if (existing) {
      clearTimeout(existing.closing);
      existing.views.add(view);
      // The view's LSP plugin finishes constructing after openFile returns.
      queueMicrotask(() => {
        if (!existing.views.has(view)) return;
        this.alignView(view, existing);
        if (existing.diagnostics) this.showDiagnostics(view, existing.diagnostics);
      });
      return;
    }
    const views = new Set([view]);
    const file = { uri, languageId, version: this.version++, doc: view.state.doc, views,
      getView: (preferred = this.reporting) => {
        if (preferred && views.has(preferred)) return preferred;
        const open = [...views];
        return open.find(view => view.hasFocus) ?? open.find(view => view.dom.checkVisibility()) ?? open[0] ?? null;
      },
    };
    this.files.push(file);
    this.client.didOpen(file);
  }

  closeFile(uri: string, view: EditorView) {
    const file = this.files.find(file => file.uri === uri);
    if (!file || !file.views.delete(view) || file.views.size) return;
    const close = () => this.closeDocument(file);
    if (!this.takesChanges) { close(); return; }
    // Only opening the file again cancels this, and it cancels the close before it adds its view.
    file.closing = setTimeout(close, documentRetention);
  }

  // A server that takes no changes is told what a file says only when it is opened, so a document kept for a later
  // view would leave it reading an old text.
  private get takesChanges() {
    const sync = this.client.serverCapabilities?.textDocumentSync;
    return sync != null && (typeof sync === 'number' ? sync : sync.change ?? 0) !== 0;
  }

  disconnected() {
    for (const file of this.files) clearTimeout(file.closing);
  }

  syncFiles() {
    const updates = [];
    for (const file of this.files) {
      const view = file.getView();
      if (!view) continue;
      const text = view.state.facet(bufferText)[0]();
      const prevDoc = file.doc;
      const previous = prevDoc.toString();
      const plugin = LSPPlugin.get(view);
      if (text !== previous) {
        const changes = plugin && plugin.syncedDoc.eq(prevDoc) && view.state.doc.toString() === text
          ? plugin.unsyncedChanges : changesBetween(previous, text);
        file.doc = changes.apply(prevDoc);
        file.version = this.version++;
        file.diagnostics = undefined;
        updates.push({ file, prevDoc, changes });
      }
      for (const editor of file.views) this.alignView(editor, file);
    }
    return updates;
  }
}

class Session {
  readonly client: LSPClient;
  state: State = 'connecting';
  error?: string;
  upSince?: number;
  retired = false;
  private handlers = new Set<(message: string) => void>();
  private frames = new Frames();
  private published = new Map<string, LspDiagnostic[]>();
  applyEdit?: (edit: WorkspaceEdit) => Promise<void>;

  constructor(private context: UiContext, readonly info: LspSession, private changed: () => void) {
    const transport: Transport = {
      send: (message) => this.send(message),
      subscribe: (handler) => { this.handlers.add(handler); },
      unsubscribe: (handler) => { this.handlers.delete(handler); },
    };
    this.client = new LSPClient({
      workspace: client => new EditorWorkspace(client),
      rootUri: uriOf(info.root),
      initializationOptions: info.initializationOptions,
      timeout: info.timeout ?? 10_000,
      // A hover answers with whatever the server sends, which can be wider than the page it hovers over: the window-wide
      // space tooltips default to would let it cover the panels beside this one, so the tooltip lives inside the editor and
      // keeps to its page, where the sheet caps its size and the editor clips what is left.
      extensions: [diagnostics, completionExtensions, signature.of(signatureHelp()), signatureDismiss, codeActionCapabilities, hoverTooltips(), tooltips({
        position: 'absolute',
        tooltipSpace: (view) => view.scrollDOM.getBoundingClientRect(),
      })],
      // What a server says about itself is the window's notification; what it logs goes to the plugin's lsp file.
      notificationHandlers: {
        // The collection also syncs edits to the server, so it stays for every language; one that turns its diagnostics
        // off drops the reports here.
        'textDocument/publishDiagnostics': (client, params) => {
          this.published.set(params.uri, Array.isArray(params?.diagnostics) ? params.diagnostics : []);
          if (info.diagnostics === false) return true;
          return (client.workspace as EditorWorkspace).publishDiagnostics(params.uri, params.version,
            () => diagnostics.notificationHandlers!['textDocument/publishDiagnostics'](client, params));
        },
        'window/showMessage': (_client, params) => {
          const text = String(params?.message ?? '');
          if (text) this.context.notify[Number(params?.type) === 1 ? 'error' : Number(params?.type) === 2 ? 'warn' : 'info'](text);
          return true;
        },
        'window/logMessage': (_client, params) => { this.context.log.file('lsp').info(String(params?.message ?? '')); return true; },
      },
    }).connect(transport);
    // The handshake is only what the client says about itself: a server that never answers it is still one this window can
    // write to, so what it says is kept for the tooltip and the session stays up.
    void this.client.initializing.then(() => {
      this.up();
      // Servers that keep their settings out of the handshake take them as a configuration change once it is done.
      if (info.settings !== undefined) this.client.notification('workspace/didChangeConfiguration', { settings: info.settings });
    }, (problem: Error) => {
      // The card leaves; the status dot keeps the failure until a write confirms the transport.
      this.fail(problem);
    });
  }

  private up() {
    if (this.state === 'closed') return;
    if (this.state === 'open') {
      // A confirmed write retires a failure said while the session was already up.
      if (this.error === undefined) return;
      this.error = undefined;
      this.changed();
      return;
    }
    this.state = 'open';
    this.error = undefined;
    this.upSince = Date.now();
    this.changed();
  }

  private fail(problem: unknown) {
    if (this.closed) return;
    const message = errorMessage(problem);
    if (this.error !== message) this.context.notify.error(message);
    this.error = message;
    this.changed();
  }

  private send(message: string) {
    // The client can send queued messages after the session closes.
    if (this.state === 'closed') return;
    // A refused write can be a transport outage. Only a node-reported exit closes the session.
    const { session, generation } = this.info;
    void this.context.ui.request('lsp-write', { session, generation, data: base64(frame(message)) }).then(
      // A successful write confirms the transport even if initialization is still pending.
      () => this.up(),
      (problem: Error) => this.fail(problem),
    );
  }

  receive(data: string) {
    for (const message of this.frames.push(unbase64(data))) {
      let request: { id?: unknown; method?: string; params?: { edit?: WorkspaceEdit } } | undefined;
      try { request = JSON.parse(message); } catch { /* not JSON: leave it to the client */ }
      // The LSP client handles server notifications only and rejects server requests, so workspace/applyEdit is answered here.
      if (request && request.id !== undefined && request.method === 'workspace/applyEdit') {
        void this.answerApplyEdit(request.id, request.params?.edit ?? {});
        continue;
      }
      for (const handler of this.handlers) handler(message);
    }
  }

  private async answerApplyEdit(id: unknown, edit: WorkspaceEdit) {
    let result: { applied: boolean; failureReason?: string };
    try {
      if (!this.applyEdit) throw new Error('没有正在执行的代码操作');
      await this.applyEdit(edit);
      result = { applied: true };
    } catch (problem) {
      result = { applied: false, failureReason: errorMessage(problem) };
    }
    this.send(JSON.stringify({ jsonrpc: '2.0', id, result }));
  }

  diagnosticsFor(uri: string) {
    return this.published.get(uri) ?? [];
  }

  stop(reason: string) {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.error = reason;
    this.handlers.clear();
    this.client.disconnect();
    this.changed();
  }

  exit(code?: number) { this.stop(code === undefined ? '语言服务已断开' : `语言服务已退出 (${code})`); }

  get closed() { return this.state === 'closed'; }

  get unexpected() { return this.closed && !this.retired; }

  supports(feature: keyof typeof features) {
    return Boolean((this.client.serverCapabilities as Record<string, unknown> | null)?.[features[feature].capability]);
  }

  request<T>(feature: keyof typeof features, params: unknown, signal: AbortSignal) {
    return this.call<T>(features[feature].method, params, signal);
  }

  call<T>(method: string, params: unknown, signal?: AbortSignal): Promise<T | undefined> {
    if (this.closed || signal?.aborted) return Promise.resolve(undefined);
    this.client.sync();
    const answer = this.client.request(method, params) as Promise<T>;
    if (!signal) return answer;
    return new Promise<T | undefined>((resolve, reject) => {
      const cancel = () => {
        // The client creates the request in a microtask, so the cancellation follows it there.
        queueMicrotask(() => this.client.cancelRequest(params));
        resolve(undefined);
      };
      signal.addEventListener('abort', cancel, { once: true });
      answer.then(
        (value) => { signal.removeEventListener('abort', cancel); resolve(value); },
        (problem: Error) => { signal.removeEventListener('abort', cancel); reject(problem); },
      );
    });
  }
}

type TreeSymbol = { name: string; kind: number; selectionRange: Range; children?: TreeSymbol[] };
type FlatSymbol = { name: string; kind: number; containerName?: string; location: { range: Range } };
type ServerSymbol = TreeSymbol | FlatSymbol;
export type FileSymbol = { name: string; line: number; column: number; children?: FileSymbol[] };

// Module, namespace, class, enum, interface, object, struct.
const containers = new Set([2, 3, 5, 10, 11, 19, 23]);
// Containers plus method, property, field, constructor, function, constant, enum member.
const listed = new Set([...containers, 6, 7, 8, 9, 12, 14, 22]);
// Skip synthetic names such as <unknown>, [computed] and anonymous callbacks.
const unnamed = (name: string) => name.startsWith('<') || name.startsWith('[') || name.includes(' callback');
const isTree = (item: ServerSymbol): item is TreeSymbol => 'selectionRange' in item;

function outline(items: ServerSymbol[]): FileSymbol[] {
  const covers = (outer: FlatSymbol, inner: FlatSymbol) => {
    const outerSpan = outer.location.range;
    const innerSpan = inner.location.range;
    return comparePos(outerSpan.start, innerSpan.start) <= 0 && comparePos(innerSpan.end, outerSpan.end) <= 0;
  };
  // Flat answers carry no hierarchy; container names and covering ranges give a best-effort grouping.
  const byName = new Map<string, FlatSymbol[]>();
  for (const item of items) {
    if (isTree(item)) continue;
    byName.set(item.name, [...(byName.get(item.name) ?? []), item]);
  }
  const held = new Map<FlatSymbol, FlatSymbol[]>();
  const roots: ServerSymbol[] = [];
  for (const item of items) {
    if (isTree(item)) { roots.push(item); continue; }
    const possibleHolders = (item.containerName === undefined ? [] : byName.get(item.containerName) ?? [])
      .filter((candidate) => candidate !== item && covers(candidate, item));
    const holder: FlatSymbol | undefined = possibleHolders.length === 0
      ? undefined
      : possibleHolders.reduce((innermost, candidate) => (covers(innermost, candidate) ? candidate : innermost));
    if (holder === undefined) roots.push(item);
    else held.set(holder, [...(held.get(holder) ?? []), item]);
  }
  const branch = (entries: ServerSymbol[]): FileSymbol[] => entries.flatMap((item) => {
    if (unnamed(item.name) || !listed.has(item.kind)) return [];
    const range = isTree(item) ? item.selectionRange : item.location.range;
    const children = containers.has(item.kind) ? branch(isTree(item) ? item.children ?? [] : held.get(item) ?? []) : [];
    return [{ name: item.name, line: range.start.line + 1, column: range.start.character + 1, ...(children.length === 0 ? {} : { children }) }];
  });
  return branch(roots);
}

// Some servers answer before indexing the newly opened document.
const reask = async <T>(ask: () => Promise<T>, done: (answer: T) => boolean, rounds: number, signal: AbortSignal) => {
  let answer = await ask();
  for (let round = 0; round < rounds && !done(answer) && !signal.aborted; round++) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (signal.aborted) break;
    answer = await ask();
  }
  return answer;
};

// Back off after unexpected exits on a disconnected or failing machine.
const reviveWaits = [1000, 3000, 7000];
// A stable session restores its restart budget.
const healthyFor = 30_000;
type ServerGroup = { machine: string; client?: Session; tries: number; timer?: ReturnType<typeof setTimeout> };
export type DisplayedFile = OpenOptions & { reading: boolean };

// Create a new client on restart. The LSP package has no client reset operation.
export class LanguageServices {
  // The main process shares its session table across windows, so this window token keeps its processes separate.
  private readonly owner = crypto.randomUUID();
  // A failed file can still need a retry after the last user of a replacement process leaves.
  private servers = new Map<string, ServerGroup>();
  private byFile = new Map<string, { session: Session; options: OpenOptions }>();
  private opening = new Map<string, { machine: string; group?: ServerGroup }>();
  private unclaimed = new Map<number, { session: string; machine: string }>();
  private disposed = false;
  private off: (() => void)[];
  private listeners = new Set<() => void>();
  private missing = new Map<string, { error: string; language: string }>();

  constructor(private context: UiContext, private shownFiles: () => DisplayedFile[]) {
    this.off = [
      context.ui.subscribe<LspData>('lsp-data', event => this.client(event)?.receive(event.data)),
      context.ui.subscribe<LspExit>('lsp-exit', event => this.client(event)?.exit(event.code)),
    ];
  }

  private get demand() {
    const files = new Set<string>(), reading = new Set<string>();
    if (!this.disposed) for (const file of this.shownFiles()) {
      files.add(fileKey(file));
      if (file.reading) reading.add(machineKey(file.machine));
    }
    return { files, reading };
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }

  private client({ session, generation }: LspProcess) {
    const running = this.servers.get(session)?.client;
    return running && running.info.generation === generation ? running : undefined;
  }

  private changed() {
    this.notify();
    for (const [session, group] of this.servers) {
      if (group.client?.unexpected) this.revive(session, group, group.client);
    }
  }

  extension(options: OpenOptions, readText: () => string): Extension {
    const found = this.session(options);
    return found ? [bufferText.of(readText), found.client.plugin(uriOf(options.path), options.language)] : [];
  }

  async open(options: OpenOptions, revival?: ServerGroup, automatic = false) {
    const key = fileKey(options);
    if (!this.demand.files.has(key)) return;
    const opening = { machine: machineKey(options.machine), group: revival };
    this.opening.set(key, opening);
    const needed = () => {
      const prior = this.byFile.get(key);
      return this.opening.get(key) === opening && this.demand.files.has(key)
        && (!revival || (prior && this.servers.get(prior.session.info.session) === revival));
    };
    // Automatic attempts preserve the exit diagnostic. An explicit open reports its launch failure.
    try {
      const info = await this.context.ui.request<LspSession | null>('lsp-open', { ...options, owner: this.owner })
        .catch((problem: unknown) => {
          if (!automatic && needed()) this.missing.set(key, { error: errorMessage(problem), language: options.language });
          return null;
        });
      if (!info) {
        if (this.opening.get(key) !== opening) return;
        const prior = this.byFile.get(key);
        if (prior && prior.options.language !== options.language) this.byFile.delete(key);
        if (automatic && revival && prior && needed()) this.scheduleRetry(prior.session.info.session, revival);
        return;
      }
      if (!needed()) { this.unclaimed.set(info.generation, { session: info.session, machine: opening.machine }); return; }
      this.missing.delete(key);
      let group = this.servers.get(info.session);
      if (!group) {
        group = { machine: opening.machine, tries: 0 };
        this.servers.set(info.session, group);
      }
      let running = group.client;
      if (!running || info.generation > running.info.generation) {
        // The replacement's open reply can arrive before the previous process's exit.
        if (running && !running.closed) {
          running.exit();
          group = this.servers.get(info.session)!;
        }
        running = new Session(this.context, info, () => this.changed());
        group.client = running;
      }
      this.byFile.set(key, { session: running, options });
      if (info.exit && info.generation === running.info.generation) running.exit(info.exit.code);
      this.changed();
    } finally {
      if (this.opening.get(key) === opening) {
        this.opening.delete(key);
        if (!this.session(options)) this.notify();
      }
      await this.closeUnused();
    }
  }

  // An open view follows the replacement session after a restart.
  session(options: OpenOptions) {
    const stored = this.byFile.get(fileKey(options));
    const found = stored?.options.language === options.language ? stored.session : undefined;
    return found && !found.closed ? found : undefined;
  }

  // Symbol and location requests may arrive while the editor's open is still pending.
  private async query<T>(options: OpenOptions, feature: keyof typeof features,
    ask: (found: Session, signal: AbortSignal) => Promise<T[]>, signal?: AbortSignal): Promise<T[]> {
    const key = fileKey(options);
    if (!this.session(options) && this.opening.has(key)) await new Promise<void>((resolve) => {
      let stop = () => {};
      const finish = () => {
        stop();
        signal?.removeEventListener('abort', finish);
        resolve();
      };
      stop = this.subscribe(() => {
        if (!this.session(options) && this.opening.has(key)) return;
        finish();
      });
      signal?.addEventListener('abort', finish, { once: true });
      if (signal?.aborted) finish();
    });
    const found = this.session(options);
    if (!found || signal?.aborted) return [];
    const controller = new AbortController();
    const cancel = () => controller.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    const stop = this.subscribe(() => { if (found.closed) controller.abort(); });
    const aborted = new Promise<T[]>(resolve => controller.signal.addEventListener('abort', () => resolve([]), { once: true }));
    try {
      const answer = found.client.initializing.then(() => controller.signal.aborted ? [] : found.supports(feature) ? ask(found, controller.signal) : [], () => []);
      return await Promise.race([answer, aborted]);
    } finally {
      stop();
      signal?.removeEventListener('abort', cancel);
    }
  }

  symbols(options: OpenOptions): Promise<FileSymbol[]> {
    return this.query(options, 'documentSymbol', async (found, signal) => {
      const ask = () => found.request<ServerSymbol[] | null>('documentSymbol', { textDocument: { uri: uriOf(options.path) } }, signal).catch((problem: unknown) => {
        // A server that cannot answer leaves the symbol list empty; a non-abort failure is logged once.
        if (!signal.aborted) this.context.log.file('lsp').warn(`documentSymbol: ${errorMessage(problem)}`);
        return undefined;
      });
      // Indexing may still be in progress when the first symbol list is empty.
      const answer = await reask(ask, (symbols) => found.closed || symbols === undefined || (Array.isArray(symbols) && symbols.length > 0), 10, signal);
      return Array.isArray(answer) ? outline(answer) : [];
    });
  }

  locations(options: OpenOptions, position: LspPosition, feature: LocationFeature, signal?: AbortSignal): Promise<Target[]> {
    return this.query(options, feature, async (found, requestSignal) => {
      const extra = feature === 'references' ? { context: { includeDeclaration: true } } : {};
      const result = await found.request<unknown>(feature, {
        textDocument: { uri: uriOf(options.path) }, position, ...extra,
      }, requestSignal).catch((problem: unknown) => {
        // A failed lookup returns no locations; abort is the expected cancel path and stays quiet.
        if (!requestSignal.aborted) this.context.log.file('lsp').warn(`${feature}: ${errorMessage(problem)}`);
        return undefined;
      });
      const places = Array.isArray(result) ? result : result ? [result] : [];
      return (places as ({ uri: string; range: Range } | { targetUri: string; targetSelectionRange: Range })[]).map((item) => {
        const [uri, range] = 'targetUri' in item ? [item.targetUri, item.targetSelectionRange] : [item.uri, item.range];
        return { path: pathOf(uri), line: range.start.line + 1, column: range.start.character + 1 };
      });
    }, signal);
  }

  supports(options: OpenOptions, feature: keyof typeof features) {
    return this.session(options)?.supports(feature) ?? false;
  }

  codeActions(options: OpenOptions, range: Range, signal?: AbortSignal): Promise<CodeActionEntry[]> {
    return this.query(options, 'codeAction', async (found, requestSignal) => {
      const uri = uriOf(options.path);
      const diagnostics = found.diagnosticsFor(uri).filter(item => rangesOverlap(item.range, range));
      const base = { textDocument: { uri }, range, context: { diagnostics, triggerKind: 1 } };
      const provider = found.client.serverCapabilities?.codeActionProvider as boolean | { codeActionKinds?: string[] } | undefined;
      const declared = provider && typeof provider === 'object' && Array.isArray(provider.codeActionKinds) ? provider.codeActionKinds : undefined;
      const allows = (kind: string) => !declared || declared.length === 0
        || declared.some(candidate => candidate === kind || candidate.startsWith(`${kind}.`) || kind.startsWith(`${candidate}.`));
      const sourceKinds = ['source.organizeImports', 'source.fixAll'].filter(allows);
      const sourceAnswer = sourceKinds.length
        ? await found.request<unknown>('codeAction', { ...base, context: { ...base.context, only: sourceKinds } }, requestSignal).catch((problem: unknown) => {
          // Source actions are optional: a failure keeps the generic actions requested below available.
          if (!requestSignal.aborted) this.context.log.file('lsp').warn(`source codeAction: ${errorMessage(problem)}`);
          return undefined;
        })
        : undefined;
      // The source request runs first: resolvable quick fixes returned by the generic request stay live on the server.
      const baseAnswer = await found.request<unknown>('codeAction', base, requestSignal);
      const parse = (answer: unknown, allowed?: string[]) => {
        const list = Array.isArray(answer) ? answer : answer ? [answer] : [];
        const parsed: CodeActionEntry[] = [];
        for (const item of list as (LspCodeAction | Command)[]) {
          const action = normalizeAction(item);
          if (!action || action.disabled) continue;
          if (allowed && !allowed.some(kind => action.kind === kind || action.kind?.startsWith(`${kind}.`))) continue;
          parsed.push({ title: action.title, kind: action.kind, action });
        }
        return parsed;
      };
      const baseEntries = parse(baseAnswer);
      const sourceEntries = parse(sourceAnswer, sourceKinds);
      const seen = new Set(baseEntries.map(entry => `${entry.title}\0${entry.kind ?? ''}`));
      const extra = sourceEntries.filter((entry) => {
        const key = `${entry.title}\0${entry.kind ?? ''}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return [...baseEntries, ...extra];
    }, signal);
  }

  async applyCodeAction(options: OpenOptions, entry: CodeActionEntry) {
    const found = this.session(options);
    if (!found) throw new Error('语言服务已关闭');
    let action = entry.action;
    if (!action.edit && action.data !== undefined) {
      const provider = found.client.serverCapabilities?.codeActionProvider as boolean | { resolveProvider?: boolean } | undefined;
      if (provider && typeof provider === 'object' && provider.resolveProvider) {
        const resolved = await found.call<LspCodeAction>('codeAction/resolve', action);
        if (resolved) action = resolved;
      }
    }
    if (action.disabled) throw new Error(action.disabled.reason || '该代码操作不可用');
    if (action.edit) await this.applyWorkspaceEdit(found, options.machine, action.edit);
    if (action.command) await this.executeCommand(found, options.machine, action.command);
  }

  private async executeCommand(session: Session, machine: FileClick['machine'], command: Command) {
    const provider = session.client.serverCapabilities?.executeCommandProvider as { commands?: string[] } | undefined;
    if (!provider || (Array.isArray(provider.commands) && provider.commands.length && !provider.commands.includes(command.command))) return;
    session.applyEdit = (edit) => this.applyWorkspaceEdit(session, machine, edit);
    try {
      await session.call('workspace/executeCommand', { command: command.command, arguments: command.arguments ?? [] });
    } finally {
      session.applyEdit = undefined;
    }
  }

  private async applyWorkspaceEdit(session: Session, machine: FileClick['machine'], edit: WorkspaceEdit) {
    const client = session.client;
    const workspace = client.workspace as EditorWorkspace;
    const edits = new Map<string, TextEdit[]>();
    const add = (uri: string, list: TextEdit[]) => edits.set(uri, [...(edits.get(uri) ?? []), ...(list ?? [])]);
    if (Array.isArray(edit.documentChanges) && edit.documentChanges.length) {
      for (const change of edit.documentChanges) {
        if (change && 'textDocument' in change) add(change.textDocument.uri, change.edits);
        else throw new Error('暂不支持创建、重命名或删除文件的代码操作');
      }
    } else if (edit.changes) {
      for (const [uri, list] of Object.entries(edit.changes)) add(uri, list);
    }
    if (!edits.size) return;
    await client.withMapping(async (mapping) => {
      for (const [uri, list] of edits) {
        if (!list.length) continue;
        const workspaceFile = workspace.files.find(file => file.uri === uri);
        if (workspaceFile?.views.size) {
          const changes = list.map((item) => {
            const from = mapping.mapPosition(uri, item.range.start);
            const to = mapping.mapPosition(uri, item.range.end);
            return { from: Math.min(from, to), to: Math.max(from, to), insert: item.newText };
          });
          workspace.updateFile(uri, { changes, userEvent: 'lsp-code-action' });
        } else {
          workspace.closeRetained(uri);
          const path = pathOf(uri);
          const result = await this.context.ui.request<ReadResult>('read', { machine, path });
          if (!('text' in result)) throw new Error('reason' in result ? result.reason : `无法读取 ${path}`);
          const bom = result.text.startsWith('\uFEFF') ? '\uFEFF' : '';
          const raw = result.text.slice(bom.length);
          const text = bom + applyTextEdits(raw, list);
          await this.context.ui.request('write', { machine, path, text });
        }
      }
    });
  }

  private describe(recorded: Session): ServiceStatus {
    return { server: recorded.info.server, root: recorded.info.root, state: recorded.state, error: recorded.error };
  }

  status(options: OpenOptions): ServiceStatus | undefined {
    const key = fileKey(options);
    const stored = this.byFile.get(key);
    const recorded = stored?.options.language === options.language ? stored.session : undefined;
    if (recorded && !recorded.closed) return this.describe(recorded);
    const missing = this.missing.get(key);
    // A missing executable has no reported server name.
    if (missing?.language === options.language) return { server: missing.language, state: 'missing', error: missing.error };
    return recorded && this.describe(recorded);
  }

  async restart(options: OpenOptions) {
    const key = fileKey(options);
    if (!this.demand.files.has(key)) return;
    const stored = this.byFile.get(key);
    const found = stored?.options.language === options.language ? stored.session : undefined;
    if (!found || this.servers.get(found.info.session)?.client !== found) { await this.open(options); return; }
    const session = found.info.session;
    clearTimeout(this.servers.get(session)?.timer);
    const revival = { machine: machineKey(options.machine), client: found, tries: 0 };
    this.servers.set(session, revival);
    await this.letGo(found, '语言服务已重启');
    await this.reopenFiles(session, revival);
  }

  private async reopenFiles(session: string, revival: ServerGroup, automatic = false) {
    if (this.servers.get(session) !== revival) return;
    // A new project marker can move only some of the open files to another server.
    const { files: wanted } = this.demand;
    const files = [...this.byFile].filter(([key, file]) => wanted.has(key) && file.session.info.session === session
      && file.session.closed && (!automatic || this.opening.get(key)?.group !== revival));
    if (automatic && files.length) revival.tries++;
    await Promise.all(files.map(([, file]) => this.open(file.options, revival, automatic)));
  }

  private scheduleRetry(session: string, group: ServerGroup) {
    if (this.servers.get(session) !== group || group.timer !== undefined || group.tries >= reviveWaits.length) return;
    group.timer = setTimeout(() => {
      group.timer = undefined;
      void this.reopenFiles(session, group, true);
    }, reviveWaits[group.tries]);
  }

  private revive(session: string, revival: ServerGroup, gone: Session) {
    gone.retired = true;
    if (gone.upSince !== undefined && Date.now() - gone.upSince >= healthyFor) {
      clearTimeout(revival.timer);
      revival = { machine: revival.machine, client: gone, tries: 0 };
      this.servers.set(session, revival);
    }
    this.scheduleRetry(session, revival);
  }

  // Retire before closing so an intentional stop cannot schedule a restart.
  private async letGo(found: Session, reason: string) {
    if (found.closed) return;
    found.retired = true;
    found.stop(reason);
    const { session, generation } = found.info;
    await this.context.ui.request('lsp-close', { session, generation }).catch((error: unknown) => {
      // The session is already retired here; log a failed close so a server left running can be diagnosed.
      this.context.log.file('lsp').warn(`lsp-close ${session}: ${errorMessage(error)}`);
    });
  }

  async closeUnused() {
    const { files: wanted, reading: pending } = this.demand;
    const openingCount = this.opening.size;
    for (const key of this.opening.keys()) if (!wanted.has(key)) this.opening.delete(key);
    for (const key of this.byFile.keys()) if (!wanted.has(key)) this.byFile.delete(key);
    for (const key of this.missing.keys()) if (!wanted.has(key)) this.missing.delete(key);
    // A displayed file can claim a shared server after both its read and its project lookup finish.
    for (const open of this.opening.values()) pending.add(open.machine);
    const closes: Promise<unknown>[] = [];
    const clients = [...this.byFile.values()].map(file => file.session);
    for (const [session, group] of this.servers) {
      const running = group.client;
      if (running) {
        this.unclaimed.delete(running.info.generation);
        if (clients.includes(running) || pending.has(group.machine)) continue;
        group.client = undefined;
        closes.push(this.letGo(running, '语言服务已关闭'));
      }
      if (!clients.some(client => client.info.session === session)) {
        clearTimeout(group.timer);
        this.servers.delete(session);
      }
    }
    for (const [generation, { session, machine }] of this.unclaimed) {
      if (pending.has(machine)) continue;
      this.unclaimed.delete(generation);
      closes.push(this.context.ui.request('lsp-close', { session, generation }).catch((error: unknown) => {
        // The unclaimed server is no longer tracked here; log a failed close for diagnosis.
        this.context.log.file('lsp').warn(`lsp-close ${session}: ${errorMessage(error)}`);
      }));
    }
    if (closes.length || this.opening.size !== openingCount) this.notify();
    await Promise.all(closes);
  }

  dispose() {
    this.disposed = true;
    void this.closeUnused();
    for (const dispose of this.off) dispose();
  }
}
