// LSP stub for jump cases: it logs the document and request lifecycle, with the text each open carried, and answers a
// definition either at once or only after a cancellation, so a case can tell a reused document and a cancelled
// question from a second one. The `late` mode reports on a file only once the next one is opened, by which time the
// view of it is gone, as a server that has to read a file first does. The `once` mode takes no changes, so it reads a
// file only when it is opened.
const { appendFileSync } = require('node:fs');
const { basename, join } = require('node:path');
const { pathToFileURL } = require('node:url');

const mode = process.argv[2] ?? 'answer';
const log = join(process.cwd(), 'lsp-events');
const target = pathToFileURL(join(process.cwd(), 'target.ts')).href;
const frame = (body) => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
const send = (body) => process.stdout.write(frame(JSON.stringify({ jsonrpc: '2.0', ...body })));
const pending = new Map();
let unread;
let buffer = Buffer.alloc(0);

process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const length = Number(/Content-Length: (\d+)/.exec(buffer.subarray(0, headerEnd).toString())[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) return;
    const message = JSON.parse(buffer.subarray(bodyStart, bodyStart + length).toString());
    buffer = buffer.subarray(bodyStart + length);
    if (message.method === 'textDocument/didOpen') {
      const { uri, text, version } = message.params.textDocument;
      appendFileSync(log, `didOpen ${basename(uri)}\ntext ${JSON.stringify(text)}\n`);
      if (mode === 'late' && unread) {
        appendFileSync(log, `publish ${basename(unread.uri)}\n`);
        send({ method: 'textDocument/publishDiagnostics', params: { uri: unread.uri, version: unread.version, diagnostics: [{
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, severity: 2, message: 'late diagnostic',
        }] } });
      }
      unread = mode === 'late' ? { uri, version } : undefined;
      continue;
    }
    if (message.method === 'textDocument/didClose') {
      appendFileSync(log, `didClose ${basename(message.params.textDocument.uri)}\n`);
      continue;
    }
    if (message.method === '$/cancelRequest') {
      const { id } = message.params;
      appendFileSync(log, `cancel ${id}\n`);
      if (!pending.has(id)) continue;
      clearTimeout(pending.get(id));
      pending.delete(id);
      send({ id, error: { code: -32800, message: 'cancelled' } });
      continue;
    }
    if (message.id === undefined) continue;
    if (message.method === 'initialize') send({ id: message.id, result: { capabilities: {
      ...(mode === 'once' ? {} : { textDocumentSync: 1 }), definitionProvider: true,
    } } });
    else if (message.method !== 'textDocument/definition') send({ id: message.id, result: null });
    else {
      appendFileSync(log, `request ${message.id}\n`);
      if (mode === 'answer') send({ id: message.id, result: [{ uri: target, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }] });
      else pending.set(message.id, setTimeout(() => { pending.delete(message.id); send({ id: message.id, result: [] }); }, 20_000));
    }
  }
});
