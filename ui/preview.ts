import { highlightingFor, syntaxTree } from '@codemirror/language';
import { Compartment, EditorSelection, Facet, RangeSet, StateEffect, StateField, type EditorState, type Extension, type Range, type Text } from '@codemirror/state';
import type { SyntaxNode, Tree } from '@lezer/common';
import { highlightTree } from '@lezer/highlight';
import { Decoration, EditorView, GutterMarker, ViewPlugin, WidgetType, gutterLineClass, keymap, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { cursorLineDown, cursorLineUp, selectLineDown, selectLineUp } from '@codemirror/commands';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { columnAt, startsProperties, tabWidth } from '../markdown-list';
import { directoryOf, errorMessage, machineKey, wikiSpans, type FileClick, type ImageBytes } from '../shared';
import { watch } from './files';

// Markdown image paths refer to the machine hosting the file.
type PreviewImageSource = (url: string) => Promise<string>;
const previewImageSource = Facet.define<PreviewImageSource>();
// A reload gives every picture a new revision, so the decorations replace it and its source is read again.
const reloadImages = StateEffect.define<null>();
const imageRevision = StateField.define<number>({
  create: () => 0,
  update: (value, tr) => tr.effects.some(effect => effect.is(reloadImages)) ? value + 1 : value,
});
// A wiki embed's picture, resolved against the workspace by the main process and read as a data URL.
type WikiSource = (target: string) => Promise<string>;
const previewWikiSource = Facet.define<WikiSource>();
// What the parser does not know: Obsidian's wiki links and embeds, read off the text outside code and links.
const wikiPicture = /\.(png|jpe?g|gif|svg|webp|bmp|avif|ico)$/i;
const wikiOpaque = new Set(['FencedCode', 'CodeBlock', 'InlineCode', 'html_block']);
// The inside of a wiki link: the alias after the first pipe, the heading chain after the first hash.
const wikiParts = (inner: string) => {
  const pipe = inner.indexOf('|');
  const alias = pipe < 0 ? undefined : inner.slice(pipe + 1).trim();
  const head = (pipe < 0 ? inner : inner.slice(0, pipe)).trim();
  const hash = head.indexOf('#');
  return { alias, head, target: (hash < 0 ? head : head.slice(0, hash)).trim(), subpath: hash < 0 ? undefined : head.slice(hash + 1) };
};
// Short documents fill the pane even when an image grows. A theme change forces CodeMirror to measure individual lines.
const imageLayout = new Compartment();
const imageTheme = EditorView.theme({});
const calloutAliases: Record<string, string> = {
  note: 'note', abstract: 'abstract', summary: 'abstract', tldr: 'abstract', info: 'info', todo: 'todo',
  tip: 'tip', hint: 'tip', important: 'tip', success: 'success', check: 'success', done: 'success',
  question: 'question', help: 'question', faq: 'question', warning: 'warning', caution: 'warning',
  attention: 'warning', failure: 'failure', fail: 'failure', missing: 'failure', danger: 'danger',
  error: 'danger', bug: 'bug', example: 'example', quote: 'quote', cite: 'quote',
};
const calloutIcons: Record<string, string> = {
  note: '<circle cx="12" cy="12" r="9"/><path d="M12 10v6"/><path d="M12 7h.01"/>',
  abstract: '<rect x="5" y="4" width="14" height="16" rx="2"/><path d="M8 9h8M8 13h6M8 17h4"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 10v6"/><path d="M12 7h.01"/>',
  todo: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 12h8"/>',
  tip: '<path d="M9 18h6"/><path d="M10 21h4"/><path d="M8.5 14a6 6 0 1 1 7 0c-.7.6-1.5 1.4-1.5 2h-4c0-.6-.8-1.4-1.5-2Z"/>',
  success: '<circle cx="12" cy="12" r="9"/><path d="m8 12 2.5 2.5L16 9"/>',
  question: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4.2 1.8c-.9.8-1.7 1.3-1.7 2.7"/><path d="M12 17h.01"/>',
  warning: '<path d="M12 3 2.5 20h19L12 3Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  failure: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>',
  danger: '<path d="M8 3h8l5 5v8l-5 5H8l-5-5V8Z"/><path d="M12 8v5"/><path d="M12 17h.01"/>',
  bug: '<rect x="8" y="7" width="8" height="12" rx="4"/><path d="M9 11H4m11 0h5M9 16H5m10 0h4M10 7 8 4m6 3 2-3"/>',
  example: '<path d="m8 8-4 4 4 4"/><path d="m16 8 4 4-4 4"/><path d="m13 5-2 14"/>',
  quote: '<path d="M9 7H5v5h4v-2c0 2-1.5 3.2-3 4"/><path d="M19 7h-4v5h4v-2c0 2-1.5 3.2-3 4"/>',
};

class CalloutHeadingWidget extends WidgetType {
  constructor(readonly canonical: string, readonly label?: string) { super(); }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-md-callout-heading';
    const icon = document.createElement('span');
    icon.className = 'cm-md-callout-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = `<svg viewBox="0 0 24 24">${calloutIcons[this.canonical]}</svg>`;
    el.append(icon);
    if (this.label) {
      const label = document.createElement('span');
      label.className = 'cm-md-callout-label';
      label.textContent = this.label;
      el.append(label);
    }
    return el;
  }
  eq(other: CalloutHeadingWidget) { return other.canonical === this.canonical && other.label === this.label; }
}

class RuleWidget extends WidgetType {
  toDOM() {
    const el = document.createElement('div');
    el.className = 'cm-md-rule';
    return el;
  }
  eq() { return true; }
}

class ImageWidget extends WidgetType {
  constructor(readonly alt: string, readonly url: string, readonly source: PreviewImageSource, readonly size?: { width?: number; height?: number }, readonly revision = 0) { super(); }
  toDOM(view: EditorView) {
    const wrap = document.createElement('span');
    wrap.className = 'cm-md-image';
    const picture = (src: string) => {
      const img = document.createElement('img');
      img.alt = this.alt;
      img.loading = 'lazy';
      if (this.size?.width) img.style.width = `${this.size.width}px`;
      if (this.size?.height) img.style.height = `${this.size.height}px`;
      img.addEventListener('load', () => {
        if (img.isConnected) view.dispatch({ effects: imageLayout.reconfigure(imageLayout.get(view.state) === imageTheme ? [] : imageTheme) });
      });
      img.src = src;
      return img;
    };
    if (/^https?:\/\//i.test(this.url)) {
      wrap.appendChild(picture(this.url));
      return wrap;
    }
    wrap.classList.add('cm-md-image-local');
    const label = document.createElement('span');
    label.className = 'cm-md-image-label';
    label.textContent = '图片';
    const name = document.createElement('span');
    name.className = 'cm-md-image-name';
    name.textContent = this.alt || this.url;
    wrap.append(label, name);
    this.source(this.url)
      .then((src) => {
        if (!wrap.isConnected) return;
        wrap.replaceChildren(picture(src));
        wrap.classList.remove('cm-md-image-local');
      })
      .catch(() => {
        if (!wrap.isConnected) return;
        wrap.classList.add('cm-md-image-missing');
        wrap.title = '无法加载图片';
      });
    return wrap;
  }
  eq(other: ImageWidget) { return other.alt === this.alt && other.url === this.url && other.size?.width === this.size?.width && other.size?.height === this.size?.height && other.revision === this.revision; }
  ignoreEvent() { return false; }
}

