import { indentLess, indentMore } from '@codemirror/commands';
import { indentService, indentUnit, language, syntaxTree } from '@codemirror/language';
import { Compartment, Prec, RangeSet, RangeValue, StateField, type EditorState, type Extension, type Line, type Range, type Text } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap, type Command } from '@codemirror/view';
import { NodeProp, type SyntaxNode, type Tree } from '@lezer/common';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { CodeMirror, Vim, type ActionFn } from '@replit/codemirror-vim';
import { closedHtmlBlock, markdownPrefix } from '../markdown-list';
import { languageForPath, type SyntaxLanguage, type SyntaxLanguages } from '../shared';
import { editingPrefix, renumberLists } from './list';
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
  return languages ? languageForPath(languages, path) : undefined;
}

class EmbeddedRegion extends RangeValue {
  startSide = -1;
  endSide = 1;
}
const embeddedRegion = new EmbeddedRegion();
const embeddedNames = new Set(['FencedCode', 'CodeBlock', 'minus_metadata', 'plus_metadata', 'html_block', 'raw_text', 'comment']);
const collectEmbedded = (tree: Tree, doc: Text) => {
  const ranges: Range<EmbeddedRegion>[] = [];
  tree.iterate({ enter(node) {
    if (!embeddedNames.has(node.name)) return;
    // A caret after an explicit HTML closing delimiter can continue its list item.
    const closed = node.name === 'html_block' && closedHtmlBlock(doc.sliceString(node.from, node.to).trimStart());
    ranges.push(embeddedRegion.range(node.from, closed ? node.to - 1 : node.to));
    return false;
  } });
  return RangeSet.of(ranges);
};
const embeddedRegions = StateField.define<RangeSet<EmbeddedRegion> | undefined>({
  create(state) {
    const tree = syntaxTree(state);
    if (tree.length >= state.doc.length) return collectEmbedded(tree, state.doc);
  },
  update(value, transaction) {
    const tree = syntaxTree(transaction.state);
    if (tree.length < transaction.newDoc.length) return value?.map(transaction.changes);
    return tree === syntaxTree(transaction.startState) ? value : collectEmbedded(tree, transaction.newDoc);
  },
});

function canInsertMarkup(state: EditorState, position: number) {
  const region = state.field(embeddedRegions)?.iter(position);
  return !!region && (!region.value || region.from > position);
}

// The prefix a continuing list/quote line carries; undefined when the line opens no block.
function continuation(state: EditorState, line: Line, position: number) {
  const { prefix, quote, marker } = editingPrefix(state, line, canInsertMarkup);
  if ((!marker && !quote) || !canInsertMarkup(state, position)) return;
  let content = prefix.length + (marker?.width ?? 0);
  let next = line.text.slice(0, content);
  if (marker) {
    if (!marker.gap) next += ' ';
    // Obsidian starts the next task unchecked, whatever status the line carried.
    const task = /^\[(?:[^\s[\]]| )\]([ \t]+|$)/.exec(line.text.slice(content));
    if (task) {
      next += `[ ]${task[1] || ' '}`;
      content += task[0].length;
    }
  }
  return { prefix, marker, content, next };
}

const markdownKeys = keymap.of([{
  key: 'Enter',
  run(view) {
    const { state } = view;
    const caret = state.selection.main;
    if (!inserting(view) || state.readOnly || !caret.empty) return false;
    const line = state.doc.lineAt(caret.head);
    const cont = continuation(state, line, caret.head);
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
  if (!inserting(view) || view.state.readOnly) return false;
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const { prefix, quote, spaces, marker } = editingPrefix(state, line, canInsertMarkup);
  if (!marker || !canInsertMarkup(state, line.from + prefix.length)) return false;
  if (!quote) return indent(view);
  const from = line.from + quote.length;
  const unit = state.facet(indentUnit);
  if (indent === indentMore) {
    // In a compact quote (>1.) the first space we add will belong to the quote.
    const insert = quote.endsWith('>') ? ' ' + unit : unit;
    view.dispatch({ changes: { from, insert }, userEvent: 'input.indent' });
  } else {
    const compact = spaces === unit && quote.endsWith('> ') && line.number > 1 &&
      markdownPrefix(state.doc.line(line.number - 1).text).quote === quote.trimEnd();
    const changes = { from: compact ? from - 1 : from, to: from + Math.min(spaces.length, unit.length) };
    view.dispatch({ changes, userEvent: 'input.indent' });
  }
  return true;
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

// Vim's o/O action is not exported for delegation, so mirror its cursor handling and add the Markdown marker.
// actionArgs comes straight from the keymap, so it stays correct through dot, count, and macro replay alike.
Vim.defineAction('newLineAndEnterInsertMode', function (this: { enterInsertMode: ActionFn }, cm, actionArgs, vim) {
  vim.insertMode = true;
  const state = viewOf(cm)?.state;
  const after = actionArgs.after!;
  const cursor = cm.getCursor();
  const source = state?.facet(language)?.name === 'markdown' ? state.doc.line(cursor.line + 1) : undefined;
  const cont = state && source && continuation(state, source, after ? source.to : source.from);
  const beforeStart = cursor.line === cm.firstLine() && !after;
  if (cont) {
    if (after) cm.replaceRange(`\n${cont.next}`, { line: cursor.line, ch: cm.getLine(cursor.line).length });
    else cm.replaceRange(`${cont.next}\n`, { line: cursor.line, ch: 0 });
    const line = after ? cursor.line + 1 : cursor.line;
    cm.setCursor(line, cm.getLine(line).length);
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
  if (id === 'markdown') extra.push(embeddedRegions, markdownKeys, listIndent, renumberLists(canInsertMarkup));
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
