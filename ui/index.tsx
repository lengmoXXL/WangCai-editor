import { closeBrackets, deleteBracketPair } from '@codemirror/autocomplete';
import { deleteCharBackwardStrict, deleteCharForward, history as undoHistory, indentMore, insertNewlineAndIndent } from '@codemirror/commands';
import { indentUnit } from '@codemirror/language';
import { Annotation, Compartment, EditorState, Prec, Transaction } from '@codemirror/state';
import { EditorView, keymap } from '@codemirror/view';
import { Vim, getCM, type CodeMirrorV } from '@replit/codemirror-vim';
import { createRoot } from 'react-dom/client';
import { useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { Theme, WorkspaceActive } from '@lengmoxxl/sdk';
import { bindKeys } from '@lengmoxxl/sdk/keys';
import type { TabRecord, UiContext } from '@lengmoxxl/sdk/channel';
import { LanguageServices, serviceFor, type CodeActionEntry, type DisplayedFile, type LocationFeature, type LspPosition, type ServiceStatus, type Target } from './lsp';
import { languageOf, modeFor, subscribeModes, trackModes } from './mode';
import { markdownPreview } from './preview';
import { editorTheme, trackTheme } from './theme';
import { cursorPosition, inserting, mapVimAction, restorePosition, viewChrome, viewOf } from './view';
import { DiffView, parseGitUri } from './diff';
import { fileBuffers, type OpenFile } from './files';
import { Search, searchLocationKey } from './search';
import { errorMessage, fileKey, parseFileUri, type FileClick, type GitUri, type History, type HistoryEntry } from '../shared';
import { Address, Glass, Navigation, Overlay, pageOf, writing, type Navigate, type PageProps } from './chrome';
import './style.css';

const identity = { id: 'editor', title: '编辑器' };
export const title = identity.title;
let activeWorkspaceId: string | undefined;

// Vim collapses a visual selection on keydown. Keep its range until the native paste event.
const mac = /Mac/.test(navigator.platform);
const beforePaste = new WeakMap<EditorView, EditorState>();
const pasteOverSelection = Prec.high(EditorView.domEventHandlers({
  keydown: (event, view) => {
    if (event.key === 'v' && (mac ? event.metaKey : event.ctrlKey) && !view.state.selection.main.empty) beforePaste.set(view, view.state);
    else beforePaste.delete(view);
    return false;
  },
  paste: (_event, view) => {
    const previous = beforePaste.get(view);
    beforePaste.delete(view);
    if (previous?.doc === view.state.doc && !previous.selection.eq(view.state.selection)) {
      view.dispatch({ selection: previous.selection });
    }
    return false;
  },
}));

// Outside insert mode Tab is not typing: leave it to vim and the shell's focus walk.
const tab = Prec.high(keymap.of([{
  key: 'Tab',
  run: (view) => {
    if (!inserting(view)) return false;
    const { state } = view;
    if (state.selection.ranges.some((range) => !range.empty)) return indentMore(view);
    view.dispatch(state.replaceSelection(state.facet(indentUnit)), { scrollIntoView: true, userEvent: 'input' });
    return true;
  },
}]));
// Enter while inserting opens the line with the same indent `o` uses. Low precedence lets a mode's own Enter
// (Markdown list continuation) answer first; outside insert mode the key stays with vim.
const enter = Prec.low(keymap.of([{
  key: 'Enter',
  run: (view) => {
    if (!inserting(view)) return false;
    return insertNewlineAndIndent(view);
  },
}]));
// Native Backspace can miss the character before an inline decorative widget (a lint point, for example) at the
// caret; delete through the editor while inserting, and leave normal-mode keys to vim.
const eraseBackward = (view: EditorView) => inserting(view) && (deleteBracketPair(view) || deleteCharBackwardStrict(view));
const eraseForward = (view: EditorView) => inserting(view) && deleteCharForward(view);
const erase = Prec.high(keymap.of([
  { key: 'Backspace', run: eraseBackward, shift: eraseBackward },
  { key: 'Delete', run: eraseForward },
]));
const chrome = [tab, enter, erase, pasteOverSelection, ...viewChrome, closeBrackets(), undoHistory(),
  EditorState.tabSize.of(2), indentUnit.of('  ')];
let services: LanguageServices | undefined;
const histories = new Map<string, History>();
const historyCeiling = 200;
let openBuffer: ReturnType<typeof fileBuffers>;
// A jump records departure and arrival in one turn. Flush immediately when a tab closes.
let pendingSave: ReturnType<typeof setTimeout> | undefined;
const writeHistory = (context: UiContext) => {
  void context.ui.request('save-history', Object.fromEntries(histories)).catch((error: unknown) => {
    // History persistence is best-effort; a failed save is logged and the in-memory navigation stays usable.
    context.log.warn(`Save history: ${errorMessage(error)}`);
  });
};
const saveHistory = (context: UiContext) => {
  if (pendingSave !== undefined) return;
  pendingSave = setTimeout(() => { pendingSave = undefined; writeHistory(context); });
};
const saveHistoryNow = (context: UiContext) => {
  clearTimeout(pendingSave);
  pendingSave = undefined;
  writeHistory(context);
};
// History objects follow a tab when the shell assigns it to a workspace.
type MountedPage = { navigate: Navigate; serviceFile?: DisplayedFile };
const pages = new Map<History, MountedPage>();

type LocationAction = { feature: LocationFeature; keys: string; label: string; title: string };
type MenuEntry = { id: string; label: string; run: () => void };
const codeActionKeys = 'ga';
const locationActions: LocationAction[] = [
  { feature: 'definition', keys: 'gd', label: '转到定义', title: '定义' },
  { feature: 'declaration', keys: 'gD', label: '转到声明', title: '声明' },
  { feature: 'implementation', keys: 'gi', label: '转到实现', title: '实现' },
  { feature: 'typeDefinition', keys: 'gT', label: '转到类型定义', title: '类型定义' },
  { feature: 'references', keys: 'gr', label: '查找引用', title: '引用' },
];
const pageKeys = new Map<EditorView, { jump: (action: LocationAction) => void; codeAction: () => void; write: () => void }>();
for (const action of locationActions) {
  mapVimAction(action.keys, `wangcai-${action.feature}`, view => pageKeys.get(view)?.jump(action));
}
mapVimAction(codeActionKeys, 'wangcai-codeAction', view => pageKeys.get(view)?.codeAction());
Vim.defineEx('write', 'w', (cm) => {
  const view = viewOf(cm);
  if (view) pageKeys.get(view)?.write();
});

const stateLabels: Record<ServiceStatus['state'], string> = { connecting: '正在启动', open: '运行中', closed: '已退出', missing: '未启动' };

function LspStatus({ file, workspace }: { file: HistoryEntry; workspace?: FileClick }) {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  useEffect(() => services?.subscribe(rerender), []);
  const options = serviceFor(file, workspace);
  const status = options && services?.status(options);
  if (!options || !status) return null;
  const failed = status.state === 'connecting' && !!status.error;
  return <div className="editor-lsp-wrap">
    <button className={`editor-icon editor-lsp ${status.state}${failed ? ' failed' : ''}`} type="button" aria-label={`语言服务：${status.server}`}
      onClick={() => void services?.restart(options)}>
      <span className="editor-lsp-dot" />
    </button>
    <div className="editor-lsp-detail" role="tooltip">
      <span className="editor-lsp-name">{status.server}</span>
      <span>{failed ? '启动失败' : stateLabels[status.state]}</span>
      {status.root && <span>{status.root}</span>}
      {status.error && <span>{status.error}</span>}
      <span>{status.state === 'missing' ? '点击重试' : '点击重启这个服务'}</span>
    </div>
  </div>;
}

const lspPosition = (view: EditorView): LspPosition => {
  const at = cursorPosition(view.state);
  return { line: at.line - 1, character: at.column - 1 };
};

const bufferUpdate = Annotation.define<boolean>();

// Store a fraction so the page keeps its relative width when the pane resizes.
const widthKey = 'editor-page-width';
const minPageWidth = 200;
const keptShare = () => {
  const kept = Number(localStorage.getItem(widthKey));
  return kept > 0 && kept <= 1 ? kept : 1;
};
const wrapKey = 'editor-wrap';

function EditorPage({ context, file, opened, peeking, navigate, preview, wrap, workspace, workspaceLoading, known, language, reloadPreview }: { context: UiContext; file: HistoryEntry; opened: OpenFile; peeking: boolean; navigate: Navigate; preview: boolean; wrap: boolean; workspace?: FileClick; workspaceLoading: boolean; known?: (file: FileClick) => boolean; language?: string; reloadPreview: number }) {
  const element = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const divider = useRef<HTMLDivElement>(null);
  const dragged = useRef({ at: 0, width: 0 });
  const control = useRef<EditorView>(undefined);
  const pendingJump = useRef<{ question: string; controller: AbortController }>(undefined);
  const pendingActions = useRef<AbortController>(undefined);
  const [menu, setMenu] = useState<{ x: number; y: number; entries: MenuEntry[] }>();
  const [places, setPlaces] = useState<{ title: string; targets: Target[]; departure: HistoryEntry }>();
  const [actions, setActions] = useState<CodeActionEntry[]>();
  const placePaths = useMemo(() => {
    const byName = new Map<string, string>();
    for (const { path } of places?.targets ?? []) {
      const name = path.slice(path.lastIndexOf('/') + 1);
      if (!byName.has(name)) byName.set(name, path);
      else if (byName.get(name) !== path) byName.set(name, '');
    }
    return byName;
  }, [places]);
  const key = fileKey(file);
  const scope = workspace && fileKey(workspace);
  const options = useMemo(() => serviceFor(file, workspace), [key, scope, language]);
  const [session, setSession] = useState(() => options && services?.session(options));
  // Reconfigure the server in place to preserve editor history and in-progress input.
  const server = useMemo(() => new Compartment(), []);
  const previewComp = useMemo(() => new Compartment(), []);
  const wrapping = useMemo(() => new Compartment(), []);
  const previewApi = useMemo(() => preview ? markdownPreview(context, file, navigate, known, workspace) : undefined, [preview, context, key, navigate, known, scope]);
  const previewExtension = useMemo(() => previewApi?.extensions ?? [], [previewApi]);
  const previewReloaded = useRef(0);
  useEffect(() => {
    if (reloadPreview <= previewReloaded.current) return;
    previewReloaded.current = reloadPreview;
    previewApi?.refresh();
  }, [reloadPreview, previewApi]);
  // A replacement session needs a new extension even when the file stays open.
  const link = useMemo(() => (options && services ? services.extension(options, () => opened.buffer.text!) : []), [options, session, opened]);
  useEffect(() => {
    const running = services;
    // Wait while the workspace is reloaded so the server is not opened with the previous workspace root.
    if (!running || workspaceLoading) return;
    if (!options) {
      setSession(undefined);
      void running.closeUnused();
      return;
    }
    void running.open(options);
    setSession(running.session(options));
    return running.subscribe(() => setSession(running.session(options)));
  }, [options, workspaceLoading]);
  // View callbacks outlive individual history entries for the same file.
  const shown = useRef(file);
  useLayoutEffect(() => { shown.current = file; }, [file]);
  const jumpFrom = (departure: HistoryEntry, target: Target) => {
    navigate({ type: 'file', machine: departure.machine, ...target }, departure);
  };
  const goAt = async ({ feature, title }: LocationAction, at: LspPosition) => {
    const view = control.current;
    if (!view || !options || !services) return;
    const question = `${feature}\0${options.path}\0${at.line}:${at.character}`;
    // Repeating the same jump while it is pending leaves the first question to finish.
    if (pendingJump.current?.question === question) return;
    pendingJump.current?.controller.abort();
    const request = { question, controller: new AbortController() };
    pendingJump.current = request;
    const departure = { ...shown.current, line: at.line + 1, column: at.character + 1, top: view.scrollDOM.scrollTop };
    try {
      const found = await services.locations(options, at, feature, request.controller.signal);
      if (request.controller.signal.aborted || control.current !== view) return;
      if (feature === 'references' || found.length > 1) {
        setPlaces(found.length ? { title, targets: found, departure } : undefined);
        return;
      }
      if (found[0]) jumpFrom(departure, found[0]);
    } catch (problem) {
      if (!request.controller.signal.aborted) context.notify.error(`获取位置失败\n${errorMessage(problem)}`);
    } finally {
      // A question that failed still leaves the next press of the same jump free to ask again.
      if (pendingJump.current === request) pendingJump.current = undefined;
    }
  };
  const currentRange = () => {
    const view = control.current!;
    const at = (position: number) => {
      const line = view.state.doc.lineAt(position);
      return { line: line.number - 1, character: position - line.from };
    };
    const selection = view.state.selection.main;
    return { start: at(selection.from), end: at(selection.to) };
  };
  const applyAction = async (entry: CodeActionEntry) => {
    if (!options || !services) return;
    try {
      await services.applyCodeAction(options, entry);
    } catch (problem) {
      context.notify.error(`执行代码操作失败\n${errorMessage(problem)}`);
    }
  };
  const openActions = async () => {
    const view = control.current;
    if (!view || !options || !services) return;
    pendingActions.current?.abort();
    const controller = new AbortController();
    pendingActions.current = controller;
    try {
      const found = await services.codeActions(options, currentRange(), controller.signal);
      if (controller.signal.aborted || control.current !== view) return;
      pendingActions.current = undefined;
      if (!services.supports(options, 'codeAction')) return;
      if (!found.length) { context.notify.info('没有可用的代码操作'); return; }
      if (found.length === 1) { await applyAction(found[0]); return; }
      setActions(found);
    } catch (problem) {
      if (!controller.signal.aborted) context.notify.error(`获取代码操作失败\n${errorMessage(problem)}`);
    } finally {
      if (pendingActions.current === controller) pendingActions.current = undefined;
    }
  };
  useEffect(() => {
    const colours = new Compartment();
    opened.takeChanges();
    const view = new EditorView({
      state: EditorState.create({
        doc: opened.buffer.text,
        extensions: [
          colours.of(editorTheme(context.host.config, file.path)),
          ...chrome,
          opened.history,
          modeFor(context, file.path, opened.buffer),
          server.of(link),
          wrapping.of(wrap ? EditorView.lineWrapping : []),
          previewComp.of(previewExtension),
          EditorView.updateListener.of((update) => {
            if (update.selectionSet || update.docChanged) {
              if (update.docChanged || update.startState.selection.main.head !== update.state.selection.main.head) {
                pendingJump.current?.controller.abort();
                pendingJump.current = undefined;
              }
              pendingActions.current?.abort();
              pendingActions.current = undefined;
              Object.assign(shown.current, cursorPosition(update.state));
            }
            for (const tr of update.transactions) if (tr.docChanged && !tr.annotation(bufferUpdate)) opened.edit(tr);
          }),
        ],
      }),
      parent: element.current!,
    });
    control.current = view;
    const scrolled = () => { shown.current.top = view.scrollDOM.scrollTop; };
    view.scrollDOM.addEventListener('scroll', scrolled, { passive: true });
    // Register Vim actions when the view is built so they work on its first keystroke.
    pageKeys.set(view, {
      jump: (act) => void goAt(act, lspPosition(view)),
      codeAction: () => void openActions(),
      write: () => {
        const { buffer } = opened;
        if (buffer.dirty && (buffer.writeFailed || buffer.error)) void buffer.flush();
        else context.notify.info('文件自动写回，无需 :w');
      },
    });
    const offTheme = context.global.subscribe<Theme>('theme', (next) => {
      view.dispatch({ effects: colours.reconfigure(editorTheme(context.host.config, file.path, next)) });
    });
    return () => {
      pendingJump.current?.controller.abort();
      pendingJump.current = undefined;
      pendingActions.current?.abort();
      pendingActions.current = undefined;
      pageKeys.delete(view); offTheme();
      view.scrollDOM.removeEventListener('scroll', scrolled);
      view.destroy();
      control.current = undefined;
    };
  }, [context, file.path, opened]);
  // The keys can reach this view after the file has changed, since the shell hands them to the page as it shows it,
  // and the view then goes with the file: they are handed to the page before it does.
  useLayoutEffect(() => () => {
    if (control.current?.hasFocus) pageOf(element.current)?.focus({ preventScroll: true });
  }, []);

  useLayoutEffect(() => {
    const view = control.current;
    if (!view) return;
    const changes = opened.takeChanges();
    if (changes && !changes.empty) view.dispatch({
      changes,
      annotations: [bufferUpdate.of(true), Transaction.addToHistory.of(false)],
    });
  });
  useEffect(() => {
    const view = control.current;
    if (view && server.get(view.state) !== link) view.dispatch({ effects: server.reconfigure(link) });
  }, [server, link]);
  useEffect(() => {
    const view = control.current;
    if (view && previewComp.get(view.state) !== previewExtension) view.dispatch({ effects: previewComp.reconfigure(previewExtension) });
  }, [previewComp, previewExtension]);
  useEffect(() => {
    const view = control.current;
    if (view && (wrapping.get(view.state) === EditorView.lineWrapping) !== wrap) view.dispatch({ effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrapping, wrap]);
  useEffect(() => {
    const view = control.current;
    if (view) return restorePosition(view, view.scrollDOM, file, 0);
  }, [file]);
  useEffect(() => {
    const host = element.current;
    if (!host) return;
    const openMenu = (event: MouseEvent) => {
      const view = control.current;
      const at = view?.posAtCoords({ x: event.clientX, y: event.clientY }) ?? null;
      // The gutter, the empty space below the text, and the spacing between words are not places to ask about.
      if (!view || !session || at === null || !view.state.sliceDoc(at, at + 1).trim()) return;
      const available = locationActions.filter(action => session.supports(action.feature));
      const codeActions = session.supports('codeAction');
      if (!available.length && !codeActions) return;
      event.preventDefault();
      // Every entry asks the server about the cursor, so it goes where the click landed.
      view.dispatch({ selection: { anchor: at } });
      const position = lspPosition(view);
      const entries: MenuEntry[] = [
        ...available.map(action => ({ id: action.feature, label: action.label, run: () => void goAt(action, position) })),
        ...(codeActions ? [{ id: 'codeAction', label: '代码操作', run: () => void openActions() }] : []),
      ];
      setMenu({ x: event.clientX, y: event.clientY, entries });
    };
    host.addEventListener('contextmenu', openMenu);
    return () => host.removeEventListener('contextmenu', openMenu);
  }, [session]);
  // The search picker and Vim command line keep keyboard focus while typing.
  const focusEditor = () => { if (!peeking && !writing(document.activeElement)) control.current?.focus(); };
  useEffect(() => { focusEditor(); }, [peeking]);
  // A jump within the same file keeps the existing view, so restore focus when the overlay closes.
  const closePanels = () => {
    setMenu(undefined);
    setPlaces(undefined);
    setActions(undefined);
    const cm = control.current && getCM(control.current);
    // A server reply can move focus halfway through a Vim command.
    if (cm?.state.vim?.inputState.keyBuffer.length) Vim.handleKey(cm, '<Esc>', 'user');
    focusEditor();
  };
  // The host focuses the plugin root first when its global shortcut shows this tab.
  useEffect(() => {
    const page = pageOf(element.current);
    if (!page) return;
    page.addEventListener('wangcai:shown', focusEditor);
    return () => page.removeEventListener('wangcai:shown', focusEditor);
  }, [peeking]);
  // Leaving the editor through the host must also leave Vim insert mode.
  useEffect(() => {
    const page = pageOf(element.current);
    if (!page) return;
    const leaveInsert = () => {
      const view = control.current;
      const cm = view && getCM(view);
      // Keep the cursor at its insertion position when returning focus to the host.
      if (cm) Vim.exitInsertMode(cm as CodeMirrorV, true);
    };
    page.addEventListener('focus', leaveInsert);
    return () => page.removeEventListener('focus', leaveInsert);
  }, []);
  // Cap the content width while keeping the scrollbar at the pane edge. The scroller's own scrollbar takes from the
  // pane before the text can, so the page cannot be wider than what it leaves.
  const room = () => {
    const scroller = element.current!.querySelector<HTMLElement>('.cm-scroller');
    const bar = scroller ? scroller.offsetWidth - scroller.clientWidth : 0;
    return Math.max(0, row.current!.clientWidth - divider.current!.offsetWidth - bar);
  };
  const pageWidth = () => parseFloat(row.current!.style.getPropertyValue('--page-width'));
  const paint = (width: number) => {
    const painted = Math.min(room(), Math.max(minPageWidth, Math.round(width)));
    const gutter = element.current!.querySelector('.cm-gutters')?.getBoundingClientRect().width ?? 0;
    row.current!.style.setProperty('--page-width', `${painted}px`);
    row.current!.style.setProperty('--content-width', `${Math.max(0, painted - gutter)}px`);
    divider.current!.setAttribute('aria-valuemin', String(minPageWidth));
    divider.current!.setAttribute('aria-valuemax', String(room()));
    divider.current!.setAttribute('aria-valuenow', String(painted));
  };
  const resize = (width: number) => {
    paint(width);
    localStorage.setItem(widthKey, String(pageWidth() / room()));
  };
  useLayoutEffect(() => {
    if (!preview) {
      row.current!.style.removeProperty('--page-width');
      row.current!.style.removeProperty('--content-width');
      return;
    }
    const paintKept = () => paint(keptShare() * room());
    paintKept();
    const observer = new ResizeObserver(paintKept);
    observer.observe(row.current!);
    // The gutter can mount after this effect. Observe it once it exists.
    const watchGutter = () => {
      const gutter = element.current!.querySelector('.cm-gutters');
      if (gutter) { observer.observe(gutter); mo.disconnect(); }
    };
    const mo = new MutationObserver(watchGutter);
    mo.observe(element.current!, { childList: true, subtree: true });
    watchGutter();
    return () => { mo.disconnect(); observer.disconnect(); };
  }, [preview]);
  return <>
    <div className={`editor-page-row${preview ? ' previewing' : ''}`} ref={row}>
      <div className="editor-code" ref={element} />
      {preview && <div className="editor-divider" ref={divider} role="separator" aria-label="调整渲染宽度" aria-orientation="vertical" tabIndex={0}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          dragged.current = { at: event.clientX, width: pageWidth() };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) resize(dragged.current.width + event.clientX - dragged.current.at);
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
        }}
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
          event.preventDefault();
          resize(pageWidth() + (event.key === 'ArrowRight' ? 20 : -20));
        }} />}
    </div>
    {menu && <Overlay className="code-menu lsp-menu" role="menu" label="语言服务" at={{ left: menu.x, top: menu.y }} onClose={closePanels}>
      {menu.entries.map(entry => <button key={entry.id} role="menuitem"
        onClick={() => {
          closePanels();
          entry.run();
        }}>{entry.label}</button>)}
    </Overlay>}
    {actions && <Overlay className="lsp-places" role="dialog" label="代码操作" onClose={closePanels}>
      {actions.map((entry, index) => <button key={`${entry.title}:${index}`} className="lsp-place" title={entry.kind}
        onClick={() => {
          closePanels();
          void applyAction(entry);
        }}>
        <span className="lsp-place-file">{entry.title}</span>
      </button>)}
    </Overlay>}
    {places && <Overlay className="lsp-places" role="dialog" label={places.title} onClose={closePanels}>
      {places.targets.map((target) => {
        const name = target.path.slice(target.path.lastIndexOf('/') + 1);
        const ambiguous = placePaths.get(name) === '';
        const root = session?.info.root;
        const prefix = root?.endsWith('/') ? root : root && root + '/';
        const path = prefix && target.path.startsWith(prefix) ? target.path.slice(prefix.length) : target.path;
        return <button key={`${target.path}:${target.line}:${target.column}`} className="lsp-place" title={target.path}
          onClick={() => { closePanels(); jumpFrom(places.departure, target); }}>
          <span className={ambiguous ? 'lsp-place-file lsp-place-path' : 'lsp-place-file'}>{ambiguous ? path : name}</span>
          <span className="lsp-place-at">{target.line}:{target.column}</span>
        </button>;
      })}
    </Overlay>}
  </>;
}

