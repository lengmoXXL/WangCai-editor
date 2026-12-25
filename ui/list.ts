import { syntaxTree } from '@codemirror/language';
import { EditorState, MapMode, type ChangeSpec, type Line, type Text } from '@codemirror/state';
import { breaksParagraph, listLines, markdownPrefix } from '../markdown-list';

type CanInsert = (state: EditorState, pos: number) => boolean;
type NumberedItem = { from: number; digits: string; depth: number };

function listRange(state: EditorState, first: number, last: number, canInsert: CanInsert) {
  // Keep embedded blocks whole so a closing fence cannot become an opening one.
  // Even unindented prose can continue a list paragraph until a blank line.
  const inBlock = (number: number) => {
    const { text, to } = state.doc.line(number);
    if (!text || /^[ \t>]/.test(text) || markdownPrefix(text).marker || !canInsert(state, to)) return true;
    return number > 1 && !!state.doc.line(number - 1).text.trim() && !breaksParagraph(text);
  };
  while (first > 1 && inBlock(first - 1)) first--;
  // The opening line tells us whether a number like "2024." belongs to prose.
  if (first > 1 && !breaksParagraph(state.doc.line(first - 1).text)) first--;
  while (last < state.doc.lines && inBlock(last + 1)) last++;
  return { first, last };
}

function scan(doc: Text, first: number, last: number) {
  const start = doc.line(first).from;
  const lines = doc.sliceString(start, doc.line(last).to).split('\n');
  return listLines(lines, start);
}

export function editingPrefix(state: EditorState, line: Line, canInsert: CanInsert) {
  const parsed = markdownPrefix(line.text);
  if (!parsed.marker) return parsed;
  const at = line.from + parsed.prefix.length;
  const tree = syntaxTree(state);
  if (tree.length === state.doc.length) {
    if (tree.resolve(at, 1).name === 'ListMark') return parsed;
  } else {
    const { first } = listRange(state, line.number, line.number, canInsert);
    for (const { from, item } of scan(state.doc, first, line.number)) {
      if (item && from === at) return parsed;
    }
  }
  return { ...parsed, marker: undefined };
}

function orderedLists(doc: Text, first: number, last: number) {
  const groups = new Map<number, NumberedItem[]>();
  for (const { from, item } of scan(doc, first, last)) {
    if (!item?.digits) continue;
    if (item.first === from) groups.set(from, []);
    groups.get(item.first)!.push({ from, digits: item.digits, depth: item.depth });
  }
  return groups.values();
}

// The syntax worker may still be parsing the previous keystroke. Match surviving markers by
// their delimiter so even rapid edits and their renumbering form one undoable transaction.
export const renumberLists = (canInsert: CanInsert) => EditorState.transactionFilter.of(tr => {
  if (!tr.docChanged || !(tr.isUserEvent('input') || tr.isUserEvent('delete') || tr.isUserEvent('move'))) return tr;
  const before = tr.startState.doc, after = tr.newDoc;
  let first = before.lines, last = 0;
  tr.changes.iterChangedRanges((from, to, start, end) => {
    const old = before.lineAt(from), line = after.lineAt(start);
    if (to <= old.to) {
      const a = markdownPrefix(old.text);
      if (end <= line.to) {
        const b = markdownPrefix(line.text);
        if (!a.marker && !b.marker) {
          // Removing the paragraph between two lists joins them, even without removing a newline.
          const oldBlank = !old.text.trim();
          const newBlank = !line.text.trim();
          if (oldBlank === newBlank) return;
        } else if (a.marker && b.marker && a.prefix === b.prefix && a.marker.digits === b.marker.digits &&
          a.marker.delimiter === b.marker.delimiter && a.marker.interrupts === b.marker.interrupts) return;
      } else if (!a.marker) {
        const lines = after.sliceString(line.from, after.lineAt(end).to).split('\n');
        if (!lines.some(text => markdownPrefix(text).marker)) return;
      }
    }
    if (!canInsert(tr.startState, from)) return;
    first = Math.min(first, old.number);
    last = before.lineAt(to).number;
  });
  if (!last) return tr;
  ({ first, last } = listRange(tr.startState, first, last, canInsert));

  const previous = new Map<number, { list: NumberedItem[]; item: NumberedItem }>();
  for (const list of orderedLists(before, first, last)) {
    for (const item of list) {
      const at = tr.changes.mapPos(item.from + item.digits.length, 1, MapMode.TrackAfter);
      if (at !== null) previous.set(at, { list, item });
    }
  }
  const changes: ChangeSpec[] = [];
  const retained = new Set<NumberedItem[]>();
  for (const list of orderedLists(after, first, last + after.lines - before.lines)) {
    const old = list.map(item => previous.get(item.from + item.digits.length));
    const original = old[0]?.list;
    if (original?.length === list.length && list.every((item, i) =>
      old[i]?.item === original[i] && item.digits === original[i].digits && item.depth === original[i].depth)) continue;

    // Only the first surviving part of a split list inherits its original starting number.
    const sameLevel = old.find(entry => entry?.item.depth === list[0].depth)?.list;
    let start = list[0].digits;
    if (old[0] && !sameLevel) start = '1';
    if (sameLevel) {
      if (old[0] && old[0].item !== sameLevel[0] && !retained.has(sameLevel)) start = sameLevel[0].digits;
      retained.add(sameLevel);
    }
    let number = Number(start);
    for (const { from, digits } of list) {
      const insert = String(number++).padStart(start.startsWith('0') ? start.length : 1, '0');
      if (insert.length > 9) break;
      if (digits !== insert) changes.push({ from, to: from + digits.length, insert });
    }
  }
  return changes.length ? [tr, { changes, sequential: true }] : tr;
});
