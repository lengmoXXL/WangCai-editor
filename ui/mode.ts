import { indentService, syntaxTree } from '@codemirror/language';
import { Compartment, EditorState, RangeSet, RangeValue, StateField, Transaction, type Extension, type Line, type Range } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap } from '@codemirror/view';
import { NodeProp, type SyntaxNode, type Tree } from '@lezer/common';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { CodeMirror, type CodeMirrorV } from '@replit/codemirror-vim';
import { languageForPath, type SyntaxLanguage, type SyntaxLanguages } from '../shared';
import { syntaxLanguage } from './syntax';
import { viewOf } from './view';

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
  const marker = /^(?:(\d{1,9})([.)])|([-+*]))([ \t]+)(?:\[[ xX]\]([ \t]+))?/.exec(line.text.slice(prefix.length));
  if (!marker && !prefix.includes('>')) return undefined;
  const content = prefix.length + (marker?.[0].length ?? 0);
  let next = prefix;
  if (marker) {
    const [, number, delimiter, bullet, gap, taskGap] = marker;
    next += (number ? `${Number(number) + (increment ? 1 : 0)}${delimiter}` : bullet) + gap;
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

const markdownViews = new WeakSet<EditorView>();
const markdownView = ViewPlugin.define(view => {
  markdownViews.add(view);
  return { destroy: () => { markdownViews.delete(view); } };
});

// Vim opens a line with o/O through this command; continue a Markdown list/quote marker there as Enter does.
const nativeNewline = CodeMirror.commands.newlineAndIndent;
CodeMirror.commands.newlineAndIndent = (cm) => {
  const view = viewOf(cm);
  const vim = (cm as CodeMirrorV).state.vim;
  const open = vim?.lastEditActionCommand;
  if (view && markdownViews.has(view) && vim?.insertMode && open?.action === 'newLineAndEnterInsertMode') {
    const after = open.actionArgs?.after ?? true;
    const cursor = cm.getCursor();
    const source = view.state.doc.line((after ? cursor.line : cursor.line + 1) + 1);
    const cont = canInsertMarkup(view.state, source.from) && continuation(source, after);
    if (cont) {
      cm.replaceRange(`\n${cont.next}`, cursor);
      cm.setCursor(cursor.line + 1, cont.next.length);
      return;
    }
  }
  nativeNewline(cm);
};

// O on the first line opens before the document start, where Vim inserts a bare newline at 0 itself and
// then sets the caret to 0, bypassing the command above. Prepend the source line's marker to that newline;
// the caret redirect rides on the selection-only dispatch Vim makes immediately afterwards.
let firstLineMarker = 0;
const openFirstLine = EditorState.transactionFilter.of(tr => {
  if (firstLineMarker) {
    const len = firstLineMarker;
    firstLineMarker = 0;
    return !tr.docChanged && tr.selection?.main.empty && tr.selection.main.head === 0 ? { selection: { anchor: len } } : tr;
  }
  const event = tr.annotation(Transaction.userEvent);
  if (!tr.docChanged || (event !== 'input.type.compose' && event !== 'input.type.compose.start')) return tr;
  let single = false, count = 0;
  tr.changes.iterChanges((from, to, _fromB, _toB, insert) => { count++; single = from === 0 && to === 0 && insert.toString() === '\n'; });
  if (count !== 1 || !single) return tr;
  const source = tr.startState.doc.line(1);
  const cont = canInsertMarkup(tr.startState, source.from) && continuation(source, false);
  if (!cont) return tr;
  firstLineMarker = cont.next.length;
  return { changes: { from: 0, insert: `${cont.next}\n` }, selection: { anchor: cont.next.length }, userEvent: event, scrollIntoView: tr.scrollIntoView };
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
  if (id === 'markdown') extra.push(embeddedRegions, markdownKeys, markdownView, openFirstLine);
  return extra;
}

export function modeFor(context: UiContext, path: string): Extension {
  const mode = new Compartment();
  const getMode = () => {
    const id = languageOf(path);
    if (!id) return [];
    const rule = languages[id];
    return [syntaxLanguage(context, id, rule), editingFor(id, rule)];
  };
  return [mode.of(getMode()), ViewPlugin.define(view => ({
    destroy: subscribeModes(() => view.dispatch({ effects: mode.reconfigure(getMode()) })),
  }))];
}
