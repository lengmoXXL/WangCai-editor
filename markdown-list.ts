export const tabWidth = 4;
export function columnAt(text: string, end: number, column = 0) {
  for (let i = 0; i < end; i++) column += text[i] === '\t' ? tabWidth - column % tabWidth : 1;
  return column;
}

// A leading --- followed by prose is a rule, even if another --- occurs later.
export function startsProperties(secondLine: string) {
  return secondLine.includes(':') || secondLine.trim() === '---';
}

const rule = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const referenceDefinition = /^\[(?:\\.|[^\\\[\]])+\]:[ \t]*(?:<[^>]*>|\S+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;
const heading = /^(?:#{1,6}(?:\s|$)|=+[ \t]*$|-+[ \t]*$)/;
export function breaksParagraph(text: string) {
  return heading.test(text) || rule.test(text) || !!literalEnd(text, true);
}

function listMarker(body: string) {
  const match = /^(?:(\d{1,9})([.)])|([-+*]))([ \t]+|$)/.exec(body);
  if (!match || rule.test(body)) return;
  const digits = match[1] ?? '', width = match[0].length;
  const interrupts = digits.length <= 1 && width < body.length;
  return { digits, delimiter: match[2] ?? match[3], gap: match[4], width, interrupts };
}

// A quote consumes at most one space after each >. Further spaces indent the list inside it.
export function markdownPrefix(text: string) {
  const [prefix, quote, spaces] = /^((?:[ \t]*>[ \t]?)*)([ \t]*)/.exec(text)!;
  return { prefix, quote, spaces, marker: listMarker(text.slice(prefix.length)) };
}

// Block tags can share their opening line with text. Other tags must stand alone.
const blockTags = new Set(('address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt ' +
  'fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem ' +
  'nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul').split(' '));

function literalEnd(text: string, paragraph: boolean) {
  const fence = /^(`{3,}|~{3,})/.exec(text)?.[0];
  if (fence?.startsWith('`') && text.includes('`', fence.length)) return;
  if (fence) return new RegExp('^' + fence + '+[ \\t]*$');
  if (!text.startsWith('<')) return;
  const raw = /^<(pre|script|style|textarea)(?:\s|>|$)/i.exec(text);
  if (raw) return new RegExp('</' + raw[1] + '>', 'i');
  if (text.startsWith('<!--')) return /-->/;
  if (text.startsWith('<?')) return /\?>/;
  if (text.startsWith('<![CDATA[')) return /\]\]>/;
  if (/^<![a-z]/i.test(text)) return />/;
  const tag = /^<\/?([a-z][\w-]*)(?=\s|\/?>|$)/i.exec(text);
  if (!tag) return;
  if (blockTags.has(tag[1].toLowerCase())) return /^$/;
  if (!paragraph && /^(?:[^<>"']|"[^"]*"|'[^']*')*>[ \t]*$/.test(text.slice(tag[0].length))) return /^$/;
}

export function closedHtmlBlock(text: string, end = literalEnd(text, false)) {
  return text.startsWith('<') && end?.test(text);
}

type Level = { indent: number; content: number; padding: number; delimiter: string; first: number };
type Container = { levels: Level[]; paragraph: boolean; end?: RegExp };

// A two-space step can be narrower than the parent's marker. Keep the source indentation
// for identifying siblings and the missing columns for parsing their contents.
export function* listLines(lines: string[], offset = 0) {
  const quotes: Container[] = [];
  const metadataFence = lines[0].trimEnd();
  const metadataEnd = !offset && (metadataFence === '+++' || (metadataFence === '---' && startsProperties(lines[1] ?? '')))
    ? lines.findIndex((line, i) => i > 0 && line.trimEnd() === metadataFence) : -1;
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i];
    const start = offset;
    offset += text.length + 1;
    if (i <= metadataEnd) continue;

    let at = 0, column = 0, prefix = '', depth = 0, inlineIndent = 0;
    for (;;) {
      const block: Container = quotes[depth] ??= { levels: [], paragraph: false };
      const levels = block.levels;
      const spaces = /^[ \t]*/.exec(text.slice(at))![0];
      const indent = inlineIndent || columnAt(spaces, spaces.length, column) - column;
      at += spaces.length;
      const body = text.slice(at);
      const from = start + at;
      if (body && levels.length && indent < levels.at(-1)!.indent + 2) block.end = undefined;
      let marker = block.end ? undefined : listMarker(body);
      // A multi-digit or empty marker cannot interrupt ordinary prose. Inside a list
      // the parser can separate a nested marker from the parent's paragraph.
      if (marker && block.paragraph && !levels.length && !marker.interrupts) marker = undefined;
      const quote = !block.end && body.startsWith('>');
      // A wrapped paragraph may omit any of its quote markers and list indentation.
      const indented = indent >= (levels.at(-1)?.content ?? 0) + 4;
      const lazy = body && quotes.at(-1)!.paragraph && (indented || (!marker && !quote && !breaksParagraph(body)));
      if (lazy && quotes.length > depth + 1) break;
      let sibling;
      if (body && !lazy) {
        while (levels.length && levels.at(-1)!.indent + 2 > indent) sibling = levels.pop();
        if (sibling) quotes.length = depth + 1;
      }
      const parent = levels.at(-1);
      const content = parent?.content ?? 0;
      const padding = (parent?.padding ?? 0) + Math.max(0, content - indent);
      const extra = inlineIndent ? 0 : padding;
      if (quote && !indented) {
        block.paragraph = false;
        if (extra) yield { from, padding: extra };
        const width = body[1] === ' ' || body[1] === '\t' ? 2 : 1;
        prefix += spaces + ' '.repeat(extra) + body.slice(0, width);
        column = columnAt(body, width, column + indent + padding);
        at += width;
        depth++;
        inlineIndent = 0;
        continue;
      }
      quotes.length = depth + 1;
      if (!body || block.end || indented) {
        if (block.end?.test(body)) block.end = undefined;
        if (!body) block.paragraph = false;
        if (body && extra) yield { from, padding: extra };
        break;
      }

      const rest = body.slice(marker?.width ?? 0);
      const paragraph = block.paragraph;
      if (marker) {
        const { digits, delimiter, gap, interrupts } = marker;
        const markerEnd = indent + digits.length + 1;
        const gapStart = column + markerEnd + padding;
        const width = columnAt(gap, gap.length, gapStart) - gapStart;
        const first = sibling?.delimiter === delimiter ? sibling.first : from;
        const next = markerEnd + (width >= 1 && width <= 4 ? width : 1);
        levels.push({ indent, content: next, padding, delimiter, first });
        yield { from, padding: extra, item: { first, digits, depth: levels.length - 1, prefix: prefix + spaces, interrupts, paragraph } };
        block.paragraph = false;
        // Beyond the marker's separator, four more spaces make the rest indented code.
        if (width > 4) break;
        // An item can open further containers on its own line, as in "- > ~~~".
        if (rest.startsWith('>') || listMarker(rest)) {
          inlineIndent = next;
          at += marker.width;
          continue;
        }
      } else if (extra) yield { from, padding: extra };

      const end = literalEnd(rest, block.paragraph);
      const definition = !block.paragraph && referenceDefinition.test(rest);
      block.paragraph = !!rest && !end && !heading.test(rest) && !rule.test(rest) && !definition;
      if (end && !closedHtmlBlock(rest, end)) block.end = end;
      break;
    }
  }
}
