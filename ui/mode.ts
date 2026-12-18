import { indentLess, indentMore } from '@codemirror/commands';
import { indentService, syntaxTree } from '@codemirror/language';
import { Compartment, Prec, RangeSet, RangeValue, StateField, type EditorState, type Extension, type Line, type Range } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap, type Command } from '@codemirror/view';
import { NodeProp, type SyntaxNode, type Tree } from '@lezer/common';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { CodeMirror, Vim, type ActionFn } from '@replit/codemirror-vim';
import { languageForPath, type SyntaxLanguage, type SyntaxLanguages } from '../shared';
import { syntaxLanguage } from './syntax';
import { inserting, viewOf } from './view';

let languages: SyntaxLanguages;
const listeners = new Set<() => void>();

export function subscribeModes(changed: () => void) {
  listeners.add(changed);
  return () => { listeners.delete(changed); };
}

export async function trackModes(context: UiContext) {
  languages = await context.ui.request<SyntaxLanguages>('syntax-languages');
  return context.ui.subscribe<SyntaxLanguages>('syntax-languages', next => {
    languages = next;
    for (const changed of listeners) changed();
  });
}

export function languageOf(path: string) {
  return languageForPath(languages, path);
}

class EmbeddedRegion extends RangeValue {
  startSide = -1;
  endSide = 1;
}
const embeddedRegion = new EmbeddedRegion();
const embeddedNames = new Set(['FencedCode', 'CodeBlock', 'raw_text', 'comment']);
const collectEmbedded = (tree: Tree) => {
  const ranges: Range<EmbeddedRegion>[] = [];
  tree.iterate({ enter(node) {
    if (!embeddedNames.has(node.name)) return;
    ranges.push(embeddedRegion.range(node.from, node.to));
    return false;
  } });
  return RangeSet.of(ranges);
};
const embeddedRegions = StateField.define<RangeSet<EmbeddedRegion> | undefined>({
  create(state) {
    const tree = syntaxTree(state);
    if (tree.length >= state.doc.length) return collectEmbedded(tree);
  },
  update(value, transaction) {
    const tree = syntaxTree(transaction.state);
    if (tree.length < transaction.newDoc.length) return value?.map(transaction.changes);
    return tree === syntaxTree(transaction.startState) ? value : collectEmbedded(tree);
  },
});

function canInsertMarkup(state: EditorState, position: number) {
  const region = state.field(embeddedRegions)?.iter(position);
  return !!region && (!region.value || region.from > position);
}

// The prefix a continuing list/quote line carries; undefined when the line opens no block.
function continuation(line: Line, increment: boolean) {
  const prefix = /^[ \t]*(?:>[ \t]*)*/.exec(line.text)![0];
  const marker = /^(?:(\d{1,9})([.)])|([-+*]))([ \t]+)(?:\[(?:[^\s[\]]| )\]([ \t]+))?/.exec(line.text.slice(prefix.length));
  if (!marker && !prefix.includes('>')) return undefined;
  const content = prefix.length + (marker?.[0].length ?? 0);
  let next = prefix;
  if (marker) {
    const [, number, delimiter, bullet, gap, taskGap] = marker;
    next += (number ? `${Number(number) + (increment ? 1 : 0)}${delimiter}` : bullet) + gap;
    // Obsidian starts the next task unchecked, whatever status the line carried.
    if (taskGap) next += `[ ]${taskGap}`;
  }
  return { prefix, marker, content, next };
}

const markdownKeys = keymap.of([{
  key: 'Enter',
  run(view) {
    const { state } = view;
    const caret = state.selection.main;
    if (state.readOnly || !caret.empty || !canInsertMarkup(state, caret.head)) return false;
    const line = state.doc.lineAt(caret.head);
    const cont = continuation(line, true);
    if (!cont || caret.head < line.from + cont.content) return false;
    if (!line.text.slice(cont.content).trim()) {
      const from = line.from + (cont.marker ? cont.prefix.length : cont.prefix.lastIndexOf('>'));
      view.dispatch({ changes: { from, to: line.to }, selection: { anchor: from }, scrollIntoView: true, userEvent: 'input' });
      return true;
    }
    view.dispatch({ ...state.replaceSelection(`\n${cont.next}`), scrollIntoView: true, userEvent: 'input' });
    return true;
  },
}]);

function indentItem(view: EditorView, indent: Command) {
  if (!inserting(view)) return false;
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  if (!canInsertMarkup(state, line.from) || !continuation(line, false)?.marker) return false;
  return indent(view);
}