function FileView({ context, file, navigate, back, forward, openSearch, peeking, onRead, workspace, workspaceLoading, known }: PageProps & { peeking: boolean; onRead: (key: string) => void; workspace?: FileClick; workspaceLoading: boolean }) {
  const [opened, setOpened] = useState<OpenFile>();
  const buffer = opened?.buffer;
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const language = useSyncExternalStore(subscribeModes, () => languageOf(file.path));
  const markdown = language === 'markdown';
  const [previewEnabled, setPreviewEnabled] = useState(true);
  const [reloadPreview, setReloadPreview] = useState(0);
  const preview = markdown && previewEnabled;
  const [wrap, setWrap] = useState(() => localStorage.getItem(wrapKey) === 'true');
  const toggleWrap = () => {
    const next = !wrap;
    localStorage.setItem(wrapKey, String(next));
    setWrap(next);
  };

  const key = fileKey(file);
  useLayoutEffect(() => {
    const opened = openBuffer(file, redraw);
    setOpened(opened);
    return () => { void opened.close(); };
  }, [key]);
  const readSettled = buffer?.text !== undefined || !!buffer?.error || !!buffer?.forPreview;
  useEffect(() => {
    if (readSettled) onRead(key);
  }, [readSettled, key, onRead]);
  // The editor shows the path and leaves the drawing to the preview, which is asked whenever the file becomes previewable.
  const handed = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!buffer?.forPreview) { handed.current = undefined; return; }
    if (handed.current !== key) {
      handed.current = key;
      void context.window.publish('preview:open', file)
        .catch((error: unknown) => context.notify.error(errorMessage(error)));
    }
  }, [buffer?.forPreview, key]);
  return <section className="editor" aria-label="编辑器">
    <Navigation context={context} file={file} navigate={navigate} back={back} forward={forward} openSearch={openSearch} dirty={buffer?.dirty ?? false} dirtyFailed={buffer?.writeFailed ?? false}
      markdown={markdown} preview={preview} togglePreview={() => setPreviewEnabled(on => !on)} wrap={wrap} toggleWrap={toggleWrap}
      refresh={() => { buffer?.read(); setReloadPreview(value => value + 1); }} lsp={<LspStatus file={file} workspace={workspace} />} known={known} />
    <div className="editor-main">
      {opened && opened.buffer.text !== undefined
        ? <EditorPage context={context} file={file} opened={opened} peeking={peeking} navigate={navigate} preview={preview} wrap={wrap} workspace={workspace} workspaceLoading={workspaceLoading} known={known} language={language} reloadPreview={reloadPreview} />
        : !readSettled && <div className="file-message">正在读取…</div>}
    </div>
  </section>;
}

