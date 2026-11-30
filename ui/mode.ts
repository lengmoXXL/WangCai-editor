import { indentService, syntaxTree } from '@codemirror/language';
import { Compartment, RangeSet, RangeValue, StateField, type EditorState, type Extension, type Range } from '@codemirror/state';
import { EditorView, ViewPlugin, keymap } from '@codemirror/view';
import { NodeProp, type SyntaxNode, type Tree } from '@lezer/common';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import { languageForPath, type SyntaxLanguage, type SyntaxLanguages } from '../shared';
import { syntaxLanguage } from './syntax';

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

const markdownKeys = keymap.of([{
  key: 'Enter',
  run(view) {
    const { state } = view;
    const caret = state.selection.main;
    if (state.readOnly || !caret.empty || !canInsertMarkup(state, caret.head)) return false;
    const line = state.doc.lineAt(caret.head);
    const prefix = /^[ \t]*(?:>[ \t]*)*/.exec(line.text)![0];
    const marker = /^(?:(\d{1,9})([.)])|([-+*]))([ \t]+)(?:\[[ xX]\]([ \t]+))?/.exec(line.text.slice(prefix.length));
    if (!marker && !prefix.includes('>')) return false;
    const content = prefix.length + (marker?.[0].length ?? 0);
    if (caret.head < line.from + content) return false;
    if (!line.text.slice(content).trim()) {
      const from = line.from + (marker ? prefix.length : prefix.lastIndexOf('>'));
      view.dispatch({ changes: { from, to: line.to }, selection: { anchor: from }, scrollIntoView: true, userEvent: 'input' });
      return true;
    }
    let next = prefix;
    if (marker) {
      const [, number, delimiter, bullet, gap, taskGap] = marker;
      next += (number ? `${Number(number) + 1}${delimiter}` : bullet) + gap;
      if (taskGap) next += `[ ]${taskGap}`;
    }
    view.dispatch({ ...state.replaceSelection(`\n${next}`), scrollIntoView: true, userEvent: 'input' });
    return true;
  },
}]);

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
  if (id === 'markdown') extra.push(embeddedRegions, markdownKeys);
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
