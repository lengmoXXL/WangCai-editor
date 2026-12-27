// LSP stub for declaration, completion, signature help, and code action cases.
const { appendFileSync } = require('node:fs');
const { join } = require('node:path');

const log = join(process.cwd(), 'lsp-events');
const flags = new Set(process.argv.slice(2));
const pointDiagnostic = flags.has('point');
const record = (line) => appendFileSync(log, `${line}\n`);
const range = (line, start, end) => ({ start: { line, character: start }, end: { line, character: end } });

const frame = (body) => `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
const send = (body) => process.stdout.write(frame(JSON.stringify({ jsonrpc: '2.0', ...body })));
const reply = (id, result) => send({ id, result });

const quickFix = (uri) => ({
  title: 'Replace oldName with freshName',
  kind: 'quickfix',
  isPreferred: true,
  edit: { documentChanges: [{ textDocument: { uri }, edits: [{ range: range(0, 6, 13), newText: 'freshName' }] }] },
});
const resolvableFix = () => ({
  title: 'Insert resolved marker',
  kind: 'quickfix',
  command: { title: 'Insert resolved marker', command: 'demo.apply' },
  data: { fix: 'marker' },
});
const resolvedFix = (uri) => ({
  title: 'Insert resolved marker',
  kind: 'quickfix',
  data: { fix: 'marker' },
  edit: { changes: { [uri]: [{ range: range(1, 0, 0), newText: '// resolved\n' }] } },
});
const organizeImports = (uri) => ({
  title: 'Organize Imports',
  kind: 'source.organizeImports',
  edit: { documentChanges: [{ textDocument: { uri }, edits: [{ range: range(0, 0, 0), newText: 'import { answerValue } from "./answer";\n' }] }] },
});
const fixAll = (uri) => ({
  title: 'Fix all',
  kind: 'source.fixAll',
  edit: { changes: { [uri]: [{ range: range(0, 0, 0), newText: '// fixed all\n' }] } },
});

const kindsMatch = (requested, kind) => requested.some((candidate) => candidate === kind || candidate.startsWith(`${kind}.`));
const pendingResolves = new Map();

const handle = (message) => {
  if (message.method === 'textDocument/didOpen') {
    const uri = message.params.textDocument.uri;
    const firstLineLength = (message.params.textDocument.text.split('\n')[0] ?? '').length;
    record(`didOpen ${uri}`);
    send({ method: 'textDocument/publishDiagnostics', params: {
      uri,
      diagnostics: [{
        range: pointDiagnostic ? range(0, firstLineLength, firstLineLength) : range(0, 0, firstLineLength),
        severity: 1, code: 'demo', source: 'stub', message: 'demo diagnostic',
      }],
    } });
    return;
  }
  if (message.id === undefined) return;
  const { id, method, params } = message;
  if (method === 'initialize') {
    reply(id, { capabilities: {
      textDocumentSync: 2,
      declarationProvider: true,
      implementationProvider: true,
      typeDefinitionProvider: true,
      completionProvider: { triggerCharacters: ['.'] },
      signatureHelpProvider: { triggerCharacters: ['(', ','] },
      codeActionProvider: { codeActionKinds: ['quickfix', 'refactor', 'source.organizeImports.ts', 'source.fixAll.ts'], resolveProvider: true },
      executeCommandProvider: { commands: ['demo.apply'] },
    } });
    return;
  }
  if (method === 'textDocument/declaration') {
    record('declaration');
    reply(id, [{ uri: params.textDocument.uri, range: range(1, 0, 3) }]);
    return;
  }
  if (method === 'textDocument/implementation') {
    record('implementation');
    reply(id, [{ uri: params.textDocument.uri, range: range(1, 0, 3) }]);
    return;
  }
  if (method === 'textDocument/typeDefinition') {
    record('typeDefinition');
    reply(id, [{ uri: params.textDocument.uri, range: range(2, 0, 3) }]);
    return;
  }
  if (method === 'textDocument/completion') {
    record(`completion ${JSON.stringify(params)}`);
    const documentation = flags.has('wide-completion')
      ? 'The answer, with enough explanation that its detail card is wider than either side of the editor scroller. '.repeat(4)
      : 'The answer';
    reply(id, [{ label: 'answerValue', kind: 6, insertText: 'answerValue', detail: '42', documentation }]);
    return;
  }
  if (method === 'textDocument/signatureHelp') {
    record('signatureHelp');
    const result = {
      signatures: [{ label: 'greet(name: string, times: number): void', parameters: [{ label: 'name: string' }, { label: 'times: number' }], documentation: 'Greets someone' }],
      activeSignature: 0,
      activeParameter: 0,
    };
    if (flags.has('slow-signature')) setTimeout(() => { record('signatureReply'); reply(id, result); }, 3000);
    else reply(id, result);
    return;
  }
  if (method === 'textDocument/codeAction') {
    record(`codeAction ${JSON.stringify(params)}`);
    const uri = params.textDocument.uri;
    const only = params.context?.only ?? [];
    pendingResolves.clear();
    pendingResolves.set('marker', uri);
    const quickFixes = [quickFix(uri), resolvableFix()];
    if (!only.length) {
      reply(id, quickFixes);
      return;
    }
    const actions = [];
    if (kindsMatch(only, 'source.organizeImports')) actions.push(organizeImports(uri));
    if (kindsMatch(only, 'source.fixAll')) actions.push(fixAll(uri));
    actions.push(...quickFixes);
    reply(id, actions);
    return;
  }
  if (method === 'codeAction/resolve') {
    record(`resolve ${JSON.stringify(params.data)}`);
    const uri = pendingResolves.get(params.data?.fix) ?? '';
    reply(id, { ...params, ...resolvedFix(uri) });
    return;
  }
  if (method === 'workspace/executeCommand') {
    record(`command ${params.command}`);
    reply(id, null);
    return;
  }
  reply(id, null);
};

let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, headerEnd).toString())[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) return;
    const message = JSON.parse(buffer.subarray(bodyStart, bodyStart + length).toString());
    buffer = buffer.subarray(bodyStart + length);
    handle(message);
  }
});