function EmptyPage({ context, base, navigate, loading, failed, retry, openSearch }: { context: UiContext; base?: FileClick; navigate: (file: FileClick) => void; loading: boolean; failed?: boolean; retry?: () => void; openSearch?: () => void }) {
  return <section className="editor" aria-label="编辑器">
    <header className="editor-header">
      <Address context={context} base={base} navigate={navigate} />
      <div className="editor-tail">
        {failed && retry && <button className="editor-icon" aria-label="刷新" title="重新解析工作区" onClick={retry}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.3 6.7A5.3 5.3 0 1 0 12 12 M13.3 2.7v4h-4" /></svg>
        </button>}
        {!loading && base && openSearch && <button className="editor-icon" aria-label="搜索" title="搜索" onClick={openSearch}><Glass /></button>}
      </div>
    </header>
    <div className="file-message">
      {loading ? '正在读取…' : failed ? '工作区解析失败，点击刷新重试' : base ? '在 files 里点一个文件，或者在这里输入路径' : '请选择一个已连接的终端'}
    </div>
  </section>;
}

// Search can preview a file while the history still points to the visited entry.
function Body({ context, navigate, back, forward, openSearch, workspace, loading, scopeFailed, retryScope, file, comparison, read, onRead, visited, searching, closeSearch, peek, accept, restoreFocus, known }: Omit<PageProps, 'file'> & {
  workspace?: FileClick; loading: boolean; scopeFailed: boolean; retryScope: () => void; file?: HistoryEntry; comparison?: GitUri; read: boolean; onRead: (key: string) => void; visited?: HistoryEntry;
  searching: boolean; closeSearch: () => void; peek: (file: FileClick) => void; accept: (file: FileClick) => void; restoreFocus: () => void;
}) {
  const key = file && fileKey(file);
  const searchBase = workspace ?? visited;
  const searchOpen = searching && !comparison && !!searchBase;
  useLayoutEffect(restoreFocus, [key, searchOpen, restoreFocus]);
  return <div className={searchOpen ? 'editor-body searching' : 'editor-body'}>
    {/* The workspace stays the base while it is read again, so a path being typed is not lost to the read; the search
        still waits for a workspace that is there. */}
    {!file ? <EmptyPage context={context} base={workspace} navigate={navigate} loading={loading} failed={scopeFailed} retry={retryScope} openSearch={openSearch} />
      : comparison
      ? <DiffView key={key} context={context} file={file} uri={comparison} navigate={navigate} back={back} forward={forward} known={known} />
      : <FileView key={key} context={context} file={file} navigate={navigate} back={back} forward={forward} openSearch={openSearch} peeking={searchOpen} onRead={onRead} workspace={workspace} workspaceLoading={loading} known={known} />}
    {searchOpen && <Search context={context} services={services} visited={visited} workspace={searchBase} lspWorkspace={workspace} workspaceLoading={loading}
      visitedReady={!!visited && read && key === fileKey(visited)} peek={peek} navigate={accept} close={closeSearch} />}
  </div>;
}

