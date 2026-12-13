const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { join } = require('node:path');
const dataDirectory = require('./data-directory.cjs')('markdown');

// The preview draws wiki links and embeds itself, so the grammar must not colour them; ordinary links, images and
// escaped brackets keep their own colour.
test('wiki shapes carry no highlight capture while ordinary links keep theirs', { timeout: 60000 }, async () => {
  const worker = new Worker(join(__dirname, '..', '..', 'syntax.cjs'), { workerData: dataDirectory });
  let serial = 0;
  const pending = new Map();
  worker.on('message', (reply) => {
    if (reply.serial === undefined) return;
    const at = pending.get(reply.serial);
    pending.delete(reply.serial);
    if (reply.error) at.reject(new Error(reply.error));
    else at.resolve(reply.result);
  });
  const parse = (text) => new Promise((resolve, reject) => {
    const id = ++serial;
    pending.set(id, { resolve, reject });
    worker.postMessage({ method: 'parse', document: { id: 'markdown', text }, serial: id });
  });
  try {
    const source = 'see [[Other]] and [[Other.md|alias]] and [[Other#Head]] and [[www.example]] and [[<https://x.com>]] and ![[pic.png]] and ![[pic.png]](url) and ![[a]][label] and ![[[a]]] and ![[x[[a]]y]]\n\nordinary [text](https://x.com) and ![alt][label] and escaped \\[[no]] and \\![[pic.png]] and \\[[<https://x.com>]]\n\nmultiline [[a\nb]] and ![[a\nb]] and [[a\nwww.example.com]]\n\ncode [code `[[a]]` and www.example](https://x.com)\n\ndest [text]([[url]]) and ![alt]([[url]]) and [text](<[[url]]>)\n\n[label]: [[url]]\n\ngap www.example.com/[[a]] and http://x.com/[[a]]\n\nopaque [[`a`]] and ![alt `[[a]]`](https://x.com)\n';
    const tree = JSON.parse(await parse(source));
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
  } finally {
    await worker.terminate();
  }
});
