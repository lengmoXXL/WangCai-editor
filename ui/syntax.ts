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

export function syntaxLanguage(context: UiContext, id: string, rule: SyntaxLanguage) {
  const { comment } = rule;
  const data = defineLanguageFacet(comment === undefined ? {} : {
    commentTokens: typeof comment === 'string' ? { line: comment } : { block: { open: comment[0], close: comment[1] } },
  });
  const top = NodeType.define({ id: 1, name: 'Document', top: true, props: [[languageDataProp, data]] });
  const types = new Map<string, NodeType>();
  const convert = ({ name, from, to, capture, children = [] }: SyntaxToken): Tree => {
    const key = `${name}\0${capture ?? ''}`;
    let type = types.get(key);
    if (!type) {
      const props: (NodePropSource | [NodeProp<unknown>, unknown])[] = [];
      const tag = capture && (tokenTags[capture] ?? tokenTags[capture.split('.')[0]]);
      if (tag && !name.includes(' ')) props.push(styleTags({ [`${JSON.stringify(name)}/...`]: tag }));
      if (name === 'CodeText') props.push(styleTags({ 'CodeText!': tags.content }));
      if (Object.hasOwn(closes, name)) props.push([NodeProp.closedBy, [closes[name]]]);
      if (Object.hasOwn(opens, name)) props.push([NodeProp.openedBy, [opens[name]]]);
      type = NodeType.define({ name, id: types.size + 2, props });
      types.set(key, type);
    }
    return new Tree(type, children.map(convert), children.map(child => child.from - from), to - from);
  };

  const documents = new WeakMap<Text, { pending: Promise<void>; tree?: Tree }>();
  const parser = new class extends Parser {
    createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]) {
      const doc = ParseContext.get()?.state.doc;
      let known = doc && documents.get(doc);
      if (doc?.length && !known) {
        const result: { pending: Promise<void>; tree?: Tree } = {
          pending: context.ui.request<SyntaxToken | null>('syntax-parse', { id, text: doc.toString() }).then(token => {
            result.tree = token ? new Tree(top, [convert(token)], [token.from], doc.length) : new Tree(top, [], [], doc.length);
          }).catch((error: Error) => {
            console.warn(`无法解析 ${id}`, error);
            result.tree = new Tree(top, [], [], doc.length);
          }),
        };
        documents.set(doc, known = result);
      }
      if (known && !known.tree) return ParseContext.getSkippingParser(known.pending).createParse(input, fragments, ranges);
      const tree = known?.tree ?? new Tree(top, [], [], input.length);
      return { parsedPos: tree.length, stoppedAt: null, stopAt() {}, advance: () => tree };
    }
  }();
  return new Language(data, parser, [], id).extension;
}
