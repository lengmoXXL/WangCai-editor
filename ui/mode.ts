import { Compartment, type Extension } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { ViewPlugin, keymap, type EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { SyntaxLanguages } from '../shared';
import { syntaxLanguage } from './syntax';

let languages: SyntaxLanguages;
const listeners = new Set<() => void>();

export async function trackModes(context: UiContext) {
  languages = await context.ui.request<SyntaxLanguages>('syntax-languages');
  return context.ui.subscribe<SyntaxLanguages>('syntax-languages', next => {
    languages = next;
    for (const changed of listeners) changed();
  });
}

export function languageOf(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1).toLowerCase();
  const extension = name.slice(name.lastIndexOf('.') + 1);
  const entries = Object.entries(languages);
  return (entries.find(([, rule]) => rule.names.includes(name)) ?? entries.find(([, rule]) => rule.names.includes(extension)))?.[0];
}

const markdownKeys = keymap.of([{
  key: 'Enter',
  run(view) {
    const { state } = view;
    const caret = state.selection.main;
    if (state.readOnly || !caret.empty) return false;
    const line = state.doc.lineAt(caret.head);
    const prefix = /^[ \t]*(?:>[ \t]*)*/.exec(line.text)![0];
    const marker = /^(?:(\d{1,9})([.)])|([-+*]))([ \t]+)(?:\[[ xX]\]([ \t]+))?/.exec(line.text.slice(prefix.length));
    if (!marker && !prefix.includes('>')) return false;
    for (let node: SyntaxNode | null = syntaxTree(state).resolveInner(caret.head, -1); node; node = node.parent) {
      if (node.name === 'FencedCode' || node.name === 'CodeBlock') return false;
    }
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

export function modeFor(context: UiContext, path: string): Extension {
  const mode = new Compartment();
  const getMode = () => {
    const id = languageOf(path);
    if (!id) return [];
    const syntax = syntaxLanguage(context, id, languages[id]);
    return id === 'markdown' ? [syntax, markdownKeys] : syntax;
  };
  return [mode.of(getMode()), ViewPlugin.fromClass(class {
    readonly changed: () => void;
    constructor(view: EditorView) {
      this.changed = () => view.dispatch({ effects: mode.reconfigure(getMode()) });
      listeners.add(this.changed);
    }
    destroy() { listeners.delete(this.changed); }
  })];
}
