const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Worker } = require('node:worker_threads');
const { join } = require('node:path');
const dataDirectory = require('./data-directory.cjs')('markdown');

async function parse(t, text) {
  const worker = new Worker(join(__dirname, '..', '..', 'syntax.cjs'), { workerData: dataDirectory });
  t.after(() => worker.terminate());
  worker.postMessage({ method: 'parse', document: { id: 'markdown', text }, serial: 1 });
  const [reply] = await once(worker, 'message');
  if (reply.error) throw new Error(reply.error);
  return JSON.parse(reply.result);
}

test('two-space list levels keep continuations and fenced code inside their item', async t => {
  const source = [
    '> 10. parent', '>', '>   1) child', '>     continuation', '>     09. **deep**', '>   2) sibling',
    '>     ~~~', '>     > 8. literal', '>     ~~~', '>   3) after', '> 11. last',
  ].join('\n');
  const tree = await parse(t, source);
  const items = list => list.children.filter(node => node.name === 'ListItem');
  const numbers = list => items(list).map(item => source.slice(item.children[0].from, item.children[0].to));
  const parent = tree.children[0].children.find(node => node.name === 'OrderedList');
  const nested = items(parent)[0].children.find(node => node.name === 'OrderedList');
  assert.deepEqual(numbers(parent), ['10.', '11.']);
  assert.deepEqual(numbers(nested), ['1)', '2)', '3)']);
  assert.deepEqual(numbers(items(nested)[0].children.find(node => node.name === 'OrderedList')), ['09.']);
  const fence = items(nested)[1].children.find(node => node.name === 'FencedCode');
  assert.equal(source.slice(fence.from, fence.to), '~~~\n>     > 8. literal\n>     ~~~');
  assert.equal(tree.to, source.length);
});

test('empty parents and tabs keep child markers at the right depth and source positions', async t => {
  const source = [
    '10. ', '  10. child', '11. end', '', '---', '',
    '1.\tparent', '  1. a', '  2. b', '2.\tnext', '',
    '> 1. first', '> \t1. c', '> \t2. d', '> 2. last',
  ].join('\n');
  const markers = [];
  function visit(node, depth) {
    if (node.name === 'ListItem') depth++;
    if (node.name === 'ListMark') markers.push([source.slice(node.from, node.to), depth]);
    for (const child of node.children ?? []) visit(child, depth);
  }
  visit(await parse(t, source), 0);
  assert.deepEqual(markers, [
    ['10.', 1], ['10.', 2], ['11.', 1],
    ['1.', 1], ['1.', 2], ['2.', 2], ['2.', 1],
    ['1.', 1], ['1.', 2], ['2.', 2], ['2.', 1],
  ]);
});

test('an unmatched leading rule, inline code and inline HTML preserve nested lists', async t => {
  const source = '---\nRelease:\n\n```some code```\n\n1. <em>parent</em>\n  10. first\n  11. second\n2. last';
  const tree = await parse(t, source);
  const list = tree.children.find(node => node.name === 'OrderedList');
  const nested = list.children[0].children.find(node => node.name === 'OrderedList');
  assert.deepEqual(nested.children.map(item => source.slice(item.from, item.to)), ['10. first', '11. second']);
});

// The preview draws wiki links and embeds itself, so the grammar must not colour them; ordinary links, images and
// escaped brackets keep their own colour.
test('wiki shapes carry no highlight capture while ordinary links keep theirs', { timeout: 60000 }, async t => {
  const source = 'see [[Other]] and [[Other.md|alias]] and [[Other#Head]] and [[www.example]] and [[<https://x.com>]] and ![[pic.png]] and ![[pic.png]](url) and ![[a]][label] and ![[[a]]] and ![[x[[a]]y]]\n\nordinary [text](https://x.com) and ![alt][label] and escaped \\[[no]] and \\![[pic.png]] and \\[[<https://x.com>]]\n\nmultiline [[a\nb]] and ![[a\nb]] and [[a\nwww.example.com]]\n\ncode [code `[[a]]` and www.example](https://x.com)\n\ndest [text]([[url]]) and ![alt]([[url]]) and [text](<[[url]]>)\n\n[label]: [[url]]\n\ngap www.example.com/[[a]] and http://x.com/[[a]]\n\nopaque [[`a`]] and ![alt `[[a]]`](https://x.com)\n';
  const tree = await parse(t, source);
  const tokens = [];
  const walk = (node) => { tokens.push(node); (node.children ?? []).forEach(walk); };
  walk(tree);
  const coloured = tokens.filter((token) => token.capture === 'text.reference' || token.capture === 'text.uri');
  const code = [...source.matchAll(/`[^`\n]*`/g)].map((m) => [m.index, m.index + m[0].length]);
  const spans = [...source.matchAll(/(!?)\[\[([^[\]\n]*)\]\]/g)]
    .filter((m) => source[m.index - 1] !== '\\' && !code.some(([a, b]) => a < m.index + m[0].length && b > m.index));
  assert.ok(spans.length >= 6, `only ${spans.length} wiki spans`);
  for (const m of spans) {
    const from = m.index, to = m.index + m[0].length;
    assert.ok(!coloured.some((token) => token.from < to && token.to > from), `the wiki span at ${from} keeps a highlight capture`);
  }
  const ordinary = source.indexOf('[text](https://x.com)');
  assert.ok(coloured.some((token) => token.capture === 'text.reference' && token.from <= ordinary && token.to > ordinary));
  const escaped = source.indexOf('\\[[no]]');
  assert.ok(coloured.some((token) => token.capture === 'text.reference' && token.from >= escaped + 1 && token.from <= escaped + 2));
  // A bracket pair spanning lines is not a wiki span: the preview scans per line, so these keep their colour.
  for (const shape of ['[[a\nb]]', '![[a\nb]]', '[[a\nwww.example.com]]']) {
    const at = source.indexOf(shape);
    assert.ok(coloured.some((token) => token.capture === 'text.reference' && token.from < at + shape.length && token.to > at), `${shape} lost its colour`);
  }
  const urlAt = source.indexOf('www.example.com', source.indexOf('[[a\nwww.example.com]]'));
  assert.ok(coloured.some((token) => token.capture === 'text.uri' && token.from === urlAt));
  const escapedEmbed = source.indexOf('\\![[pic.png]]');
  assert.ok(coloured.some((token) => token.capture === 'text.reference' && token.from >= escapedEmbed + 2 && token.from <= escapedEmbed + 3));
  // A wiki-shaped pair inside a code span is opaque: an ordinary link containing it keeps its colour and URL scan.
  const codeLink = source.indexOf('[code `[[a]]` and www.example](https://x.com)');
  assert.ok(coloured.some((token) => token.capture === 'text.reference' && token.from <= codeLink && token.to > codeLink));
  const codeUrl = source.indexOf('www.example', codeLink);
  assert.ok(coloured.some((token) => token.capture === 'text.uri' && token.from === codeUrl));
  // A URL running into a wiki span stops at the span; the span itself keeps no URL colour.
  const gap = source.indexOf('www.example.com/[[a]]');
  assert.ok(coloured.some((token) => token.capture === 'text.uri' && token.from === gap && token.to === gap + 'www.example.com/'.length));
  const escapedAutolink = source.indexOf('\\[[<https://x.com>]]');
  assert.ok(coloured.some((token) => token.capture === 'text.uri' && token.from > escapedAutolink && token.to < escapedAutolink + 20));
});