export function open(context: UiContext, record?: TabRecord) {
  if (!record || record.id === identity.id) openTab(context, record?.workspaceId ?? activeWorkspaceId);
}

function openTab(context: UiContext, workspaceId?: string, file?: FileClick) {
  const key = workspaceId ?? '';
  const history = histories.get(key) ?? { entries: [], index: -1 };
  histories.set(key, history);
  const view: { searching: boolean; preview?: { location: string; entry: HistoryEntry } } = { searching: false };
  const showing = () => view.preview?.entry ?? history.entries[history.index];
  // A path this tab has shown before is not checked again when it is opened once more.
  const known = (file: FileClick) => history.entries.some((entry) => fileKey(entry) === fileKey(file));
  const push = (file: HistoryEntry, commitPreview = false) => {
    const standing = history.entries[history.index];
    const same = standing && fileKey(standing) === fileKey(file) && standing.type === file.type && (standing.side ?? 'b') === (file.side ?? 'b');
    if (same && (file.line === undefined || (file.line === (standing.line ?? 1) && (file.column ?? 1) === (standing.column ?? 1)))) {
      // Reopening a path keeps its view. A named destination still places the cursor in the existing history slot.
      if (file.line === undefined && !commitPreview) return;
      history.entries[history.index] = file;
    } else {
      history.entries = [...history.entries.slice(0, history.index + 1), file];
      history.index++;
      const over = history.entries.length - historyCeiling;
      if (over > 0) { history.entries = history.entries.slice(over); history.index -= over; }
    }
    saveHistory(context);
  };
  if (file) push(file);
  context.host.tabs({ ...identity, workspaceId, onClose() {
    for (const [savedKey, saved] of histories) if (saved === history) histories.delete(savedKey);
    saveHistoryNow(context);
    pages.delete(history);
    void services?.closeUnused();
  }, mount(container: HTMLElement) {
    container.style.fontFamily = context.host.config.font.family;
    const mounted = createRoot(container);
    let workspace: FileClick | undefined;
    let loading = false;
    let scopeFailed = false;
    let scopeRequest = 0;
    let front: WorkspaceActive | null = null;
    // Navigation clears the search preview unless the caller is moving its selection.
    const show = (next: Partial<typeof view> = {}) => {
      Object.assign(view, { searching: false, preview: undefined }, next);
      render();
    };
    const navigate: Navigate = (file, departure) => {
      if (file.type === 'directory') {
        void context.window.publish('onclick', { ...file, type: 'file' })
          .catch((error: unknown) => context.notify.error(errorMessage(error)));
        return;
      }
      if (departure) push(departure);
      push(file);
      show();
    };
    const openSearch = () => { const cur = showing(); if (cur && parseGitUri(cur.path)) return; show({ searching: true }); };
    const closeSearch = () => {
      hadFocus = container.contains(document.activeElement);
      show();
    };
    // The editor updates the preview entry's cursor and scroll while the result still points at its original location.
    const peek = (file: FileClick) => show({ searching: true, preview: { location: searchLocationKey(file), entry: file } });
    const accept = (file: FileClick) => {
      const preview = view.preview;
      const matches = preview !== undefined && preview.location === searchLocationKey(file);
      push(matches ? preview.entry : file, matches);
      show();
    };
    const step = (by: number) => {
      history.index += by;
      saveHistory(context);
      show();
    };
    const canStep = (by: number) => history.entries[history.index + by] !== undefined;
    // The host must receive these shortcuts even when Vim is in insert mode.
    const keys = [
      { keys: '<C-f>', insert: true, run: openSearch },
      { keys: '<C-o>', insert: true, run: () => { if (canStep(-1)) step(-1); } },
      { keys: '<C-i>', insert: true, run: () => { if (canStep(1)) step(1); } },
    ];
    const unbindKeys = bindKeys(container, keys, { ignore: (event) => event.defaultPrevented || writing(event.target) });
    // Only the visible tab can answer the host’s status query.
    const offStatus = context.ui.subscribe<{ nonce: number; workspaceId?: string }>('status-query', ({ nonce, workspaceId }) => {
      if (workspaceId !== undefined && activeWorkspaceId !== workspaceId) return;
      const file = showing();
      const visible = workspaceId === undefined ? container.checkVisibility() : !container.hidden;
      if (!file || file.type !== 'file' || !visible) return;
      void context.ui.request('status-reply', {
        nonce, file: { type: 'file', machine: file.machine, path: file.path, line: file.line ?? 1, column: file.column ?? 1 },
      }).catch((error: unknown) => {
        // The requester has its own timeout; log why this reply did not arrive.
        context.log.warn(`Status reply: ${errorMessage(error)}`);
      });
    });
    let renderedKey: string | undefined;
    let read = false;
    const page: MountedPage = { navigate };
    const onRead = (key: string) => {
      if (key !== renderedKey || read) return;
      read = true;
      if (page.serviceFile) page.serviceFile.reading = false;
      render();
      void services?.closeUnused();
    };
    let hadFocus = false;
    const restoreFocus = () => {
      // Removing a focused editor puts the keyboard on the body while the next file is loading.
      if (hadFocus && document.activeElement === document.body && container.checkVisibility()) container.focus({ preventScroll: true });
      hadFocus = false;
    };
    const render = () => {
      const file = showing();
      const key = file && fileKey(file);
      const comparison = file && parseGitUri(file.path);
      const changed = key !== renderedKey;
      if (changed) {
        hadFocus ||= !view.searching && container.contains(document.activeElement);
        renderedKey = key;
        read = false;
      }
      const options = file?.type === 'file' && !comparison ? serviceFor(file, workspace) : undefined;
      const languageChanged = page.serviceFile?.language !== options?.language;
      page.serviceFile = options ? { ...options, reading: !read } : undefined;
      if (changed || languageChanged) void services?.closeUnused();
      mounted.render(<Body context={context} navigate={navigate}
        back={canStep(-1) ? () => step(-1) : undefined} forward={canStep(1) ? () => step(1) : undefined}
        openSearch={openSearch} workspace={workspace} loading={loading} scopeFailed={scopeFailed} retryScope={() => resolveScope(front)}
        file={file} comparison={comparison} read={read} onRead={onRead} visited={history.entries[history.index]}
        searching={view.searching} closeSearch={closeSearch} peek={peek} accept={accept} restoreFocus={restoreFocus} known={known} />);
    };
    const finishScope = (resolved?: FileClick) => {
      workspace = resolved;
      loading = false;
      if (!workspace && !history.entries[history.index] && view.searching) closeSearch();
      else render();
    };
    const resolveScope = (value: WorkspaceActive | null) => {
      const request = ++scopeRequest;
      scopeFailed = false;
      if (!value) { finishScope(); return; }
      loading = true;
      render();
      void context.ui.request<FileClick>('resolve', value)
        .then(resolved => { if (request === scopeRequest) finishScope(resolved); })
        .catch((problem: unknown) => {
          if (request !== scopeRequest) return;
          // A reannouncement during an outage cannot resolve; the workspace already shown stays where it was.
          if (workspace !== undefined) {
            context.log.warn(`Workspace scope: ${errorMessage(problem)}`);
            loading = false;
            render();
            return;
          }
          scopeFailed = true;
          context.notify.error(errorMessage(problem));
          finishScope(undefined);
        });
    };
    const offWorkspace = context.global.subscribe<WorkspaceActive | null>('workspace:active', value => {
      if (workspaceId !== undefined && value && value.workspaceId !== workspaceId) {
        front = null;
        return;
      }
      front = value;
      resolveScope(value);
    });
    const offCwd = context.global.subscribe<string>('workspace:cwd', id => {
      if (front?.workspaceId === id) resolveScope(front);
    });
    const offModes = subscribeModes(render);
    void context.global.publish('workspace:query', null)
      .catch((error: unknown) => context.notify.error(errorMessage(error)));
    pages.set(history, page);
    return { onSelect: render, dispose: () => { scopeRequest++; offModes(); offCwd(); offWorkspace(); pages.delete(history); mounted.unmount(); unbindKeys(); offStatus(); } };
  } });
}

