import type { Node } from 'web-tree-sitter';
import type { SyntaxToken } from '../shared';

type Inline = (source: string, read: (root: Node, captures: Map<number, string>) => SyntaxToken[]) => SyntaxToken[];
type Code = (name: string, source: string, offset: number) => Promise<SyntaxToken | undefined>;

const repeatingDelimiter = /^`+|^~+/;
const inlineStyles: Record<string, { name: string; marker: string; capture: string; width: number | RegExp }> = {
  code_span: { name: 'InlineCode', marker: 'CodeMark', capture: 'text.literal', width: repeatingDelimiter },
  emphasis: { name: 'Emphasis', marker: 'EmphasisMark', capture: 'text.emphasis', width: 1 },
  strong_emphasis: { name: 'StrongEmphasis', marker: 'EmphasisMark', capture: 'text.strong', width: 2 },
  strikethrough: { name: 'Strikethrough', marker: 'StrikethroughMark', capture: 'text.strike', width: repeatingDelimiter },
};
const inlineLinks = new Set(['inline_link', 'collapsed_reference_link', 'full_reference_link', 'shortcut_link', 'image']);

function inlineTokens(root: Node, offset: number, captures: Map<number, string>) {
  const text = root.text;
  const withUrls = (from: number, to: number): SyntaxToken[] => [...text.slice(from, to).matchAll(/\b(?:https?:\/\/|www\.)[^\s<>`]+/gi)].map(match => {
    const url = match[0].replace(/[,.!?;:'"\]]+$/, '');
    let excess = (url.match(/\)/g)?.length ?? 0) - (url.match(/\(/g)?.length ?? 0);
    let end = url.length;
    while (excess-- > 0 && url[end - 1] === ')') end--;
    return { name: 'URL', from: offset + from + match.index, to: offset + from + match.index + end, capture: 'text.uri' };
  });
  const contentTokens = (node: Node, from: number, to: number): SyntaxToken[] => {
    const children: SyntaxToken[] = [];
    let end = from;
    for (const child of node.namedChildren) {
      if (child.startIndex < from || child.endIndex > to) continue;
      children.push(...withUrls(end, child.startIndex), ...convert(child));
      end = child.endIndex;
    }
    children.push(...withUrls(end, to));
    return children;
  };
  const convert = (node: Node): SyntaxToken[] => {
    const from = offset + node.startIndex, to = offset + node.endIndex;
    const style = inlineStyles[node.type];
    if (style) {
      const { name, marker, capture } = style;
      const width = typeof style.width === 'number' ? style.width : style.width.exec(node.text)?.[0].length ?? 1;
      // The inline grammar represents a double tilde as two nested strikethroughs.
      const content = node.type === 'strikethrough' && width === 2
        ? node.namedChildren.find(child => child.type === 'strikethrough') ?? node : node;
      const inner = node.type === 'code_span' ? [] : contentTokens(content, node.startIndex + width, node.endIndex - width);
      return [{ name, from, to, capture: captures.get(node.id) ?? capture, children: [
        { name: marker, from, to: from + width }, ...inner, { name: marker, from: to - width, to },
      ] }];
    }
    if (inlineLinks.has(node.type)) {
      let brackets = 0;
      const children = node.children.flatMap(child => {
        const from = offset + child.startIndex, to = offset + child.endIndex;
        if (child.type === '(' || (['[', ']'].includes(child.type) && brackets++ < 2)) return [{ name: 'LinkMark', from, to }];
        if (child.type === 'link_text') return contentTokens(child, child.startIndex, child.endIndex);
        if (child.type === 'link_label') return [{ name: 'LinkLabel', from, to }];
        if (child.type === 'link_destination') return [{ name: 'URL', from, to, capture: 'text.uri' }];
        return [];
      });
      return [{ name: node.type === 'image' ? 'Image' : 'Link', from, to, capture: 'text.reference', children }];
    }
    if (node.type === 'uri_autolink' || node.type === 'email_autolink') return [{ name: 'Autolink', from, to, capture: 'text.uri', children: [
      { name: 'LinkMark', from, to: from + 1 }, { name: 'URL', from: from + 1, to: to - 1 }, { name: 'LinkMark', from: to - 1, to },
    ] }];
    return [];
  };
  return contentTokens(root, 0, text.length);
}

const blockNames: Record<string, string> = {
  block_quote: 'Blockquote', document: 'Document',
  fenced_code_block_delimiter: 'CodeMark', indented_code_block: 'CodeBlock', info_string: 'CodeInfo',
  link_destination: 'URL', link_label: 'LinkLabel', link_reference_definition: 'LinkReference', list_item: 'ListItem',
  pipe_table_cell: 'TableCell', pipe_table_delimiter_row: 'TableDelimiter',
  pipe_table_header: 'TableHeader', pipe_table_row: 'TableRow', thematic_break: 'HorizontalRule',
};

export function markdownTree(source: string, root: Node, captures: Map<number, string>, inline: Inline, code: Code) {
  const pending: Promise<void>[] = [];
  const textWithoutPrefixes = (node: Node, to: number) => {
    let at = node.startIndex, text = '';
    for (const next of node.namedChildren) {
      if (next.type !== 'block_continuation' || next.startIndex >= to) continue;
      text += source.slice(at, next.startIndex) + ' '.repeat(Math.min(next.endIndex, to) - next.startIndex);
      at = next.endIndex;
    }
    return text + source.slice(at, to);
  };
  const inlineAt = (text: string, from: number) => inline(text, (root, captures) => inlineTokens(root, from, captures));
  // A list item's first content is the paragraph that starts where its marker ends.
  const startsListItem = (node: Node) => {
    const item = node.parent?.parent;
    const marker = item?.type === 'list_item' ? item.firstNamedChild : undefined;
    return marker?.type.startsWith('list_marker_') === true && node.startIndex === marker.endIndex;
  };
  const block = (node: Node): SyntaxToken[] => {
    const { type, startIndex: from } = node;
    const end = Math.min(source.length, node.endIndex);
    const to = source.slice(from, end).trimEnd().length + from;
    if (type === 'block_quote_marker' || type === 'block_continuation') {
      return [...source.slice(from, end).matchAll(/>/g)].map(match => ({ name: 'QuoteMark', from: from + match.index, to: from + match.index + 1 }));
    }
    if (type === 'inline' || type === 'pipe_table_cell') {
      const text = textWithoutPrefixes(node, to);
      // Obsidian marks a task with any single character between the brackets; the grammar only knows [ ] and [x] with
      // text after them, so the rest are read off the start of a list item's first paragraph.
      const status = type === 'inline' && startsListItem(node) ? /^\[([^\s[\]]| )\](?=\s|$)/.exec(text)?.[1] : undefined;
      const after = status === undefined ? from : from + 3;
      const children = inlineAt(text.slice(after - from), after);
      for (const prefix of node.namedChildren.filter(child => child.type === 'block_continuation').flatMap(block)) {
        const next = children.findIndex(child => child.to > prefix.from);
        if (next < 0) children.push(prefix);
        else if (children[next].from >= prefix.to) children.splice(next, 0, prefix);
      }
      const content = { name: blockNames[type] ?? 'Inline', from: after, to, capture: captures.get(node.id), children };
      if (status === undefined) return [content];
      return [{ name: 'Task', from, to: after, children: [{ name: 'TaskMarker', from, to: after, capture: 'text.task' }] }, content];
    }
    if (type.startsWith('list_marker_')) return [{ name: 'ListMark', from, to }];
    if (type.startsWith('task_list_marker_')) return [{ name: 'Task', from, to, children: [{ name: 'TaskMarker', from, to, capture: 'text.task' }] }];
    if (type.startsWith('atx_h') && type.endsWith('_marker')) return [{ name: 'HeaderMark', from, to, capture: 'text.title' }];
    if (type === 'pipe_table') {
      const rows = node.namedChildren;
      const stop = rows.findIndex(row => row.type === 'pipe_table_row' && !row.children.some(child => child.type === '|'));
      if (stop < 0) return [{ name: 'Table', from, to, children: rows.flatMap(block) }];
      const children = rows.slice(0, stop).flatMap(block);
      const rest = rows.slice(stop).map(row => ({ name: 'Inline', from: row.startIndex, to: row.endIndex,
        children: inlineAt(row.text, row.startIndex),
      }));
      return [{ name: 'Table', from, to: children[children.length - 1].to, children }, ...rest];
    }
    if (type === 'fenced_code_block') {
      const [opening, closing] = node.namedChildren.filter(child => child.type === 'fenced_code_block_delimiter');
      const info = node.namedChildren.find(child => child.type === 'info_string');
      const content = node.namedChildren.find(child => child.type === 'code_fence_content');
      const children = [...block(opening), ...(info ? block(info) : [])];
      if (content) {
        const contentEnd = Math.min(content.endIndex, closing?.startIndex ?? to);
        const part: SyntaxToken = { name: 'CodeText', from: content.startIndex, to: contentEnd };
        children.push(part);
        const language = info?.firstNamedChild?.text;
        if (language) pending.push(code(language, textWithoutPrefixes(content, contentEnd), part.from).then(token => {
          if (token) part.children = [token];
        }));
      }
      let fenceEnd = to;
      if (closing) {
        children.push(...block(closing));
      } else {
        fenceEnd = end;
        if (source[end - 1] === '\n') {
          let container = end === source.length ? node.parent : null;
          while (container?.type === 'section') container = container.parent;
          // Only a document-level open fence can include the implicit line at EOF.
          if (container?.type !== 'document') fenceEnd -= 1;
        }
      }
      return [{ name: 'FencedCode', from, to: fenceEnd, children }];
    }
    const children = node.namedChildren.flatMap(block);
    if (type === 'section') return children;
    const atx = /^atx_h([1-6])_marker$/.exec(node.firstNamedChild?.type ?? '')?.[1];
    const setext = /^setext_h([12])_underline$/.exec(node.lastNamedChild?.type ?? '')?.[1];
    let name = blockNames[type] ?? type;
    if (atx) name = `ATXHeading${atx}`;
    else if (setext) name = `SetextHeading${setext}`;
    else if (type === 'list') {
      const ordered = ['list_marker_dot', 'list_marker_parenthesis'].includes(node.firstNamedChild?.firstNamedChild?.type ?? '');
      name = ordered ? 'OrderedList' : 'BulletList';
    }
    const capture = atx || setext ? 'text.title' : captures.get(node.id);
    // Viewport traversal can reach a fence's trailing blank lines only if its enclosing list or quote covers them.
    const token = { name, from, to: type === 'document' ? source.length : Math.max(to, children.at(-1)?.to ?? to), capture, children };
    // A task marker read off a paragraph's inline stands beside the paragraph, where the grammar puts its own.
    const [task, ...rest] = children;
    if (task?.name !== 'Task') return [token];
    return [task, { ...token, from: task.to, children: rest }];
  };
  const tree = block(root)[0];
  return Promise.all(pending).then(() => tree);
}
