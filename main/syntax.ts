import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { errorMessage, type SyntaxLanguages } from '../shared';

export type SyntaxDocument = { id: string; text: string };
type SyntaxCall = { method: 'languages' }
  | { method: 'status' | 'prepare'; path: string }
  | { method: 'parse'; document: SyntaxDocument };
export type SyntaxRequest = SyntaxCall & { serial: number };
export type SyntaxReply = { languages: SyntaxLanguages } | { serial: number; error?: string; result?: unknown };

export function registerSyntax(context: MainContext) {
  const worker = new Worker(join(__dirname, 'syntax.cjs'), { workerData: context.host.dataDirectory });
  const pending = new Map<number, { resolve: (result: unknown) => void; reject: (error: Error) => void }>();
  let serial = 0;
  let failure: Error | undefined;
  const failed = (error: Error) => {
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  worker.on('error', failed);
  worker.on('exit', code => { if (!failure) failed(new Error(`语法解析进程已退出（${code}）`)); });
  worker.on('message', (reply: SyntaxReply) => {
    if ('languages' in reply) {
      context.ui.publish('syntax-languages', reply.languages);
      return;
    }
    const request = pending.get(reply.serial);
    if (!request) return;
    pending.delete(reply.serial);
    if (reply.error !== undefined) request.reject(new Error(reply.error));
    else request.resolve(reply.result);
  });
  const request = (call: SyntaxCall) => new Promise((resolve, reject) => {
    if (failure) { reject(failure); return; }
    worker.postMessage({ ...call, serial: ++serial } satisfies SyntaxRequest);
    pending.set(serial, { resolve, reject });
  });

  const handlers = [
    context.ui.handle('syntax-languages', () => request({ method: 'languages' })),
    context.ui.handle('syntax-status', (path: string) => request({ method: 'status', path })),
    context.ui.handle('syntax-prepare', (path: string) => request({ method: 'prepare', path })),
    context.ui.handle('syntax-parse', (document: SyntaxDocument) => request({ method: 'parse', document })),
  ];
  return () => {
    for (const remove of handlers) remove();
    void worker.terminate().catch((error: unknown) => {
      // The plugin is shutting down; a failed termination is logged for diagnosis.
      context.log.warn(`Terminate syntax worker: ${errorMessage(error)}`);
    });
  };
}