// In a list, Tab and Shift-Tab in insert mode move the item's line in and out by one step; anywhere else the keys are
// left alone. It sits above the editor's own Tab binding, which answers first otherwise.
const listIndent = Prec.highest(keymap.of([{
  key: 'Tab',
  run: (view) => indentItem(view, indentMore),
}, {
  key: 'Shift-Tab',
  run: (view) => indentItem(view, indentLess),
}]));

const markdownViews = new Set<EditorView>();
const markdownView = ViewPlugin.define(view => {
  markdownViews.add(view);
  return { destroy: () => { markdownViews.delete(view); } };
});

// Vim's o/O action is not exported for delegation, so mirror its cursor handling and add the Markdown marker.
// actionArgs comes straight from the keymap, so it stays correct through dot, count, and macro replay alike.
Vim.defineAction('newLineAndEnterInsertMode', function (this: { enterInsertMode: ActionFn }, cm, actionArgs, vim) {
  vim.insertMode = true;
  const view = viewOf(cm);
  const markdown = view && markdownViews.has(view) ? view : undefined;
  const after = actionArgs.after!;
  const cursor = cm.getCursor();
  const source = markdown?.state.doc.line(cursor.line + 1);
  const cont = markdown && source && canInsertMarkup(markdown.state, source.from) ? continuation(source, after) : undefined;
  const beforeStart = cursor.line === cm.firstLine() && !after;
  if (cont && beforeStart) {
    cm.replaceRange(`${cont.next}\n`, { line: cm.firstLine(), ch: 0 });
    cm.setCursor(cm.firstLine(), cont.next.length);
  } else if (cont && after) {
    cm.replaceRange(`\n${cont.next}`, { line: cursor.line, ch: cm.getLine(cursor.line).length });
    cm.setCursor(cursor.line + 1, cont.next.length);
  } else if (cont) {
    cm.replaceRange(`${cont.next}\n`, { line: cursor.line, ch: 0 });
    cm.setCursor(cursor.line, cont.next.length);
  } else if (beforeStart) {
    cm.replaceRange('\n', { line: cm.firstLine(), ch: 0 });
    cm.setCursor(cm.firstLine(), 0);
  } else {
    const line = after ? cursor.line : cursor.line - 1;
    cm.setCursor({ line, ch: cm.getLine(line).length });
    CodeMirror.commands.newlineAndIndent(cm);
  }
  this.enterInsertMode(cm, { repeat: actionArgs.repeat }, vim);
});

function editingFor(id: string, { comment, indentAfter }: SyntaxLanguage) {
  const opensBlock = indentAfter && new RegExp(indentAfter, 'i');
  const extra: Extension[] = opensBlock ? [indentService.of((context, pos) => {
    const line = context.lineAt(pos);
    if (!line.from) return;
    const previous = context.lineAt(line.from - 1, -1);
    const beforeComment = typeof comment === 'string' ? previous.text.split(comment, 1)[0] : previous.text;
    const indentation = context.lineIndent(previous.from);
    if (opensBlock.test(beforeComment)) return indentation + context.unit;
    for (let node: SyntaxNode | null = syntaxTree(context.state).resolveInner(pos, -1); node; node = node.parent) {
      if (node.firstChild?.type.prop(NodeProp.closedBy)) return;
    }
    return indentation;
  })] : [];
  if (id === 'html' && opensBlock) extra.push(embeddedRegions, EditorView.inputHandler.of((view, from, to, text) => {
    const { state } = view;
    if (text !== '>' || from !== to || state.readOnly) return false;
    const label = opensBlock.exec(`${state.sliceDoc(state.doc.lineAt(from).from, from)}>`)?.[1];
    if (!label || !canInsertMarkup(state, from)) return false;
    const closing = `</${label}>`;
    if (state.sliceDoc(to, to + closing.length).toLowerCase() === closing.toLowerCase()) return false;
    view.dispatch({ changes: { from, insert: `>${closing}` }, selection: { anchor: from + 1 }, userEvent: 'input.type' });
    return true;
  }));
  if (id === 'markdown') extra.push(embeddedRegions, markdownKeys, markdownView, listIndent);
  return extra;
}

export function modeFor(context: UiContext, path: string, owner?: object): Extension {
  const mode = new Compartment();
  const getMode = () => {
    const id = languageOf(path);
    if (!id) return [];
    const rule = languages[id];
    return [syntaxLanguage(context, id, rule, owner), editingFor(id, rule)];
  };
  return [mode.of(getMode()), ViewPlugin.define(view => ({
    destroy: subscribeModes(() => view.dispatch({ effects: mode.reconfigure(getMode()) })),
  }))];
}
