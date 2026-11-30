import { markdown as markdownLang, markdownLanguage } from '@codemirror/lang-markdown';
import { InlineContext, type InlineParser } from '@lezer/markdown';
import { Compartment, type Extension } from '@codemirror/state';
import { ViewPlugin, type EditorView } from '@codemirror/view';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { SyntaxLanguages } from '../shared';
import { syntaxLanguage } from './syntax';

// CommonMark reads CJK brackets and fullwidth stops as punctuation, which denies a closing ** its right flank when a CJK
// letter follows it, leaving the stars raw. Read those marks as ordinary characters so CJK bold still closes.
const flankPunctuation = (ch: string) => {
  const c = ch.codePointAt(0) ?? 0;
  const cjk = (c >= 0x3000 && c <= 0x303f) || (c >= 0xff00 && c <= 0xffef);
  return !cjk && /[\p{S}\p{P}]/u.test(ch);
};
const cjkEmphasis: InlineParser = {
  name: 'Emphasis',
  parse(cx, next, start) {
    if (next !== 42 && next !== 95) return -1;
    let pos = start + 1;
    while (cx.char(pos) === next) pos++;
    const before = cx.slice(start - 1, start), after = cx.slice(pos, pos + 1);
    const pBefore = flankPunctuation(before), pAfter = flankPunctuation(after);
    const sBefore = /\s|^$/.test(before), sAfter = /\s|^$/.test(after);
    const left = !sAfter && (!pAfter || sBefore || pBefore);
    const right = !sBefore && (!pBefore || sAfter || pAfter);
    const open = left && (next === 42 || !right || pBefore);
    const close = right && (next === 42 || !left || pAfter);
    return cx.addDelimiter(next === 95 ? InlineContext.emphasisUnderscore : InlineContext.emphasisAsterisk, start, pos, open, close);
  },
};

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

export function modeFor(context: UiContext, path: string): Extension {
  const mode = new Compartment();
  const getMode = () => {
    const id = languageOf(path);
    if (id === 'markdown') return markdownLang({ base: markdownLanguage, extensions: { parseInline: [cjkEmphasis] } });
    return id ? syntaxLanguage(context, id, languages[id]) : [];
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
