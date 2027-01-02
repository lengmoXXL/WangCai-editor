import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Compartment, EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { MergeView, getChunks, getOriginalDoc, goToNextChunk, goToPreviousChunk, originalDocChangeEffect, unifiedMergeView } from '@codemirror/merge';
import { Vim, getCM, type CodeMirrorV } from '@replit/codemirror-vim';
import type { FileClick, Theme } from '@lengmoxxl/sdk';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { editorTheme } from './theme';
import { modeFor } from './mode';
import { cursorOffset, cursorPosition, mapVimAction, restorePosition, viewChrome } from './view';
import { boundedCache, watch } from './files';
import { changesBetween } from './merge';
import { errorMessage, fileKey, type Diff, type GitUri, type HistoryEntry } from '../shared';
import { Navigation, Overlay, pageOf, writing, type Navigate } from './chrome';

// Split at the last ~ so a base revision such as HEAD~3 keeps its ancestry.
export function parseGitUri(uri: string): GitUri | undefined {
  const match = /^git:\/\/(.+?)@([^?@]+)~([^?@~]+)(?:\?old=(.+))?$/s.exec(uri);
  if (!match) return undefined;
  const [, path, base, head, oldPath] = match;
  return { path, base, head, oldPath };
}

mapVimAction(']c', 'wangcai-editor-next-change', (view, repeat) => { for (let at = 0; at < repeat; at += 1) goToNextChunk(view); });
mapVimAction('[c', 'wangcai-editor-previous-change', (view, repeat) => { for (let at = 0; at < repeat; at += 1) goToPreviousChunk(view); });
const diffOpen = new Map<EditorView, () => void>();
mapVimAction('gf', 'wangcai-editor-open-file', (view) => diffOpen.get(view)?.());

// On a history jump the cached diff is visible while its sides reload.
const diffCache = boundedCache<Diff>(50);

// The default scan budget marks unchanged lines in large diffs. Keep a time limit on the more precise scan.
const diffConfig = { scanLimit: 1e9, timeout: 1000 };

const readingOrder = ['auto', 'split', 'inline'] as const;
type Reading = typeof readingOrder[number];
const readings: Record<Reading, string> = { auto: '自动', split: '双栏', inline: '单栏' };

type DiffLayout = { reading: Reading; wrap: boolean };
const layoutKey = 'editor-diff-layout';
const layoutDefaults: DiffLayout = { reading: 'auto', wrap: true };
const readLayout = (): DiffLayout => {
  // Malformed or unavailable stored layout falls back to the defaults instead of preventing the comparison.
  try { return { ...layoutDefaults, ...JSON.parse(localStorage.getItem(layoutKey) ?? '{}') }; } catch { return layoutDefaults; }
};
const splitKey = 'editor-diff-split';
const splitMin = 0.15, splitMax = 0.85;
const readSplit = () => {
  const kept = Number(localStorage.getItem(splitKey));
  return kept >= splitMin && kept <= splitMax ? kept : 0.5;
};

type Jump = { next: () => void; previous: () => void; focus: () => void };
type Held = {
  view: () => EditorView; write: (oldText: string, newText: string) => void; count: () => number;
  rewrap: (on: boolean) => void;
  place: (entry: HistoryEntry) => void;
  fit: () => void;
};

