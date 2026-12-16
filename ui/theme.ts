import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import type { Theme } from '@lengmoxxl/sdk';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { Settings } from '../shared';
import { languageOf } from './mode';

let currentTheme: Theme;
export function trackTheme(context: UiContext) {
  currentTheme = context.host.config.theme;
  return context.global.subscribe<Theme>('theme', next => { currentTheme = next; });
}

export function editorTheme({ font, fontSizes }: Settings, path: string, theme = currentTheme) {
  const language = languageOf(path) ?? '';
  const configured = fontSizes?.[language];
  const markdown = language === 'markdown' && typeof configured === 'object' ? configured : undefined;
  const size = typeof configured === 'number' ? configured : markdown?.size ?? font.size;
  const codeSize = markdown?.codeSize;
  const dark = getComputedStyle(document.documentElement).colorScheme !== 'light';
  const lineHeight = (fontSize: number) => {
    const height = font.lineHeight ? Math.round(fontSize * font.lineHeight) : 0;
    return height ? `${height}px` : null;
  };
  const shell = EditorView.theme({
    '&': { height: '100%', color: theme.foreground, backgroundColor: theme.background, fontSize: `${size}px` },
    // The scrollbar's own space is kept whether or not the document is long enough to scroll, so the text does not
    // change width when it starts to.
    '.cm-scroller': { fontFamily: font.family, lineHeight: lineHeight(size), scrollbarGutter: 'stable' },
    ...(codeSize !== undefined && {
      '.cm-md-codeblock, .cm-md-codeblock-source': { fontSize: `${codeSize}px`, lineHeight: lineHeight(codeSize) },
    }),
    // These selectors must outrank the Vim and CodeMirror base themes.
    '&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': { backgroundColor: theme.selection },
    '&.cm-editor.cm-focused .cm-fat-cursor': { backgroundColor: theme.cursor },
    // Unfocused, Vim draws the cursor as an outline around a transparent letter, and that pair hides the character it
    // rests on. A dim block keeps the character whole and still says where the cursor is.
    '&.cm-editor:not(.cm-focused) .cm-fat-cursor': {
      backgroundColor: `color-mix(in srgb, ${theme.cursor} 40%, transparent)`,
      outline: 'none',
    },
    // The numbers are read at the size of the code, which is what the line beside a code line is set in.
    '.cm-gutters': { backgroundColor: theme.background, color: theme.muted, border: 'none', fontSize: `${codeSize ?? size}px` },
    // The base theme sizes the numbers by a hidden element holding the file's largest round line number, which makes a
    // short file's gutter narrower than a long one's, and pads them unevenly. The same 18px on either side of that
    // column leaves the blank equal on both sides of the numbers that fill it.
    '&.cm-editor .cm-lineNumbers .cm-gutterElement': { padding: '0 18px' },
    // Paint below the selection layer so the active line cannot cover selected text.
    '.cm-activeLine': { position: 'relative', backgroundColor: 'transparent' },
    // CodeMirror places the selection layer at z-index -2.
    '.cm-activeLine::before': { content: '""', position: 'absolute', inset: '0', zIndex: '-10', backgroundColor: theme.overlay },
    // The selection already highlights the active line.
    '&:has(.cm-selectionBackground) .cm-activeLine::before': { backgroundColor: 'transparent' },
    '.cm-scroller::-webkit-scrollbar': { width: '10px', height: '10px' },
    '.cm-scroller::-webkit-scrollbar-thumb': { backgroundColor: theme.muted, borderRadius: '5px' },
    '.cm-scroller::-webkit-scrollbar-thumb:hover': { backgroundColor: theme.foreground },
    '.cm-scroller::-webkit-scrollbar-corner': { backgroundColor: 'transparent' },
  }, { dark });
  const tokens = HighlightStyle.define([
    { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment], color: theme.muted },
    { tag: [tags.string, tags.special(tags.string), tags.regexp], color: theme.green },
    { tag: [tags.number, tags.bool, tags.null], color: theme.yellow },
    { tag: tags.inserted, color: theme.green },
    { tag: tags.deleted, color: theme.red },
    { tag: tags.changed, color: theme.yellow },
    // The task marker "[ ]" is an atom.
    { tag: tags.atom, color: 'var(--list-marker)' },
    { tag: [tags.keyword, tags.modifier, tags.operatorKeyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: theme.magenta },
    { tag: [tags.typeName, tags.className, tags.namespace, tags.tagName], color: theme.cyan },
    { tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.macroName], color: theme.blue },
    { tag: [tags.constant(tags.variableName), tags.standard(tags.variableName), tags.self], color: theme.brightMagenta },
    { tag: tags.heading, color: theme.blue, fontWeight: '600' },
    { tag: tags.strong, fontWeight: '600' },
    { tag: tags.emphasis, fontStyle: 'italic' },
    { tag: [tags.link, tags.url], color: theme.cyan, textDecoration: 'underline' },
  ]);
  return [shell, syntaxHighlighting(tokens)];
}