export async function mount(_container: HTMLElement, context: UiContext) {
  const offTheme = trackTheme(context);
  const offModes = await trackModes(context);
  openBuffer = fileBuffers(context);
  services = new LanguageServices(context, () => [...pages.values()].flatMap(page => page.serviceFile ? [page.serviceFile] : []));
  for (const [key, history] of Object.entries(await context.ui.request<Record<string, History>>('history'))) histories.set(key, history);
  const offActive = context.global.subscribe<WorkspaceActive | null>('workspace:active', (value) => {
    activeWorkspaceId = value?.workspaceId;
    // The shell moves unscoped tabs into the first selected workspace.
    const unassigned = histories.get('');
    if (activeWorkspaceId !== undefined && unassigned) {
      histories.delete('');
      histories.set(activeWorkspaceId, unassigned);
      saveHistory(context);
    }
  });
  void context.global.publish('workspace:query', null)
    .catch((error: unknown) => context.notify.error(errorMessage(error)));
  let disposed = false;
  let clickRequest = 0;
  const showClick = (file: FileClick) => {
    if (disposed) return;
    clickRequest++;
    const history = histories.get(activeWorkspaceId ?? '');
    const page = history && pages.get(history);
    if (page) page.navigate(file);
    else openTab(context, activeWorkspaceId, file);
    void context.window.publish('core:show-view', { plugin: identity.id })
      .catch((error: unknown) => context.notify.error(errorMessage(error)));
  };
  // External file clicks reuse the workspace tab when it is already mounted. A click names a path; the plugin that
  // owns a file handles it, and a directory is the files plugin's.
  const off = context.window.subscribe<FileClick & { uri?: string }>('onclick', (click) => {
    if (click.type !== 'file') return;
    let file: FileClick = click;
    if (typeof click.uri === 'string') {
      const parsed = parseFileUri(click.uri);
      if (!parsed) return;
      file = { ...click, path: parsed.path, line: click.line ?? parsed.line, column: click.column ?? parsed.column };
    } else if (/^[a-z][\w+.-]*:\/\//i.test(file.path)) {
      if (parseGitUri(file.path)) showClick(file);
      return;
    }
    const request = ++clickRequest;
    void context.ui.request<FileClick & { missing?: boolean }>('resolve', { machine: file.machine, path: file.path, base: '/' })
      .then((resolved) => {
        if (disposed || request !== clickRequest) return;
        if (resolved.type === 'file') showClick({ ...file, path: resolved.path });
      })
      .catch((error: unknown) => {
        if (disposed || request !== clickRequest) return;
        context.log.warn(`Open file click: ${errorMessage(error)}`);
        // A failed lookup still names a file the page can report on when it reads it.
        showClick(file);
      });
  });
  return () => {
    disposed = true;
    clickRequest++;
    offActive(); offTheme(); offModes();
    off();
    saveHistoryNow(context);
    histories.clear();
    pages.clear();
    services?.dispose();
    services = undefined;
  };
}