function DiffSurface({ context, diff, uri, reading, wrap, jumps, blocks, openFile, entry, navigate }: {
  context: UiContext; diff: Diff; uri: GitUri; reading: Reading; wrap: boolean;
  jumps: RefObject<Jump | undefined>; blocks: (count: number) => void; openFile?: (cursor: Pick<FileClick, 'line' | 'column'>) => void; entry: HistoryEntry; navigate: Navigate;
}) {
  const element = useRef<HTMLDivElement>(null);
  const held = useRef<Held>(undefined);
  const entryRef = useRef(entry);
  useEffect(() => { entryRef.current = entry; });
  const keptScroll = useRef(0);
  const [narrow, setNarrow] = useState(false);
  const unified = reading === 'inline' || (reading === 'auto' && narrow);

  useEffect(() => {
    const host = element.current!;
    const sized = new ResizeObserver(() => setNarrow(host.clientWidth < 900));
    sized.observe(host);
    return () => sized.disconnect();
  }, []);

  useEffect(() => {
    const host = element.current!;
    const colours = new Compartment();
    const wrapping = new Compartment();
    let active: EditorView;
    let windowPending = false;
    let windowTimer: ReturnType<typeof setTimeout> | undefined;
    const paths = unified ? [uri.path] : [uri.oldPath ?? uri.path, uri.path];
    const extensions = (path: string) => [
      colours.of(editorTheme(context.host.config, path)),
      wrapping.of(wrap ? EditorView.lineWrapping : []),
      ...viewChrome, EditorState.readOnly.of(true), modeFor(context, path),
      EditorView.updateListener.of((update) => { if (update.selectionSet) rememberHere(update.view); }),
      EditorView.domEventHandlers({ focus: (_event, view) => {
        if (active && active !== view && !unified) {
          const { machine, path } = entryRef.current;
          const visit: HistoryEntry = { type: 'file', machine, path, side: view === views[0] ? 'a' : 'b', top: scroller.scrollTop, ...cursorPosition(view.state) };
          entryRef.current = visit;
          navigate(visit);
        }
        active = view;
      } }),
    ];
    let scroller: HTMLElement, views: EditorView[], count: () => number,
      write: (oldText: string, newText: string) => void, destroy: () => void;
    let fit = () => {};
    let release = () => {};
    if (unified) {
      const view = new EditorView({
        state: EditorState.create({ doc: diff.newText, extensions: [...extensions(paths[0]), unifiedMergeView({ original: diff.oldText, mergeControls: false, gutter: false, diffConfig })] }),
        parent: host,
      });
      scroller = view.scrollDOM; views = [view];
      count = () => getChunks(view.state)?.chunks.length ?? 0;
      write = (oldText, newText) => {
        const current = view.state.doc.toString();
        const original = getOriginalDoc(view.state).toString();
        if (current === newText && original === oldText) return;
        view.dispatch({ changes: changesBetween(current, newText), effects: originalDocChangeEffect(view.state, changesBetween(original, oldText)) });
      };
      destroy = () => view.destroy();
    } else {
      host.classList.add('split');
      const splitArea = document.createElement('div');
      splitArea.className = 'diff-split-area';
      host.appendChild(splitArea);
      const view = new MergeView({
        a: { doc: diff.oldText, extensions: extensions(paths[0]) },
        b: { doc: diff.newText, extensions: extensions(paths[1]) },
        parent: splitArea, gutter: false, diffConfig,
      });
      const divider = document.createElement('div');
      divider.className = 'diff-split-divider';
      divider.setAttribute('role', 'separator');
      divider.setAttribute('aria-label', '调整差异左右栏宽度');
      divider.setAttribute('aria-orientation', 'vertical');
      divider.setAttribute('aria-valuemin', String(Math.round(splitMin * 100)));
      divider.setAttribute('aria-valuemax', String(Math.round(splitMax * 100)));
      divider.tabIndex = 0;
      splitArea.appendChild(divider);
      const bar = document.createElement('div');
      bar.className = 'diff-scrollbar';
      bar.setAttribute('role', 'scrollbar');
      bar.setAttribute('aria-label', '差异横向滚动');
      bar.setAttribute('aria-orientation', 'horizontal');
      bar.setAttribute('aria-valuemin', '0');
      bar.tabIndex = 0;
      const spacer = document.createElement('div');
      spacer.className = 'diff-scrollbar-spacer';
      bar.appendChild(spacer);
      host.appendChild(bar);
      scroller = view.dom; views = [view.a, view.b];
      count = () => view.chunks.length;
      write = (oldText, newText) => {
        const before = view.a.state.doc.toString();
        const after = view.b.state.doc.toString();
        if (before !== oldText) view.a.dispatch({ changes: changesBetween(before, oldText) });
        if (after !== newText) view.b.dispatch({ changes: changesBetween(after, newText) });
      };
      destroy = () => view.destroy();

      const editors = view.dom.querySelector<HTMLElement>('.cm-mergeViewEditors')!;
      const panes = views.map(item => item.scrollDOM);
      let ratio = readSplit();
      let frame = 0;
      let dragging = false;
      let pointer: number | undefined;
      const applyRatio = () => {
        host.style.setProperty('--diff-split', `${ratio * 100}%`);
        divider.style.left = `${view.dom.clientWidth * ratio}px`;
        divider.setAttribute('aria-valuenow', String(Math.round(ratio * 100)));
      };
      // Remembers a programmatic scroll target so its own echo event does not bounce back; a target that cannot
      // move (clamped or hidden) never echoes, so measure clears those entries too.
      const expected = new WeakMap<HTMLElement, number>();
      const scrollTo = (target: HTMLElement, left: number) => {
        const max = Math.max(0, target.scrollWidth - target.clientWidth);
        const next = Math.min(Math.max(0, left), max);
        if (Math.abs(target.scrollLeft - next) < 0.5) return;
        expected.set(target, next);
        target.scrollLeft = next;
      };
      const follow = (source: HTMLElement) => {
        const pending = expected.get(source);
        if (pending !== undefined) {
          expected.delete(source);
          if (Math.abs(source.scrollLeft - pending) < 1) return;
        }
        const left = source.scrollLeft;
        if (source !== bar) scrollTo(bar, left);
        for (const pane of panes) if (pane !== source) scrollTo(pane, left);
        bar.setAttribute('aria-valuenow', String(Math.round(bar.scrollLeft)));
      };
      const measure = () => {
        frame = 0;
        applyRatio();
        const overflow = Math.max(0, ...panes.map(pane => pane.scrollWidth - pane.clientWidth));
        bar.setAttribute('aria-valuemax', String(Math.ceil(overflow)));
        bar.classList.toggle('visible', overflow > 1);
        if (overflow <= 1) {
          // Without horizontal overflow both panes and the bar sit at the start.
          spacer.style.width = '0px';
          for (const target of [bar, ...panes]) scrollTo(target, 0);
          for (const target of [bar, ...panes]) expected.delete(target);
          bar.setAttribute('aria-valuenow', '0');
          return;
        }
        const kept = Math.min(bar.scrollLeft, overflow);
        // The bar scrolls over its own viewport plus the overflow, matching the widest pane's range.
        spacer.style.width = `${splitArea.clientWidth + overflow}px`;
        scrollTo(bar, kept);
        for (const pane of panes) scrollTo(pane, kept);
        bar.setAttribute('aria-valuenow', String(Math.round(bar.scrollLeft)));
      };
      const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
      fit = schedule;

      const move = (event: PointerEvent) => {
        if (!dragging || event.pointerId !== pointer) return;
        const rect = editors.getBoundingClientRect();
        if (!rect.width) return;
        ratio = Math.min(splitMax, Math.max(splitMin, (event.clientX - rect.left) / rect.width));
        applyRatio();
        schedule();
      };
      const endDrag = (event: PointerEvent) => {
        if (!dragging || event.pointerId !== pointer) return;
        dragging = false;
        pointer = undefined;
        host.classList.remove('dragging');
        if (divider.hasPointerCapture(event.pointerId)) divider.releasePointerCapture(event.pointerId);
        localStorage.setItem(splitKey, String(ratio));
        schedule();
      };
      const onPointerDown = (event: PointerEvent) => {
        if (event.button !== 0) return;
        event.preventDefault();
        dragging = true;
        pointer = event.pointerId;
        host.classList.add('dragging');
        divider.setPointerCapture(event.pointerId);
        move(event);
      };
      const onKeyDown = (event: KeyboardEvent) => {
        const step = event.shiftKey ? 0.1 : 0.02;
        let next = ratio;
        if (event.key === 'ArrowLeft') next -= step;
        else if (event.key === 'ArrowRight') next += step;
        else if (event.key === 'Home') next = splitMin;
        else if (event.key === 'End') next = splitMax;
        else return;
        event.preventDefault();
        ratio = Math.min(splitMax, Math.max(splitMin, next));
        applyRatio();
        schedule();
        localStorage.setItem(splitKey, String(ratio));
      };
      const onBarKey = (event: KeyboardEvent) => {
        const page = bar.clientWidth;
        const step = event.shiftKey ? 200 : 40;
        let left = bar.scrollLeft;
        if (event.key === 'ArrowLeft') left -= step;
        else if (event.key === 'ArrowRight') left += step;
        else if (event.key === 'PageUp') left -= page;
        else if (event.key === 'PageDown') left += page;
        else if (event.key === 'Home') left = 0;
        else if (event.key === 'End') left = Math.max(0, bar.scrollWidth - bar.clientWidth);
        else return;
        event.preventDefault();
        scrollTo(bar, left);
        const next = bar.scrollLeft;
        for (const pane of panes) scrollTo(pane, next);
        bar.setAttribute('aria-valuenow', String(Math.round(next)));
      };
      const onPaneScroll = (event: Event) => follow(event.currentTarget as HTMLElement);
      const onBarScroll = () => follow(bar);
      divider.addEventListener('pointerdown', onPointerDown);
      divider.addEventListener('pointermove', move);
      divider.addEventListener('pointerup', endDrag);
      divider.addEventListener('pointercancel', endDrag);
      divider.addEventListener('lostpointercapture', endDrag);
      divider.addEventListener('keydown', onKeyDown);
      for (const pane of panes) pane.addEventListener('scroll', onPaneScroll, { passive: true });
      bar.addEventListener('scroll', onBarScroll, { passive: true });
      bar.addEventListener('keydown', onBarKey);
      const observer = new ResizeObserver(schedule);
      observer.observe(splitArea); observer.observe(editors); observer.observe(view.dom);
      for (const item of views) { observer.observe(item.scrollDOM); observer.observe(item.contentDOM); }
      applyRatio();
      schedule();
      release = () => {
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        observer.disconnect();
        divider.removeEventListener('pointerdown', onPointerDown);
        divider.removeEventListener('pointermove', move);
        divider.removeEventListener('pointerup', endDrag);
        divider.removeEventListener('pointercancel', endDrag);
        divider.removeEventListener('lostpointercapture', endDrag);
        divider.removeEventListener('keydown', onKeyDown);
        for (const pane of panes) pane.removeEventListener('scroll', onPaneScroll);
        bar.removeEventListener('scroll', onBarScroll);
        bar.removeEventListener('keydown', onBarKey);
        host.classList.remove('dragging');
        host.style.removeProperty('--diff-split');
        splitArea.remove();
        bar.remove();
        host.classList.remove('split');
      };
    }
    active = views[views.length - 1];
    for (const view of views) {
      const cm = getCM(view);
      if (!cm) continue;
      // Vim uses the editor's own scroller by default, but split panes scroll together in the merge container.
      if (!unified) {
        const getScrollInfo = cm.getScrollInfo.bind(cm);
        cm.getScrollInfo = () => ({
          ...getScrollInfo(),
          top: scroller.scrollTop,
          height: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
        });
        const scrollTo = cm.scrollTo.bind(cm);
        cm.scrollTo = (x, y) => {
          scrollTo(x, null);
          if (y != null) scroller.scrollTop = y;
        };
      }
      const findPosV = cm.findPosV.bind(cm);
      cm.findPosV = (start, amount, unit, goalColumn) => {
        if (unit === 'page' && !unified) {
          // Each split editor is as tall as its document. Measure a page against the shared viewport.
          let range = EditorSelection.cursor(cm.indexFromPos(start), 1, undefined, goalColumn);
          for (let pages = Math.round(Math.abs(amount)); pages > 0; pages -= 1) {
            range = view.moveVertically(range, amount > 0, scroller.clientHeight);
          }
          return cm.posFromIndex(range.head);
        }
        const pos = findPosV(start, amount, unit, goalColumn);
        if (unit !== 'line') return pos;
        const line = Math.max(0, Math.min(view.state.doc.lines - 1, start.line + amount));
        if (pos.line === line) return pos;
        const head = cm.indexFromPos(start);
        const { from, to } = view.viewport;
        // Merge spacers can send an offscreen caret straight into the rendered viewport during a line motion.
        if (head >= from && head <= to) return pos;
        return Object.assign(pos, cm.clipPos({ line, ch: start.ch }));
      };
    }
    const rewrap = (on: boolean) => {
      const wrapped = wrapping.get(views[0].state) === EditorView.lineWrapping;
      if (on === wrapped) return;
      for (const view of views) view.dispatch({ effects: wrapping.reconfigure(on ? EditorView.lineWrapping : []) });
      fit();
    };
    const offTheme = context.global.subscribe<Theme>('theme', (next) => {
      views.forEach((view, i) => view.dispatch({ effects: colours.reconfigure(editorTheme(context.host.config, paths[i], next)) }));
      fit();
    });
    scroller.scrollTop = keptScroll.current;
    const page = pageOf(host);
    const focus = () => { if (!page?.querySelector('.editor-backdrop') && !writing(document.activeElement)) active.focus(); };
    let cancelPlacement: (() => void) | undefined;
    const place = (entry: HistoryEntry) => {
      active = entry.side === 'a' ? views[0] : views[views.length - 1];
      cancelPlacement?.();
      cancelPlacement = restorePosition(active, scroller, entry);
      focus();
    };
    const rememberHere = (view: EditorView) => {
      if (view !== active) return;
      Object.assign(entryRef.current, cursorPosition(view.state));
    };
    const onScroll = () => { entryRef.current.top = scroller.scrollTop; };
    jumps.current = { next: () => goToNextChunk(active), previous: () => goToPreviousChunk(active), focus: () => active.focus() };
    blocks(count());
    // C-w h/l visit the other buffer as its own history entry, so C-o/C-i (the tab history) walk back between them.
    const switchSide = (side: 'a' | 'b') => {
      const target = side === 'a' ? views[0] : views[views.length - 1];
      if (active === target) return;
      // Keep the departing pane's caret on its own history entry; the new entry records the target pane's place.
      rememberHere(active);
      navigate({
        type: 'file', machine: entryRef.current.machine, path: entryRef.current.path, side,
        ...cursorPosition(target.state), top: scroller.scrollTop,
      });
    };
    // A press that leaves the diff ends an insert mode still open, as the editor ends one on the way out.
    const leaveInsert = (event: FocusEvent) => {
      if (event.relatedTarget instanceof Node && host.contains(event.relatedTarget)) return;
      windowPending = false;
      clearTimeout(windowTimer);
      const cm = getCM(active);
      if (cm) Vim.exitInsertMode(cm as CodeMirrorV, true);
    };
    const blurWindow = () => {
      windowPending = false;
      clearTimeout(windowTimer);
    };
    host.addEventListener('focusout', leaveInsert);
    window.addEventListener('blur', blurWindow);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    page?.addEventListener('wangcai:shown', focus);
    // C-w h/l is answered ahead of the vim layer: a window capture listener scoped to this host sees the press first and
    // takes only that combination — C-o/C-i and every other key fall through, the jumps to the tab history.
    const onKey = (event: KeyboardEvent) => {
      if (!(event.target instanceof Node) || !host.contains(event.target)) return;
      if (windowPending) {
        if (!event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && (event.key === 'h' || event.key === 'l')) {
          windowPending = false;
          clearTimeout(windowTimer);
          switchSide(event.key === 'h' ? 'a' : 'b');
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        windowPending = false;
        clearTimeout(windowTimer);
      }
      if (event.altKey || event.metaKey) return;
      const key = event.key.toLowerCase();
      if (event.ctrlKey && !event.shiftKey && key === 'w') {
        windowPending = true;
        clearTimeout(windowTimer);
        windowTimer = setTimeout(() => { windowPending = false; }, 1000);
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener('keydown', onKey, true);
    held.current = { view: () => active, write, count, rewrap, place, fit };
    if (openFile) for (const view of views) diffOpen.set(view, () => openFile(cursorPosition(view.state)));
    return () => {
      cancelPlacement?.();
      keptScroll.current = scroller.scrollTop;
      jumps.current = undefined;
      release();
      for (const view of views) diffOpen.delete(view);
      host.removeEventListener('focusout', leaveInsert); scroller.removeEventListener('scroll', onScroll);
      window.removeEventListener('blur', blurWindow);
      window.removeEventListener('keydown', onKey, true); clearTimeout(windowTimer);
      page?.removeEventListener('wangcai:shown', focus); offTheme();
      destroy(); held.current = undefined;
    };
  }, [uri.path, uri.oldPath, unified]);

  useEffect(() => {
    const pane = held.current;
    if (!pane) return;
    const view = pane.view();
    const at = cursorPosition(view.state);
    pane.write(diff.oldText, diff.newText);
    const pos = cursorOffset(view.state.doc, at.line, at.column);
    if (view.state.selection.main.head !== pos) view.dispatch({ selection: { anchor: pos } });
    blocks(pane.count());
    pane.fit();
  }, [diff]);

  useEffect(() => { held.current?.rewrap(wrap); }, [wrap]);

  useEffect(() => { held.current?.place(entry); }, [entry, uri.path, uri.oldPath, unified]);

  return <div className="git-editor" ref={element} />;
}

export function DiffView({ context, file, uri, navigate, back, forward, known }: { context: UiContext; file: HistoryEntry; uri: GitUri; navigate: Navigate; back?: () => void; forward?: () => void; known?: (file: FileClick) => boolean }) {
  const jumps = useRef<Jump>(undefined);
  const [layout, setLayout] = useState(readLayout);
  const key = fileKey(file);
  const [diff, setDiff] = useState<Diff | undefined>(() => diffCache.get(key));
  const [blocks, setBlocks] = useState(0);
  const [force, setForce] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [failed, setFailed] = useState(false);
  const subscription = useRef<ReturnType<typeof watch>>(undefined);
  const [menu, setMenu] = useState(false);
  const patch = (change: Partial<DiffLayout>) => {
    const next = { ...readLayout(), ...change };
    localStorage.setItem(layoutKey, JSON.stringify(next));
    setLayout(next);
  };

  useEffect(() => {
    let alive = true;
    setFailed(false);
    void context.ui.request<Diff>('diff', { machine: file.machine, ...uri, force })
      .then(({ oldText, newText, ...status }) => {
        if (!alive) return;
        const next = { ...status, oldText: oldText.replace(/\r\n?/g, '\n'), newText: newText.replace(/\r\n?/g, '\n') };
        diffCache.set(key, next);
        setDiff(next);
        subscription.current?.retry();
      })
      .catch((problem: unknown) => { if (alive) { setFailed(true); context.notify.error(errorMessage(problem)); } });
    return () => { alive = false; };
  }, [context, key, force, refresh]);

  const basePath = uri.base === ':worktree' ? uri.oldPath ?? uri.path : undefined;
  const headPath = uri.head === ':worktree' ? uri.path : undefined;
  useEffect(() => {
    const paths: string[] = [];
    if (basePath) paths.push(basePath);
    if (headPath && headPath !== basePath) paths.push(headPath);
    if (!paths.length) return;
    const watched = watch(context, file.machine, paths, () => setRefresh(value => value + 1));
    subscription.current = watched;
    return () => { subscription.current = undefined; watched.close(); };
  }, [context, key]);

  const worktreePath = headPath ?? basePath ?? uri.path;
  const openFile = uri.head === ':empty' && !basePath ? undefined : ({ line, column }: Pick<FileClick, 'line' | 'column'>) => {
    void context.window.publish('onclick', { type: 'file', machine: file.machine, path: worktreePath, line, column } satisfies FileClick)
      .catch((error: unknown) => context.notify.error(errorMessage(error)));
  };

  return <section className="editor editor-diff" aria-label="Git 差异">
    <Navigation context={context} file={{ ...file, path: worktreePath }} address={file.path} navigate={navigate} back={back} forward={forward} known={known}
      dirty={false} refresh={() => setRefresh(value => value + 1)} refreshTitle="重读差异"
      menu={<>
        <button className="editor-icon" aria-label="差异设置" title={`差异设置${blocks ? `（${blocks} 处改动）` : ''}`} onClick={() => setMenu(true)}>
          <svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2"/><path d="M8 1.5v2M8 12.5v2M1.5 8h2M12.5 8h2M3.4 3.4l1.4 1.4M11.2 11.2l1.4 1.4M12.6 3.4l-1.4 1.4M4.8 11.2l-1.4 1.4"/></svg>
        </button>
        {menu && <Overlay className="code-menu" role="menu" label="差异设置" at={{ right: 8, top: 36 }} onClose={() => { setMenu(false); jumps.current?.focus(); }}>
          <button onClick={() => patch({ reading: readingOrder[(readingOrder.indexOf(layout.reading) + 1) % readingOrder.length] })}>{`阅读方式：${readings[layout.reading]}`}</button>
          <button aria-pressed={layout.wrap} onClick={() => patch({ wrap: !layout.wrap })}>长行折行</button>
          <button disabled={!blocks} onClick={() => jumps.current?.previous()}>上一处改动（[c）</button>
          <button disabled={!blocks} onClick={() => jumps.current?.next()}>下一处改动（]c）</button>
          <button disabled={!openFile} onClick={() => openFile?.(file)}>打开文件（gf）</button>
        </Overlay>}
      </>} />
    <div className="editor-main">
      {failed && diff && <div className="file-message" role="status">差异读取失败，点击刷新重试</div>}
      {diff?.notice ? <div className="file-message">{diff.notice}</div>
        : diff?.tooLarge ? <div className="file-message">文件过大（{Math.ceil(diff.tooLarge / 1024 / 1024)} MB）<button onClick={() => setForce(true)}>仍然加载</button></div>
        : !diff ? <div className="file-message">{failed ? '差异读取失败，点击刷新重试' : '正在读取…'}</div>
        : <DiffSurface context={context} diff={diff} uri={uri} reading={layout.reading} wrap={layout.wrap} jumps={jumps} blocks={setBlocks} openFile={openFile} entry={file} navigate={navigate} />}
    </div>
  </section>;
}

