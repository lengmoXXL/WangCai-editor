import { Language, ParseContext, defineLanguageFacet, languageDataProp } from '@codemirror/language';
import type { Text } from '@codemirror/state';
import { NodeProp, NodeType, Parser, Tree, type Input, type NodePropSource, type TreeFragment } from '@lezer/common';
import { styleTags, tags, type Tag } from '@lezer/highlight';
import type { UiContext } from '@lengmoxxl/sdk/channel';
import type { SyntaxLanguage, SyntaxToken } from '../shared';

const tokenTags: Record<string, Tag> = {
  attribute: tags.propertyName,
  boolean: tags.bool,
  comment: tags.comment,
  constant: tags.constant(tags.variableName),
  'constant.builtin': tags.standard(tags.variableName),
  constructor: tags.className,
  'diff.delta': tags.changed,
  'diff.minus': tags.deleted,
  'diff.plus': tags.inserted,
  embedded: tags.string,
  escape: tags.special(tags.string),
  function: tags.function(tags.variableName),
  keyword: tags.keyword,
  label: tags.labelName,
  method: tags.function(tags.propertyName),
  module: tags.namespace,
  namespace: tags.namespace,
  number: tags.number,
  operator: tags.operator,
  property: tags.propertyName,
  punctuation: tags.punctuation,
  string: tags.string,
  'string.regex': tags.regexp,
  tag: tags.tagName,
  'text.emphasis': tags.emphasis,
  'text.reference': tags.link,
  'text.strong': tags.strong,
  'text.task': tags.atom,
  'text.title': tags.heading,
  'text.uri': tags.url,
  type: tags.typeName,
  variable: tags.variableName,
  'variable.builtin': tags.standard(tags.variableName),
};

const closes: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const opens: Record<string, string> = { ')': '(', ']': '[', '}': '{' };

// A language instance is rebuilt each time a file is shown, so its cache lives on the file's buffer. Only the converted
// tree is reused; the root is rebuilt with the current language's data facet.
type CachedTree = { rule: SyntaxLanguage; id: string; source: string; tree: Tree; from: number };
const caches = new WeakMap<object, CachedTree>();
const recall = (owner: object | undefined, rule: SyntaxLanguage, id: string, source: string) => {
  if (!owner) return;
  const hit = caches.get(owner);
  return hit && hit.rule === rule && hit.id === id && hit.source === source ? hit : undefined;
};
const remember = (owner: object | undefined, rule: SyntaxLanguage, id: string, source: string, tree: Tree, from: number) => {
  if (owner) caches.set(owner, { rule, id, source, tree, from });
};

export function syntaxLanguage(context: UiContext, id: string, rule: SyntaxLanguage, owner?: object) {
  const { comment } = rule;
  const data = defineLanguageFacet(comment === undefined ? {} : {
    commentTokens: typeof comment === 'string' ? { line: comment } : { block: { open: comment[0], close: comment[1] } },
  });
  const top = NodeType.define({ id: 1, name: 'Document', top: true, props: [[languageDataProp, data]] });
  const incomplete = new Tree(top, [], [], 0);
  const types = new Map<string, NodeType>();
  const convert = ({ name, from, to, capture, children = [] }: SyntaxToken): Tree => {
    const key = `${name}\0${capture ?? ''}`;
    let type = types.get(key);
    if (!type) {
      const props: (NodePropSource | [NodeProp<unknown>, unknown])[] = [];
      const tag = capture && (tokenTags[capture] ?? tokenTags[capture.split('.')[0]]);
      // Lezer splits styleTags selectors on spaces before reading quoted node names.
      if (tag && !name.includes(' ')) props.push(styleTags({ [`${JSON.stringify(name)}/...`]: tag }));
      if (name === 'CodeText') props.push(styleTags({ 'CodeText!': tags.content }));
      if (Object.hasOwn(closes, name)) props.push([NodeProp.closedBy, [closes[name]]]);
      if (Object.hasOwn(opens, name)) props.push([NodeProp.openedBy, [opens[name]]]);
      type = NodeType.define({ name, id: types.size + 2, props });
      types.set(key, type);
    }
    return new Tree(type, children.map(convert), children.map(child => child.from - from), to - from);
  };

  type Document = { text: Text; pending: Promise<void>; finish: () => void; tree?: Tree };
  const documents = new WeakMap<Text, Document>();
  let queued: Document | undefined;
  let parsing = false;
  const parseNext = async () => {
    if (parsing || !queued) return;
    const current = queued;
    queued = undefined;
    parsing = true;
    try {
      const source = current.text.toString();
      // A hit must fill the tree before the first await; createParse only returns a finished tree when it is set synchronously.
      const hit = recall(owner, rule, id, source);
      if (hit) {
        current.tree = new Tree(top, [hit.tree], [hit.from], current.text.length);
      } else {
        const response = await context.ui.request<string | undefined>('syntax-parse', { id, text: source });
        const token: SyntaxToken | undefined = response && JSON.parse(response);
        if (token) {
          const child = convert(token);
          current.tree = new Tree(top, [child], [token.from], current.text.length);
          remember(owner, rule, id, source, child, token.from);
        }
      }
    } catch (error) { console.warn(`无法解析 ${id}`, error); }
    current.tree ??= new Tree(top, [], [], current.text.length);
    current.finish();
    parsing = false;
    void parseNext();
  };

  const parser = new class extends Parser {
    createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
      const doc = ParseContext.get()?.state.doc;
      let known = doc && documents.get(doc);
      if (doc?.length && !known) {
        // Keep the most recent edit while a parse is in flight, so older revisions cannot hold up its highlights.
        if (queued) { documents.delete(queued.text); queued.finish(); }
        let finish!: () => void;
        const pending = new Promise<void>(resolve => { finish = resolve; });
        known = queued = { text: doc, pending, finish };
        documents.set(doc, queued);
        void parseNext();
      }
      if (known && !known.tree) {
        const waiting = ParseContext.getSkippingParser(known.pending).createParse(input, fragments, ranges);
        const advance = waiting.advance.bind(waiting);
        // Schedule CodeMirror's reparse and expose a zero-length tree so the view keeps its mapped decorations.
        waiting.advance = () => { advance(); return incomplete; };
        return waiting;
      }
      const tree = known?.tree ?? new Tree(top, [], [], input.length);
      return { parsedPos: tree.length, stoppedAt: null, stopAt() {}, advance: () => tree };
    }
  }();
  return new Language(data, parser, [], id).extension;
}