// A wiki link reads as the text Obsidian shows for it: the alias, or the target with its heading chain joined by " > ".
class WikiLinkWidget extends WidgetType {
  constructor(readonly target: string, readonly subpath: string | undefined, readonly title: string) { super(); }
  toDOM() {
    const el = document.createElement('a');
    el.className = 'cm-md-link cm-md-wiki';
    el.draggable = false;
    el.dataset.wikiTarget = this.target;
    if (this.subpath) el.dataset.wikiSubpath = this.subpath;
    el.textContent = this.title;
    return el;
  }
  eq(other: WikiLinkWidget) { return other.target === this.target && other.subpath === this.subpath && other.title === this.title; }
  ignoreEvent() { return false; }
}

// A dot or a checkbox is drawn in a column of its own, so it gets a shape to sit in; a number is drawn over the width
// the slot keeps for it.
function listMarkerDOM(prefix: string, marker: HTMLElement, numbered = false) {
  const slot = document.createElement('span');
  slot.className = 'cm-md-list-slot';
  slot.dataset.prefix = prefix;
  if (numbered) {
    slot.classList.add('cm-md-list-number-slot');
    slot.append(marker);
  } else {
    const shape = document.createElement('span');
    shape.className = 'cm-md-list-shape';
    shape.append(marker);
    slot.append(shape);
  }
  return slot;
}

