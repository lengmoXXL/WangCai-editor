// LSP stub that underlines the first line of every file it is told about and then says the file's name, so a case can tell
// the report was delivered by the time the card is up.
const { appendFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { basename, join } = require('node:path');

appendFileSync(join(homedir(), 'lsp-starts'), '.');

const send = (body) => {
  const text = JSON.stringify({ jsonrpc: '2.0', ...body });
  process.stdout.write(`Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
};
const handle = (message) => {
  if (message.method === 'initialize') send({ id: message.id, result: { capabilities: {} } });
  else if (message.method === 'textDocument/didOpen') {
    const { uri, version } = message.params.textDocument;
    send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: [{
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 2 } }, severity: 2, message: 'stub diagnostic',
    }] } });
    send({ method: 'window/showMessage', params: { type: 3, message: basename(uri) } });
  }
  else if (message.id !== undefined) send({ id: message.id, result: null });
};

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
    handle(message);
  }
});