class TaskWidget extends WidgetType {
  constructor(readonly status: string, readonly prefix: string) { super(); }
  toDOM(view: EditorView) {
    // Obsidian counts every character but a space as complete, and a theme draws each status its own way: [ ] and [x]
    // stay a checkbox, the rest become a box the stylesheet paints.
    const box = this.status === ' ' || /^[xX]$/.test(this.status) ? document.createElement('input') : document.createElement('span');
    box.className = 'cm-md-task';
    if (box instanceof HTMLInputElement) {
      box.type = 'checkbox';
      box.checked = this.status !== ' ';
    } else {
      box.dataset.task = this.status;
      box.setAttribute('role', 'checkbox');
      box.setAttribute('aria-checked', 'true');
      box.tabIndex = 0;
      box.textContent = this.status;
    }
    // The press must not take the caret.
    box.addEventListener('mousedown', (event) => event.preventDefault());
    const tick = () => {
      const at = view.posAtDOM(box);
      view.dispatch({ changes: { from: at, to: at + 3, insert: this.status === ' ' ? '[x]' : '[ ]' } });
    };
    box.addEventListener('click', tick);
    // The editor's own keys would eat Space before the box sees it, so the box answers Space itself.
    box.addEventListener('keydown', (event) => {
      if (event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      tick();
    });
    return listMarkerDOM(this.prefix, box);
  }
  eq(other: TaskWidget) { return other.status === this.status && other.prefix === this.prefix; }
  ignoreEvent() { return false; }
}

class ListMarkerWidget extends WidgetType {
  constructor(readonly prefix: string, readonly numbered: boolean) { super(); }
  toDOM() {
    const marker = document.createElement('span');
    marker.className = this.numbered ? 'cm-md-list-number' : 'cm-md-bullet';
    marker.textContent = this.numbered ? this.prefix : '•';
    return listMarkerDOM(this.prefix, marker, this.numbered);
  }
  eq(other: ListMarkerWidget) { return other.prefix === this.prefix && other.numbered === this.numbered; }
  ignoreEvent() { return false; }
}

type Seg = { text: string } | { cls: string; href?: string; children: Seg[] };

const entityText = document.createElement('textarea');
const destination = (node: SyntaxNode, doc: Text) => {
  const url = node.getChild('URL');
  if (!url) return;
  const raw = doc.sliceString(url.from, url.to);
  return (raw.startsWith('<') ? raw.slice(1, -1) : raw).replace(/\\([!-/:-@\[-`{-~])|&(?:[a-z][a-z\d]*|#\d+|#x[\da-f]+);/gi,
    (entity, escaped?: string) => {
      if (escaped) return escaped;
      entityText.innerHTML = entity;
      return entityText.value;
    });
};

const insideLink = (node: SyntaxNode) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.name === 'Link' || parent.name === 'Autolink') return true;
  }
  return false;
};

const inlineMark = (node: SyntaxNode, doc: Text, reference: (label: string) => string | undefined): { cls: string; from: number; to: number; start: number; end: number; href?: string } | null => {
  const cls = node.name === 'StrongEmphasis' ? 'cm-md-bold' : node.name === 'Emphasis' ? 'cm-md-italic'
    : node.name === 'Strikethrough' ? 'cm-md-strike' : node.name === 'InlineCode' ? 'cm-md-code' : undefined;
  if (cls) {
    const open = node.firstChild, close = node.lastChild;
    return open && close && open !== close ? { cls, from: open.to, to: close.from, start: open.from, end: close.to } : null;
  }
  if (node.name === 'Link' || node.name === 'Autolink') {
    if (insideLink(node)) return null;
    const [open, close, inline] = node.getChildren('LinkMark');
    if (!open || !close) return null;
    let href = destination(node, doc);
    if (href === undefined && !inline && node.name === 'Link') {
      const label = node.getChild('LinkLabel');
      href = reference(label && label.to - label.from > 2
        ? doc.sliceString(label.from + 1, label.to - 1)
        : doc.sliceString(open.to, close.from));
    }
    const url = href?.trim().replace(/[\t\r\n]/g, '');
    if (url && /^https?:\/\//i.test(url)) href = url;
    else if (!url || /^[?#]/.test(url) || node.name === 'Autolink' || /^[a-z][a-z\d+.-]*:/i.test(url)) href = undefined;
    return { cls: 'cm-md-link', from: open.to, to: close.from, start: node.from, end: node.to, href };
  }
  if (node.name === 'URL' && node.parent?.name !== 'LinkReference') {
    if (insideLink(node)) return null;
    const raw = doc.sliceString(node.from, node.to);
    const href = /^www\./i.test(raw) ? `http://${raw}` : raw;
    if (/^https?:\/\//i.test(href)) return { cls: 'cm-md-link', from: node.from, to: node.to, start: node.from, end: node.to, href };
  }
  return null;
};

// Use the same inline ranges for table cells and normal text.
const cellSegs = (cell: SyntaxNode, doc: Text, reference: (label: string) => string | undefined): Seg[] => {
  const collect = (parent: SyntaxNode, from: number, to: number, inLink: boolean) => {
    const segs: Seg[] = [];
    let last = from;
    const plain = (end: number) => {
      if (end > last) segs.push({ text: doc.sliceString(last, end).replace(/\\\|/g, '|') });
    };
    for (let child = parent.firstChild; child; child = child.nextSibling) {
      if (child.from < from || child.to > to) continue;
      const mark = inlineMark(child, doc, reference);
      if (!mark) continue;
      const href = inLink ? undefined : mark.href;
      plain(mark.start);
      segs.push({ cls: mark.cls, href, children: collect(child, mark.from, mark.to, inLink || !!href) });
      last = mark.end;
    }
    plain(to);
    return segs;
  };
  return collect(cell, cell.from, cell.to, false);
};

// CodeMirror hides the native selection inside a widget. A table drag selects cells and copies them as TSV.
let tablePick: { table: HTMLTableElement; clear: () => void; dragged: boolean } | undefined;

function selectCells(table: HTMLTableElement, first: HTMLTableCellElement) {
  tablePick?.clear();
  const events = new AbortController();
  const capture = { capture: true, signal: events.signal };
  const clear = () => {
    events.abort();
    for (const cell of table.querySelectorAll('.cm-md-table-picked')) cell.classList.remove('cm-md-table-picked');
    tablePick = undefined;
  };
  const pick = { table, clear, dragged: false };
  tablePick = pick;

  const firstRow = (first.parentElement as HTMLTableRowElement).rowIndex;
  let rows: HTMLTableCellElement[][] = [];
  const selectTo = (cell: HTMLTableCellElement) => {
    const lastRow = (cell.parentElement as HTMLTableRowElement).rowIndex;
    const left = Math.min(first.cellIndex, cell.cellIndex), right = Math.max(first.cellIndex, cell.cellIndex);
    rows = [];
    for (const row of table.rows) {
      const inside = row.rowIndex >= Math.min(firstRow, lastRow) && row.rowIndex <= Math.max(firstRow, lastRow);
      const selected: HTMLTableCellElement[] = [];
      for (const member of row.cells) {
        const picked = inside && member.cellIndex >= left && member.cellIndex <= right;
        member.classList.toggle('cm-md-table-picked', picked);
        if (picked) selected.push(member);
      }
      if (inside) rows.push(selected);
    }
  };
  selectTo(first);
  const move = (event: MouseEvent) => {
    const over = event.target instanceof Element ? event.target.closest<HTMLTableCellElement>('td, th') : null;
    if (over && table.contains(over)) {
      if (over !== first) pick.dragged = true;
      selectTo(over);
    }
  };
  window.addEventListener('mousemove', move, { signal: events.signal });
  window.addEventListener('mouseup', () => window.removeEventListener('mousemove', move), { once: true, signal: events.signal });
  document.addEventListener('copy', (event) => {
    event.preventDefault();
    event.stopPropagation();
    event.clipboardData?.setData('text/plain', rows.map(row => row.map(cell => cell.textContent).join('\t')).join('\n'));
  }, capture);
  document.addEventListener('mousedown', (event) => {
    if (!table.contains(event.target as Node)) clear();
  }, capture);
  document.addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'c') return;
    if (!['Meta', 'Control', 'Shift', 'Alt'].includes(event.key)) clear();
  }, capture);
}

// Keep the source line boxes so vertical Vim motions can traverse a rendered table.
class TableWidget extends WidgetType {
  constructor(readonly rows: { header: boolean; cells: Seg[][] }[], readonly aligns: string[], readonly first: number) { super(); }
  toDOM() {
    const align = (d: string) => {
      const left = d.startsWith(':'), right = d.endsWith(':');
      return left && right ? 'center' : right ? 'right' : left ? 'left' : '';
    };
    const append = (parent: HTMLElement, segs: Seg[]) => {
      for (const s of segs) {
        if ('text' in s) { parent.appendChild(document.createTextNode(s.text)); continue; }
        const mark = document.createElement(s.href ? 'a' : s.cls === 'cm-md-code' ? 'code' : s.cls === 'cm-md-bold' ? 'strong' : s.cls === 'cm-md-italic' ? 'em' : 'span');
        if (s.href) {
          mark.setAttribute('href', s.href);
          mark.draggable = false;
        }
        mark.className = s.cls;
        append(mark, s.children);
        parent.appendChild(mark);
      }
    };
    const cell = (tag: 'th' | 'td', segs: Seg[], i: number) => {
      const el = document.createElement(tag);
      const a = align(this.aligns[i] || '');
      if (a) el.style.textAlign = a;
      append(el, segs);
      return el;
    };
    const table = document.createElement('table');
    table.className = 'cm-md-table';
    const thead = document.createElement('thead');
    const tbody = document.createElement('tbody');
    for (const row of this.rows) {
      const tr = document.createElement('tr');
      row.cells.forEach((segs, i) => tr.appendChild(cell(row.header ? 'th' : 'td', segs, i)));
      (row.header ? thead : tbody).appendChild(tr);
    }
    table.append(thead, tbody);
    table.addEventListener('mousedown', (event) => {
      const cell = event.target instanceof Element ? event.target.closest<HTMLTableCellElement>('td, th') : null;
      if (!cell || event.button !== 0) return;
      // Moving the editor caret into the table would replace the grid with source.
      event.preventDefault();
      event.stopPropagation();
      selectCells(table, cell);
    });
    return table;
  }
  destroy(dom: HTMLElement) { if (tablePick?.table === dom) tablePick.clear(); }
  eq(other: TableWidget) { return other.first === this.first && other.aligns.join() === this.aligns.join() && JSON.stringify(other.rows) === JSON.stringify(this.rows); }
}

class FrontmatterWidget extends WidgetType {
  readonly first = 1;
  constructor(readonly text: string) { super(); }
  toDOM() {
    const box = document.createElement('div');
    box.className = 'cm-md-frontmatter';
    for (const raw of this.text.split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      const row = document.createElement('div');
      row.className = 'cm-md-frontmatter-row';
      const pair = /^([^:#][^:]*):\s*(.*)$/.exec(line);
      if (pair) {
        const key = document.createElement('span');
        key.className = 'cm-md-frontmatter-key';
        key.textContent = pair[1].trim();
        const value = document.createElement('span');
        value.className = 'cm-md-frontmatter-value';
        const rest = pair[2].trim();
        if (rest.startsWith('[') && rest.endsWith(']')) {
          for (const item of rest.slice(1, -1).split(',')) {
            const chip = item.trim();
            if (!chip) continue;
            const el = document.createElement('span');
            el.className = 'cm-md-frontmatter-item';
            el.textContent = chip;
            value.appendChild(el);
          }
        } else {
          value.textContent = rest;
        }
        row.append(key, value);
      } else {
        row.textContent = line;
      }
      box.appendChild(row);
    }
    return box;
  }
  eq(other: FrontmatterWidget) { return other.text === this.text; }
}


class CodeLangWidget extends WidgetType {
  constructor(readonly language: string) { super(); }
  toDOM() {
    const el = document.createElement('span');
    el.className = 'cm-md-code-lang';
    el.textContent = this.language;
    return el;
  }
  eq(other: CodeLangWidget) { return other.language === this.language; }
}

class SpacesWidget extends WidgetType {
  constructor(readonly count: number) { super(); }
  toDOM() {
    const el = document.createElement('span');
    el.textContent = ' '.repeat(this.count);
    return el;
  }
  eq(other: SpacesWidget) { return other.count === this.count; }
}

const headingSize = /^ATXHeading([1-6])$/;

const activeLines = (state: EditorState): Set<number> => {
  const doc = state.doc;
  const active = new Set<number>();
  for (const range of state.selection.ranges) {
    for (let l = doc.lineAt(range.from).number; l <= doc.lineAt(range.to).number; l += 1) active.add(l);
  }
  return active;
};
const rangeRevealed = (active: Set<number>, doc: Text, from: number, to: number): boolean => {
  const first = doc.lineAt(from).number;
  const last = doc.lineAt(Math.max(from, to - 1)).number;
  for (let l = first; l <= last; l += 1) if (active.has(l)) return true;
  return false;
};

const savedReferences = new WeakMap<ReturnType<typeof syntaxTree>, Map<string, string>>();
const referenceKey = (label: string) => label.replace(/[\t\n\r ]+/g, ' ').replace(/^ | $/g, '').toLowerCase().toUpperCase();

const columnsFrom = (text: string, start: number) => columnAt(text, text.length) - columnAt(text, start);
const quoteEnd = (text: string, depth: number, start = 0) => {
  let at = start;
  for (let i = 0; i < depth; i += 1) {
    const marker = /^[ \t]*>[\t ]?/.exec(text.slice(at));
    if (!marker) break;
    at += marker[0].length;
  }
  return at;
};
const quoteMarkersEnd = (text: string, depth: number) => {
  if (depth <= 0) return 0;
  const markers = [...text.matchAll(/>[\t ]?/g)].slice(0, depth);
  if (!markers.length) return 0;
  const last = markers[markers.length - 1];
  return (last.index ?? 0) + last[0].length;
};

function render(state: EditorState, tree: Tree, from: number, to: number): DecorationSet {
  const doc = state.doc;
  let fmLast = 0;
  if (doc.lines >= 2 && doc.line(1).text.trim() === '---' && startsProperties(doc.line(2).text)) {
    for (let l = 2; l <= doc.lines; l++) {
      if (doc.line(l).text.trim() === '---') { fmLast = l; break; }
    }
  }
  const fmTo = fmLast ? doc.line(fmLast).to : -1;
  const reference = (label: string) => {
    let links = savedReferences.get(tree);
    if (!links) {
      const definitions = new Map<string, string>();
      tree.iterate({ enter(node) {
        if (node.name !== 'LinkReference' || node.to <= fmTo) return;
        const label = node.node.getChild('LinkLabel');
        const href = destination(node.node, doc);
        if (!label || href === undefined) return;
        const key = referenceKey(doc.sliceString(label.from + 1, label.to - 1));
        if (!definitions.has(key)) definitions.set(key, href);
      } });
      savedReferences.set(tree, links = definitions);
    }
    return links.get(referenceKey(label));
  };
  const loadImage = state.facet(previewImageSource)[0];
  const wiki = state.facet(previewWikiSource)[0];
  const revision = state.field(imageRevision);
  const active = activeLines(state);
  const revealed = (from: number, to: number) => rangeRevealed(active, doc, from, to);

  const ranges: Range<Decoration>[] = [];
  const opaque: { from: number; to: number }[] = [];
  const revealedBlocks: { from: number; to: number }[] = [];
  if (fmLast && revealed(0, fmTo)) revealedBlocks.push({ from: 0, to: fmTo });
  const codeLines = new Set<number>();
  // Opaque regions come from the whole tree: the decoration walk prunes link and image children, but code inside
  // them must keep wiki syntax literal too. A block's own box replaces the quote styling of the container it sits in.
  tree.iterate({ from, to, enter(node) {
    if (wikiOpaque.has(node.name)) opaque.push({ from: node.from, to: node.to });
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') {
      const first = doc.lineAt(node.from).number;
      const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
      for (let l = first; l <= last; l += 1) codeLines.add(l);
    }
  } });
  const mark = (from: number, to: number, cls: string, href?: string) => {
    if (from < to) ranges.push({ from, to, value: Decoration.mark(href
      ? { class: cls, tagName: 'a', attributes: { href, draggable: 'false' } }
      : { class: cls }) });
  };
  // A ViewPlugin may replace inline text, but CodeMirror owns the line breaks for viewport layout.
  const replace = (from: number, to: number, widget?: WidgetType) => {
    while (from < to) {
      const end = Math.min(doc.lineAt(from).to, to);
      if (from < end) {
        ranges.push({ from, to: end, value: Decoration.replace({ widget }) });
        widget = undefined;
      }
      from = end + 1;
    }
  };
  // Markup is dimmed where it shows and taken away where it does not: the line being edited keeps it, the rest reads clean.
  const syntax = (from: number, to: number, widget?: WidgetType) => {
    if (from >= to) return;
    mark(from, to, 'cm-md-syntax');
    if (!revealed(from, to)) replace(from, to, widget);
  };
  const line = (pos: number, cls: string) => ranges.push({ from: pos, to: pos, value: Decoration.line({ class: cls }) });
  // A wiki link reads as the text Obsidian shows for it; an embed draws the picture it names, at the size its alias
  // gives. A note transclusion is left as source.
  const wikiReplace = (start: number, end: number, embed: boolean, inner: string) => {
    const { alias, head, target, subpath } = wikiParts(inner);
    if (!target && !subpath) return;
    if (embed) {
      const size = alias && /^(\d+)(?:x(\d+))?$/.exec(alias);
      if (wikiPicture.test(target)) replace(start, end, new ImageWidget(target, target, wiki, size ? { width: +size[1], height: size[2] ? +size[2] : undefined } : undefined, revision));
      return;
    }
    replace(start, end, new WikiLinkWidget(target, subpath, alias || head.split('#').filter(Boolean).join(' > ')));
  };
  // Wiki spans are read off the text before the tree is walked: the parser sees the inside of a wiki link as a
  // reference link, and those marks must not draw over what Obsidian's syntax replaces.
  const spans: { start: number; end: number; embed: boolean; inner: string; escaped: boolean }[] = [];
  for (let l = doc.lineAt(from).number; l <= doc.lineAt(to).number; l++) {
    const row = doc.line(l);
    for (const span of wikiSpans(row.text)) {
      spans.push({ start: row.from + span.from, end: row.from + span.to, embed: span.embed, inner: row.text.slice(span.from + (span.embed ? 3 : 2), span.to - 2), escaped: span.escaped });
    }
  }
  const inWiki = (pos: number) => spans.some((s) => s.start <= pos && pos < s.end);

  if (fmLast && from <= fmTo && !revealed(0, fmTo)) {
    for (let l = 1; l <= fmLast; l++) {
      const ln = doc.line(l);
      if (l === fmLast) ranges.push({ from: ln.from, to: ln.to, value: Decoration.mark({ class: 'cm-md-frontmatter-src' }) });
      else ranges.push({ from: ln.from, to: ln.from, value: Decoration.line({ class: 'cm-md-frontmatter-hidden' }) });
    }
    const body = fmLast > 2 ? doc.sliceString(doc.line(2).from, doc.line(fmLast - 1).to) : '';
    ranges.push({ from: fmTo, to: fmTo, value: Decoration.widget({ widget: new FrontmatterWidget(body), side: 1 }) });
  }
  tree.iterate({ from, to,
    enter(node) {
      const { name, from, to } = node;
      if (fmTo >= 0 && name !== 'Document' && to <= fmTo) return false;
      if ((name === 'Link' || name === 'Image') && inWiki(from)) return false;
      const heading = headingSize.exec(name);
      if (heading) {
        const hashes = node.node.getChild('HeaderMark');
        let start = hashes ? hashes.to : from;
        if (doc.sliceString(start, start + 1) === ' ') start += 1;
        syntax(from, start);
        mark(start, to, `cm-md-h${heading[1]}`);
        return;
      }
      if (name === 'SetextHeading1' || name === 'SetextHeading2') {
        const first = doc.lineAt(from);
        const last = doc.lineAt(to);
        mark(first.from, first.to, name === 'SetextHeading1' ? 'cm-md-h1' : 'cm-md-h2');
        if (last.number > first.number) syntax(last.from, last.to);
        return;
      }
      const inline = inlineMark(node.node, doc, reference);
      if (inline) {
        mark(inline.from, inline.to, inline.cls, revealed(from, to) ? undefined : inline.href);
        if (name === 'Link' || name === 'Autolink') { syntax(inline.start, inline.from); syntax(inline.to, inline.end); return; }
        return;
      }
      if (name === 'Image') {
        let href = destination(node.node, doc);
        const [open, close, inlineImage] = node.node.getChildren('LinkMark');
        if (href === undefined && !inlineImage) {
          const label = node.node.getChild('LinkLabel');
          href = reference(label && label.to - label.from > 2
            ? doc.sliceString(label.from + 1, label.to - 1)
            : open && close ? doc.sliceString(open.to, close.from) : '');
        }
        if (href !== undefined && !revealed(from, to)) {
          const alt = open && close ? doc.sliceString(open.to, close.from) : doc.sliceString(from, to);
          replace(from, to, new ImageWidget(alt, href, loadImage, undefined, revision));
        }
        return false;
      }
      if (name === 'TaskMarker') {
        const status = doc.sliceString(from + 1, to - 1);
        const row = doc.lineAt(from);
        const textStart = row.to - doc.sliceString(to, row.to).replace(/^[ \t]+/, '').length;
        const mark = node.node.parent?.prevSibling;
        const prefix = mark?.name === 'ListMark' && mark.from >= row.from ? doc.sliceString(mark.from, from) : '- ';
        syntax(from, textStart, new TaskWidget(status, prefix));
        // A cancelled item is dimmed and struck through, the items nested in it with it.
        const item = node.node.parent?.parent;
        if (status === '-' && item?.name === 'ListItem') {
          const first = doc.lineAt(item.from).number;
          const last = doc.lineAt(Math.max(item.from, item.to - 1)).number;
          for (let l = first; l <= last; l += 1) line(doc.line(l).from, 'cm-md-task-cancelled');
        }
        return false;
      }
      if (name === 'ListMark') {
        // A fence or indented block that starts on the marker's line draws its own box in place of the marker.
        if (codeLines.has(doc.lineAt(from).number)) return;
        const content = node.node.nextSibling;
        const sameLine = content && content.from <= doc.lineAt(to).to ? content : null;
        if (sameLine?.name === 'Task') {
          syntax(from, sameLine.from);
          return;
        }
        if (revealed(from, to)) return;
        const numbered = node.node.parent?.parent?.name === 'OrderedList';
        const prefix = numbered ? doc.sliceString(from, to) : sameLine ? doc.sliceString(from, sameLine.from) : '- ';
        replace(from, sameLine?.from ?? to, new ListMarkerWidget(prefix, numbered));
        return;
      }
      if (name === 'Blockquote') {
        const first = doc.lineAt(from).number;
        const last = doc.lineAt(to).number;
        let depth = 1;
        for (let parent = node.node.parent; parent; parent = parent.parent) if (parent.name === 'Blockquote') depth += 1;
        const nested = new Set<number>();
        const pending: SyntaxNode[] = [];
        for (let child = node.node.firstChild; child; child = child.nextSibling) pending.push(child);
        while (pending.length) {
          const child = pending.pop()!;
          if (child.name === 'Blockquote') {
            const firstNested = doc.lineAt(child.from).number;
            const lastNested = doc.lineAt(Math.max(child.from, child.to - 1)).number;
            for (let l = firstNested; l <= lastNested; l += 1) nested.add(l);
            continue;
          }
          for (let grand = child.firstChild; grand; grand = grand.nextSibling) pending.push(grand);
        }
        const firstRow = doc.line(first);
        const prefixLength = quoteEnd(firstRow.text, depth, Math.max(0, Math.min(firstRow.text.length, from - firstRow.from)));
        const rest = firstRow.text.slice(prefixLength);
        const header = !codeLines.has(first) ? /^[ \t]*\[!([A-Za-z][\w-]*)\]([+-]?)/.exec(rest) : null;
        if (header && (header[0].length === rest.length || /^[ \t]/.test(rest.slice(header[0].length)))) {
          const type = header[1].toLowerCase();
          const canonical = Object.hasOwn(calloutAliases, type) ? calloutAliases[type] : 'note';
          const markerLength = 2 + header[1].length + 1 + header[2].length;
          const markerStart = firstRow.from + prefixLength + header[0].length - markerLength;
          const markerEnd = markerStart + markerLength;
          const after = rest.slice(header[0].length);
          const titleOffset = after.search(/[^\t ]/);
          const title = titleOffset < 0 ? undefined : after.slice(titleOffset).trimEnd();
          const titleStart = titleOffset < 0 ? undefined : firstRow.from + prefixLength + header[0].length + titleOffset;
          const contentStart = firstRow.from + prefixLength;
          if (revealed(firstRow.from, firstRow.to)) mark(markerStart, markerEnd, 'cm-md-syntax');
          else replace(contentStart, titleStart ?? firstRow.to, new CalloutHeadingWidget(canonical, title ? undefined : type.charAt(0).toUpperCase() + type.slice(1)));
          const styled: ReturnType<Text['line']>[] = [];
          for (let l = first; l <= last; l += 1) {
            if (codeLines.has(l) || (l !== first && nested.has(l))) continue;
            styled.push(doc.line(l));
          }
          for (let i = 0; i < styled.length; i += 1) {
            let cls = `cm-md-callout cm-md-callout-${canonical}`;
            if (i === 0) cls += ' cm-md-callout-head cm-md-callout-first';
            if (i === styled.length - 1) cls += ' cm-md-callout-last';
            line(styled[i].from, cls);
          }
          return;
        }
        for (let l = first; l <= last; l += 1) if (!codeLines.has(l) && !nested.has(l)) line(doc.line(l).from, 'cm-md-quote');
        return;
      }
      // A code block reads as raw source while the caret or a selection rests anywhere in it. Outside, every form draws
      // the same box: fence rows take no room, a named fence keeps its language as the box's top row, and container
      // markers or indentation are hidden so the code itself starts at the box's inset. The highlight goes over the box.
      if (name === 'FencedCode' || name === 'CodeBlock') {
        const fenced = name === 'FencedCode';
        const first = doc.lineAt(from).number;
        const last = doc.lineAt(Math.max(from, to - 1)).number;
        const revealLast = to === doc.length && doc.line(doc.lines).from === doc.length && doc.lines > last ? doc.lines : last;
        if (revealed(from, to) || (revealLast > last && active.has(revealLast))) {
          for (let l = first; l <= revealLast; l += 1) line(doc.line(l).from, 'cm-md-codeblock-source');
          return false;
        }
        let quoteDepth = 0;
        for (let parent = node.node.parent; parent; parent = parent.parent) if (parent.name === 'Blockquote') quoteDepth += 1;
        const opening = fenced ? node.node.firstChild : null;
        const closing = fenced ? node.node.lastChild : null;
        const closed = closing?.name === 'CodeMark' && closing.from !== opening?.from;
        const info = fenced ? node.node.getChild('CodeInfo') : null;
        const language = info ? doc.sliceString(info.from, info.to).trim().split(/\s+/)[0] : '';
        const boxFrom = fenced ? first + 1 : first;
        const boxTo = closed ? last - 1 : last;
        const hasBody = boxFrom <= boxTo;
        let contentIndent: number;
        if (fenced) {
          const openLine = doc.line(first);
          const beforeInfo = doc.sliceString(openLine.from, opening ? opening.to : from);
          const fenceAt = beforeInfo.search(/`{3,}|~{3,}/);
          const prefix = fenceAt < 0 ? beforeInfo : beforeInfo.slice(0, fenceAt);
          contentIndent = columnsFrom(prefix, quoteMarkersEnd(prefix, quoteDepth));
        } else {
          const firstLine = doc.line(first);
          const prefix = doc.sliceString(firstLine.from, Math.max(firstLine.from, Math.min(firstLine.to, node.node.from)));
          const containerStart = quoteMarkersEnd(prefix, quoteDepth);
          const container = prefix.slice(containerStart);
          // A block that starts after a list marker already carries its four columns of code indentation in the
          // marker line; one on a continuation line takes the container width plus the four columns itself.
          contentIndent = columnsFrom(prefix, containerStart) + (/[^ \t]/.test(container) ? 0 : 4);
        }
        const hideIndent = (ln: ReturnType<Text['line']>, start: number, limit: number) => {
          let column = columnAt(ln.text, start), used = 0, at = start;
          while (at < ln.text.length && used < limit) {
            if (ln.text[at] === ' ') { used += 1; column += 1; at += 1; continue; }
            if (ln.text[at] !== '\t') break;
            const width = tabWidth - (column % tabWidth);
            if (used + width <= limit) { used += width; column += width; at += 1; continue; }
            replace(ln.from, ln.from + at + 1, new SpacesWidget(width - (limit - used)));
            return;
          }
          if (at > 0) replace(ln.from, ln.from + at);
        };
        const hidePrefix = (ln: ReturnType<Text['line']>) => {
          const quote = quoteEnd(ln.text, quoteDepth);
          hideIndent(ln, quote, contentIndent);
        };
        for (let l = first; l <= last; l += 1) {
          const ln = doc.line(l);
          if (fenced) {
            if (l === first) {
              if (language || !hasBody) {
                let cls = 'cm-md-codeblock cm-md-codeblock-top';
                if (language) cls += ' cm-md-codeblock-lang';
                if (!hasBody) cls += ' cm-md-codeblock-bottom';
                line(ln.from, cls);
                if (language) syntax(ln.from, ln.to, new CodeLangWidget(language));
                else replace(ln.from, ln.to);
              } else {
                line(ln.from, 'cm-md-codeblock-hidden');
                syntax(ln.from, ln.to);
              }
              continue;
            }
            if (closed && l === last) {
              line(ln.from, 'cm-md-codeblock-hidden');
              syntax(ln.from, ln.to);
              continue;
            }
          }
          let cls = 'cm-md-codeblock';
          if (l === boxFrom) cls += fenced ? (language ? ' cm-md-codeblock-start' : ' cm-md-codeblock-top') : ' cm-md-codeblock-top';
          if (l === boxTo) cls += ' cm-md-codeblock-bottom';
          line(ln.from, cls);
          if (!fenced && l === first) {
            const containerEnd = Math.max(0, Math.min(ln.text.length, node.node.from - ln.from));
            hideIndent(ln, containerEnd, 4);
          } else {
            hidePrefix(ln);
          }
        }
        const code = node.node.getChild('CodeText')?.firstChild;
        if (code) highlightTree(code.toTree(), { style: tags => highlightingFor(state, tags) },
          (from, to, cls) => mark(code.from + from, code.from + to, cls));
        return false;
      }
      if (name === 'Table') {
        // Caret or selection anywhere in the table reads it as full source; outside, the source collapses and the grid draws.
        if (revealed(from, to)) {
          revealedBlocks.push({ from, to });
          return false;
        }
        const firstLine = doc.lineAt(from).number;
        const lastLine = doc.lineAt(to).number;
        for (let l = firstLine; l <= lastLine; l++) {
          const ln = doc.line(l);
          if (l === lastLine) {
            ranges.push({ from: ln.from, to: ln.to, value: Decoration.mark({ class: 'cm-md-table-src' }) });
            ranges.push({ from: ln.from, to: ln.from, value: Decoration.line({ class: 'cm-md-table-line' }) });
          }
          else ranges.push({ from: ln.from, to: ln.from, value: Decoration.line({ class: 'cm-md-table-hidden' }) });
        }
        const rows: { header: boolean; cells: Seg[][] }[] = [];
        for (const row of [...node.node.getChildren('TableHeader'), ...node.node.getChildren('TableRow')]) {
          rows.push({ header: row.name === 'TableHeader', cells: row.getChildren('TableCell').map((c) => cellSegs(c, doc, reference)) });
        }
        const delim = node.node.getChildren('TableDelimiter').find((c) => doc.lineAt(c.from).number === firstLine + 1);
        const aligns = delim ? doc.sliceString(delim.from, delim.to).split('|').map((s) => s.trim()).filter((s) => s !== '') : [];
        const last = doc.line(lastLine).to;
        ranges.push({ from: last, to: last, value: Decoration.widget({ widget: new TableWidget(rows, aligns, firstLine), side: 1 }) });
        return false;
      }
      if (name === 'HorizontalRule') {
        if (!revealed(from, to)) {
          line(doc.lineAt(from).from, 'cm-md-rule-line');
          replace(from, to, new RuleWidget());
        }
        return false;
      }
      if (name === 'EmphasisMark' || name === 'CodeMark' || name === 'StrikethroughMark' || name === 'QuoteMark') {
        if (name === 'QuoteMark' && codeLines.has(doc.lineAt(from).number)) return;
        syntax(from, to);
        return;
      }
    },
  });
  // A wiki span draws as Obsidian shows it, off the caret's line and out of code; an escaped one stays as written.
  for (const span of spans) {
    if (opaque.some((r) => r.from < span.end && r.to > span.start)) continue;
    // An escaped pair stays as written, in its grammar colour; only the escape backslash is syntax.
    if (span.escaped) { syntax(span.start - 1, span.start); continue; }
    if (revealed(span.start, span.end) || revealedBlocks.some((r) => r.from <= span.start && span.end <= r.to)) {
      // Edit mode keeps the source, with the markup dimmed like the rest of the revealed syntax.
      const text = doc.sliceString(span.start, span.end);
      for (const m of text.matchAll(/\[\[|\]\]|[|#]/g)) mark(span.start + m.index, span.start + m.index + m[0].length, 'cm-md-syntax');
      continue;
    }
    wikiReplace(span.start, span.end, span.embed, span.inner);
  }
  return Decoration.set(ranges, true);
}

// Render past the viewport edge so a small scroll can reuse the current decorations.
const previewMargin = 1000;
const previewRange = (view: EditorView) => {
  const { from, to } = view.viewport;
  return { from: Math.max(0, from - previewMargin), to: Math.min(view.state.doc.length, to + previewMargin) };
};
const previewDecorations = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  private moveVertically: EditorView['moveVertically'];
  constructor(private view: EditorView) {
    const tree = syntaxTree(view.state);
    this.decorations = tree.length < view.state.doc.length ? Decoration.none : this.build(view, tree);
    this.moveVertically = view.moveVertically;
    // Collapsed source rows have no height. Correct the geometric step here so Vim can still apply counts and operators.
    view.moveVertically = (start, forward, distance) => {
      const moved = this.moveVertically.call(view, start, forward, distance);
      if (distance !== undefined) return moved;
      const doc = view.state.doc;
      const source = doc.lineAt(start.head);
      const next = Math.max(1, Math.min(doc.lines, source.number + (forward ? 1 : -1)));
      const landed = doc.lineAt(moved.head).number;
      if (landed === next || (landed === source.number && moved.head !== start.head)) return moved;
      let collapsed = false;
      this.decorations.between(0, doc.length, (_from, to, value) => {
        const widget = value.spec.widget;
        if ((widget instanceof TableWidget || widget instanceof FrontmatterWidget)
            && widget.first <= Math.max(source.number, next) && doc.lineAt(to).number >= Math.min(source.number, next)) collapsed = true;
      });
      const hiddenLine = (number: number) => {
        const row = doc.line(number);
        let hidden = false;
        this.decorations.between(row.from, row.from, (_from, _to, value) => {
          if (typeof value.spec.class === 'string' && value.spec.class.split(' ').includes('cm-md-codeblock-hidden')) hidden = true;
        });
        return hidden;
      };
      if (!collapsed && (hiddenLine(source.number) || hiddenLine(next))) collapsed = true;
      if (!collapsed) return moved;
      const row = doc.line(next);
      return EditorSelection.cursor(Math.min(row.to, row.from + start.head - source.from), start.assoc, undefined, moved.goalColumn);
    };
  }
  destroy() { this.view.moveVertically = this.moveVertically; }
  update(u: ViewUpdate) {
    const tree = syntaxTree(u.state);
    if (tree.length < u.state.doc.length) {
      if (u.docChanged) this.decorations = this.decorations.map(u.changes);
    } else if (u.viewportChanged || u.docChanged || u.selectionSet || syntaxTree(u.startState) !== tree
      || u.transactions.some(tr => tr.reconfigured || tr.effects.some(effect => effect.is(reloadImages)))) {
      this.decorations = this.build(u.view, tree);
    }
  }
  private build(view: EditorView, tree: Tree) {
    const { from, to } = previewRange(view);
    return render(view.state, tree, from, to);
  }
}, { decorations: plugin => plugin.decorations });

// The grid rides the table's last source line, whose number would otherwise float above the grid as a stray row;
// a gutter marker hides that number, leaving only the numbers either side of the grid.
class TableGutterMarker extends GutterMarker {
  elementClass = 'cm-md-table-gutter';
}
const tableGutterMarker = new TableGutterMarker();
const tableGutterMarks = (state: EditorState, tree: Tree): RangeSet<GutterMarker> => {
  const doc = state.doc;
  const active = activeLines(state);
  const marks: Range<GutterMarker>[] = [];
  tree.iterate({
    enter: (node) => {
      if (node.name !== 'Table') return;
      if (rangeRevealed(active, doc, node.from, node.to)) return;
      const at = doc.lineAt(node.to).from;
      marks.push({ from: at, to: at, value: tableGutterMarker });
    },
  });
  return RangeSet.of(marks, true);
};
const tableGutter = StateField.define<RangeSet<GutterMarker>>({
  create: state => tableGutterMarks(state, syntaxTree(state)),
  update: (value, tr) => {
    const tree = syntaxTree(tr.state);
    if (tree.length < tr.state.doc.length) return value.map(tr.changes);
    return tr.docChanged || tr.selection || tree !== syntaxTree(tr.startState) ? tableGutterMarks(tr.state, tree) : value;
  },
  provide: (field) => gutterLineClass.from(field),
});

const markdownPreviewKeys = keymap.of([
  { key: 'ArrowDown', run: cursorLineDown, shift: selectLineDown },
  { key: 'ArrowUp', run: cursorLineUp, shift: selectLineUp },
]);

// CodeMirror gives a line's number the height of its whole block, so on a line the preview enlarges, pads or wraps, a
// number laid out at the top floats off the text. Each one is moved onto the foot of its line's first visual line,
// which CSS cannot reach from the gutter. A number set larger than the line's text has to rise to meet it, so the
// shift is a transform and not padding.
const fontMetrics = new Map<string, { ascent: number; descent: number }>();
const metricsOf = (node: Node) => {
  const element = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement!;
  const style = getComputedStyle(element);
  const font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  let metrics = fontMetrics.get(font);
  if (!metrics) {
    const paint = document.createElement('canvas').getContext('2d')!;
    paint.font = font;
    const measured = paint.measureText('0');
    fontMetrics.set(font, metrics = { ascent: measured.fontBoundingBoxAscent, descent: measured.fontBoundingBoxDescent });
  }
  return metrics;
};
// The baseline of a text node's first character, which is where its line starts; undefined when nothing is drawn.
const baselineOf = (node: Node) => {
  const range = document.createRange();
  if (node.nodeType === Node.ELEMENT_NODE) range.selectNodeContents(node);
  else { range.setStart(node, 0); range.setEnd(node, Math.min(1, node.textContent!.length)); }
  const box = range.getBoundingClientRect();
  return box.height ? box.bottom - metricsOf(node).descent : undefined;
};
// The foot of a line's first visual line: the baseline of the first text drawn on it, or, for a line that holds
// nothing but a picture, the foot of the picture.
const lineFoot = (line: HTMLElement) => {
  const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const foot = baselineOf(text);
    if (foot !== undefined) return foot;
  }
  // CodeMirror draws an image of its own before and after every inline widget, so the picture is told apart by its class.
  for (const picture of line.querySelectorAll('img:not(.cm-widgetBuffer)')) {
    const box = picture.getBoundingClientRect();
    if (box.height) return box.bottom;
  }
  // A blank code line still draws its padded box; its number sits on the baseline that line would have, not its top edge.
  if (line.classList.contains('cm-md-codeblock')) {
    const style = getComputedStyle(line);
    const box = line.getBoundingClientRect();
    const paddingTop = parseFloat(style.paddingTop), paddingBottom = parseFloat(style.paddingBottom);
    const contentHeight = box.height - paddingTop - paddingBottom;
    const { ascent, descent } = metricsOf(line);
    return box.top + paddingTop + (contentHeight + ascent - descent) / 2;
  }
  return undefined;
};
// The shift a number was last given, read back from the transform it carries.
const shiftOf = (number: HTMLElement) => parseFloat(/translateY\(([-\d.]+)px\)/.exec(number.style.transform)?.[1] ?? '') || 0;
// The middle of a box, which is where a rule and the number beside it meet.
const middle = (box: DOMRect) => (box.top + box.bottom) / 2;
// The ink a number draws, which is what its contents take up rather than its own box.
const inkOf = (number: HTMLElement) => {
  const range = document.createRange();
  range.selectNodeContents(number);
  return range.getBoundingClientRect();
};
// The shift a number needs to sit where it belongs: on the baseline of the first text its line draws, on the foot of
// the picture when the line holds nothing else, or level with the rule the preview draws. Undefined when the line
// gives it nothing to sit on. The number is drawn where the shift it was given last time put it, so that much is
// added back.
const shiftFor = (line: HTMLElement, number: HTMLElement) => {
  const rule = line.querySelector<HTMLElement>('.cm-md-rule');
  if (rule) return middle(rule.getBoundingClientRect()) - middle(inkOf(number)) + shiftOf(number);
  const foot = lineFoot(line);
  const drawn = baselineOf(number);
  return foot === undefined || drawn === undefined ? undefined : foot - drawn + shiftOf(number);
};
const numberBaselines = ViewPlugin.fromClass(class {
  private queued = false;
  private gone = false;
  constructor(private view: EditorView) { this.queue(); }
  update() { this.queue(); }
  private queue() {
    if (this.queued) return;
    this.queued = true;
    this.view.requestMeasure({
      read: (view) => {
        this.queued = false;
        const shifts = new Map<HTMLElement, number>();
        // A measure asked for before the preview was switched off still runs; the numbers it would shift are gone.
        if (this.gone) return shifts;
        // A number is matched to its line by where both are laid out, which the shift it carries does not move.
        const numbers = [...view.dom.querySelectorAll<HTMLElement>('.cm-lineNumbers .cm-gutterElement')];
        for (const line of view.dom.querySelectorAll<HTMLElement>('.cm-content > .cm-line')) {
          const own = numbers.find((number) => Math.abs(number.offsetTop - line.offsetTop) <= 1 && Math.abs(number.offsetHeight - line.offsetHeight) <= 1);
          if (!own) continue;
          const shift = shiftFor(line, own);
          if (shift !== undefined) shifts.set(own, shift);
        }
        return shifts;
      },
      write: (shifts, view) => {
        for (const number of view.dom.querySelectorAll<HTMLElement>('.cm-lineNumbers .cm-gutterElement')) {
          const shift = shifts.get(number) ?? 0;
          number.style.transform = shift ? `translateY(${shift}px)` : '';
        }
      },
    });
  }
  // The numbers are CodeMirror's own elements, which outlive this plugin when the preview is switched off, so the
  // shifts they were given are taken back.
  destroy() {
    this.gone = true;
    for (const number of this.view.dom.querySelectorAll<HTMLElement>('.cm-lineNumbers .cm-gutterElement')) number.style.transform = '';
  }
});

const linkLine = (href: string) => {
  const at = href.indexOf('#');
  if (at < 0) return undefined;
  const match = /^L(\d+)(?:-L?\d+)?$/.exec(href.slice(at + 1));
  const line = match ? Number(match[1]) : 0;
  return line > 0 ? line : undefined;
};

export function markdownPreview(context: UiContext, file: FileClick, navigate: (file: FileClick) => void, known?: (file: FileClick) => boolean, workspace?: FileClick): { extensions: Extension[]; refresh: () => void } {
  const images = new Map<string, Promise<string>>();
  const base = directoryOf(file);
  const workspacePath = workspace?.type === 'directory' && machineKey(workspace.machine) === machineKey(file.machine) ? workspace.path : undefined;
  const imageWatches = new Map<string, ReturnType<typeof watch>>();
  const views = new Set<EditorView>();
  let disposed = false;
  const reload = () => {
    if (disposed) return;
    for (const view of views) view.dispatch({ effects: reloadImages.of(null) });
  };
  const ensureWatched = (path: string) => {
    if (disposed || imageWatches.has(path)) return;
    const subscription = watch(context, file.machine, [path], () => {
      images.delete(path);
      reload();
    });
    imageWatches.set(path, subscription);
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const subscription of imageWatches.values()) subscription.close();
    imageWatches.clear();
  };
  const loadImage = async (url: string) => {
    const name = decodeURIComponent(url.split(/[?#]/)[0]);
    const parts: string[] = [];
    for (const part of (name.startsWith('/') ? name : `${base}/${name}`).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') parts.pop();
      else parts.push(part);
    }
    const path = `/${parts.join('/')}`;
    ensureWatched(path);
    let pending = images.get(path);
    if (!pending) {
      pending = context.ui.request<ImageBytes>('read-image', { machine: file.machine, path })
        .then(({ mime, data }) => `data:${mime};base64,${data}`);
      images.set(path, pending);
      pending.catch(() => { if (images.get(path) === pending) images.delete(path); });
    }
    return pending;
  };
  const wikiNotes = new Map<string, Promise<{ path: string; line?: number } | null>>();
  const resolveWiki = (target: string, subpath?: string) => {
    const key = `${target}#${subpath ?? ''}`;
    let pending = wikiNotes.get(key);
    if (!pending) {
      pending = context.ui.request<{ path: string; line?: number } | null>('resolve-wiki', { machine: file.machine, base: file.path, target, subpath, workspace: workspacePath });
      wikiNotes.set(key, pending);
      pending.then(
        at => { if (!at && wikiNotes.get(key) === pending) wikiNotes.delete(key); },
        () => { if (wikiNotes.get(key) === pending) wikiNotes.delete(key); },
      );
    }
    return pending;
  };
  const refresh = () => {
    if (disposed) return;
    images.clear();
    wikiNotes.clear();
    for (const subscription of imageWatches.values()) subscription.retry();
    reload();
  };
  const wikiImage = async (target: string) => {
    const at = await resolveWiki(target);
    if (!at) throw new Error(`未找到图片：${target}`);
    // A wiki target is a literal name, so the path enters the URL contract encoded segment by segment.
    return loadImage(at.path.split('/').map(encodeURIComponent).join('/'));
  };
  const followLinks = ViewPlugin.define(view => {
    const { dom } = view;
    const events = new AbortController();
    const capture = { capture: true, signal: events.signal };
    let navigation = 0;
    const linkAt = (event: Event) => event.target instanceof Element && event.target.closest<HTMLAnchorElement>('a.cm-md-link[href], a.cm-md-wiki');
    dom.addEventListener('mousedown', event => {
      const link = linkAt(event);
      if (event.button === 0 && link && !link.closest('.cm-md-table')) { event.preventDefault(); event.stopPropagation(); }
    }, capture);
    const follow = (event: MouseEvent | KeyboardEvent) => {
      const link = linkAt(event);
      if (!link) return;
      event.preventDefault();
      event.stopPropagation();
      if (event instanceof MouseEvent && event.detail > 0 && tablePick?.dragged && tablePick.table.contains(link)) return;
      const id = ++navigation;
      const current = () => id === navigation && !events.signal.aborted && dom.checkVisibility();
      const wikiTarget = link.dataset.wikiTarget;
      if (wikiTarget !== undefined) {
        void resolveWiki(wikiTarget, link.dataset.wikiSubpath)
          .then(at => {
            if (!current()) return;
            if (at) navigate({ type: 'file', machine: file.machine, path: at.path, line: at.line });
            else context.notify.error(`未找到笔记：${wikiTarget}`);
          })
          .catch((problem: unknown) => { if (current()) context.notify.error(errorMessage(problem)); });
        return;
      }
      const href = link.getAttribute('href')!;
      if (/^https?:\/\//i.test(href)) {
        void context.host.open(href).catch((problem: unknown) => { if (current()) context.notify.error(errorMessage(problem)); });
        return;
      }
      const line = linkLine(href);
      let path = href.split(/[?#]/)[0];
      try { path = decodeURIComponent(path); }
      catch {
        // Malformed percent-escapes keep the raw path for resolution.
      }
      void context.ui.request<FileClick & { missing?: boolean }>('resolve', { machine: file.machine, base, path })
        .then(target => {
          if (!current()) return;
          // A path this tab has never shown is checked; one it has shown before opens even when it is gone now.
          if (target.missing && !known?.(target)) { context.notify.error(`路径不存在: ${target.path}`); return; }
          navigate(target.type === 'file' && line !== undefined ? { ...target, line } : target);
        })
        .catch((problem: unknown) => { if (current()) context.notify.error(errorMessage(problem)); });
    };
    dom.addEventListener('click', follow, capture);
    dom.addEventListener('keydown', event => { if (event.key === 'Enter') follow(event); }, capture);
    return { destroy: () => events.abort() };
  });
  const imageViewLifecycle = ViewPlugin.define(view => {
    views.add(view);
    return {
      destroy: () => {
        views.delete(view);
        if (!views.size) dispose();
      },
    };
  });
  return {
    extensions: [imageRevision, previewDecorations, followLinks, imageViewLifecycle, markdownPreviewKeys, tableGutter, numberBaselines, EditorView.lineWrapping,
      previewImageSource.of(loadImage), previewWikiSource.of(wikiImage), imageLayout.of([])],
    refresh,
  };
}
