import { posix } from 'node:path';
import type { MachineConnection, Process } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { locate, type machineAccess } from './machines';
import { errorMessage, machineKey, type LspOpenOptions, type LspProcess, type LspData, type LspSession, type Settings } from '../shared';

const typescript = [['typescript-language-server', '--stdio']];
const clangd = [['clangd']];
const languageServers: Record<string, string[][]> = {
  typescript, javascript: typescript, typescriptreact: typescript, javascriptreact: typescript,
  go: [['gopls']],
  rust: [['rust-analyzer']],
  c: clangd, cpp: clangd,
  java: [['jdtls']],
  kotlin: [['intellij-server', '--stdio'], ['kotlin-lsp', '--stdio']],
  python: [['pyright-langserver', '--stdio'], ['pylsp']],
  shell: [['bash-language-server', 'start']],
  markdown: [['markdown-oxide']],
};

type Spawned = { connection: MachineConnection; id: string; release: () => void };
type Running = Spawned & { handle: Process; info: LspSession; nodeGeneration?: number };

export function registerLanguageServers(context: MainContext, machines: ReturnType<typeof machineAccess>) {
  const sessions = new Map<string, Running>();
  const starts = new Map<string, Promise<LspSession>>();
  const closing = new Map<string, Promise<void>>();
  const settings: Settings = context.host.config;
  let stopping = false;
  let generation = 0;

  // A path value needs neither escapes nor continuations, so parsing line by line is enough
  const propertyOf = (text: string, key: string) => {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue;
      const separator = trimmed.search(/[=:]/);
      if (separator > 0 && trimmed.slice(0, separator).trim() === key) return trimmed.slice(separator + 1).trim() || undefined;
    }
    return undefined;
  };

  // jdtls imports Gradle with its own JVM and never reads the project's org.gradle.java.home; read it here, in Gradle's order: the user home wins over the project.
  const gradleJavaHome = async (connection: MachineConnection, root: string) => {
    const read = async (path: string) => {
      if (!(await connection.fs.stat(path))) return undefined;
      return propertyOf(Buffer.from(await connection.fs.readFile(path)).toString('utf8'), 'org.gradle.java.home');
    };
    const user = await connection.subprocess.exec('/bin/sh', ['-c', 'printf %s "${GRADLE_USER_HOME:-$HOME/.gradle}/gradle.properties"'], { cwd: root });
    const fromUser = user.code === 0 ? await read(Buffer.from(user.stdout).toString('utf8').trim()) : undefined;
    return fromUser ?? read(posix.join(root, 'gradle.properties'));
  };

  const withGradleHome = (source: unknown, home: string) => {
    const base = source && typeof source === 'object' && !Array.isArray(source) ? source as Record<string, unknown> : {};
    const settings = base.settings && typeof base.settings === 'object' && !Array.isArray(base.settings) ? base.settings as Record<string, unknown> : {};
    const java = settings.java && typeof settings.java === 'object' && !Array.isArray(settings.java) ? settings.java as Record<string, unknown> : {};
    const imports = java.import && typeof java.import === 'object' && !Array.isArray(java.import) ? java.import as Record<string, unknown> : {};
    const gradle = imports.gradle && typeof imports.gradle === 'object' && !Array.isArray(imports.gradle) ? imports.gradle as Record<string, unknown> : {};
    const gradleJava = gradle.java && typeof gradle.java === 'object' && !Array.isArray(gradle.java) ? gradle.java as Record<string, unknown> : {};
    if (gradleJava.home !== undefined) return source;
    return {
      ...base,
      settings: { ...settings, java: { ...java, import: { ...imports, gradle: { ...gradle, java: { ...gradleJava, home } } } } },
    };
  };

  // Only these SDK errors confirm process death. A timeout or disconnect still leaves the process running.
  const nodeRefusal = (error: unknown) =>
    /no longer exists|Process has exited/.test(errorMessage(error));

  // A replacement must wait for confirmed death, even if the connection drops during close.
  const confirmDeath = (session: string, { connection, id, release, handle }: Spawned & { handle?: Process }): Promise<void> => {
    const held = closing.get(session);
    if (held) return held;
    let finish!: () => void;
    const confirmed = new Promise<void>((resolve) => { finish = resolve; });
    const done = confirmed.then(() => {
      closing.delete(session);
      offState();
      offExit?.();
      release();
    });
    closing.set(session, done);
    const offState = connection.onState((state) => {
      if (state.status !== 'connected') return;
      void connection.subprocess.close(id).then(finish, (error: unknown) => {
        if (nodeRefusal(error)) finish();
      });
    });
    const offExit = handle?.onExit(code => { if (code !== undefined) finish(); });
    return done;
  };

  const closeServer = (running: Running) => {
    const { session } = running.info;
    sessions.delete(session);
    void confirmDeath(session, running);
  };

  const endRunning = (running: Running, code?: number) => {
    const { session, generation: runningGeneration } = running.info;
    if (sessions.get(session) !== running) return;
    sessions.delete(session);
    // The SDK may deliver an exit synchronously, before the renderer receives the open reply.
    running.info.exit = { code };
    // Losing the stream leaves the process ID live until the node acknowledges its close.
    if (code === undefined) void confirmDeath(session, running);
    else running.release();
    context.ui.publish('lsp-exit', { session, generation: runningGeneration, code });
  };

  const excluded = (patterns: string[], path: string) => patterns.some((pattern) => new RegExp('^' + pattern
    .replace(/[.+^$()|[\]\\?{}]/g, '\\$&')
    .replace(/\*\*/g, '\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\0/g, '.*') + '(?:/.*)?$').test(path));

  const open = async ({ machine, path, language, workspace, owner }: LspOpenOptions) => {
    const override = settings.lsp?.[language];
    if (override === false) return null;
    const commands = override?.command ? [override.command] : languageServers[language];
    if (!commands) return null;
    if (override?.exclude && excluded(override.exclude, path)) return null;
    if (!workspace) return null;
    return machines.withConnection(machine, async (connection, keep) => {
      const root = override?.root === undefined ? workspace : posix.resolve(workspace, override.root);
      const located = await locate(connection, commands, root);
      if (!located) throw new Error(`未找到 ${commands.map(([program]) => program).join(' / ')}`);
      const executable = located.program.includes('/') ? posix.resolve(root, located.program) : located.program;
      // A configured JVM wins, and a failed read counts as none declared
      const gradleHome = language === 'java' ? await gradleJavaHome(connection, root).catch(() => undefined) : undefined;
      const initializationOptions = gradleHome
        ? withGradleHome(override?.initializationOptions, gradleHome)
        : override?.initializationOptions;
      // Languages can share a command; what else differs between them still needs a process of its own.
      const shape = JSON.stringify([override?.env, initializationOptions, override?.settings, override?.diagnostics, override?.timeout]);
      // A language server process serves one LSP session, so the window token separates each window's processes.
      const session = `${owner}|${machineKey(machine)}|${JSON.stringify([executable, ...located.args])}|${root}|${shape}`;
      const existing = sessions.get(session);
      if (existing) {
        const nodeGeneration = connection.state?.generation;
        if (existing.nodeGeneration === nodeGeneration) return existing.info;
        try {
          // A handle released during reconnect or node loss reports its failure without sending protocol bytes.
          await existing.handle.write(Buffer.alloc(0));
          if (sessions.get(session) === existing) {
            existing.nodeGeneration = nodeGeneration;
            return existing.info;
          }
        } catch (error) {
          if (!nodeRefusal(error)) {
            // The node may still hold the process after a stream failure; close it before starting a replacement.
            endRunning(existing);
          } else if (sessions.get(session) === existing) {
            // The old node process already went away with its node, so drop it without waiting for a close round trip.
            sessions.delete(session);
            existing.release();
            context.ui.publish('lsp-exit', { session, generation: existing.info.generation, code: undefined });
          }
        }
        const replacement = sessions.get(session);
        if (replacement && replacement !== existing) return replacement.info;
      }
      let start = starts.get(session);
      if (!start) {
        start = (async () => {
          // A replacement waits until the node confirms the previous process is gone: an unconfirmed death is a close
          // still being retried, and spawning past it would put two servers on one project.
          await closing.get(session);
          if (stopping) throw new Error('语言服务已关闭');
          const { id } = await connection.subprocess.spawn(located.program, located.args, { cwd: root, env: { PATH: located.envPath, ...override?.env } });
          const spawned = { connection, id, release: keep() };
          let handle: Process;
          try {
            handle = await connection.subprocess.attach(id);
          } catch (error) {
            void confirmDeath(session, spawned);
            throw error;
          }
          const process: LspProcess = { session, generation: ++generation };
          const info: LspSession = {
            ...process, server: posix.basename(located.program), root,
            initializationOptions, settings: override?.settings,
            diagnostics: override?.diagnostics, timeout: override?.timeout,
          };
          const running = { ...spawned, handle, info, nodeGeneration: connection.state?.generation };
          sessions.set(session, running);
          handle.onData(({ stream, data }) => {
            if (stream === 'stdout') context.ui.publish('lsp-data', { ...process, data: Buffer.from(data).toString('base64') });
            else context.log.file('lsp').info(Buffer.from(data).toString('utf8').trimEnd());
          });
          handle.onExit(code => endRunning(running, code));
          if (stopping) { closeServer(running); throw new Error('语言服务已关闭'); }
          return info;
        })();
        starts.set(session, start);
        const settle = () => starts.delete(session);
        void start.then(settle, settle);
      }
      return start;
    });
  };

  const handlers = [
    context.ui.handle('lsp-open', open),
    context.ui.handle('lsp-write', async ({ session, generation, data }: LspData) => {
      const running = sessions.get(session);
      if (!running || running.info.generation !== generation) throw new Error('语言服务已关闭');
      try {
        await running.handle.write(Buffer.from(data, 'base64'));
      } catch (error) {
        // A node refusal ends the process. Transport errors leave it eligible to reconnect.
        if (nodeRefusal(error)) endRunning(running);
        throw error;
      }
    }),
    context.ui.handle('lsp-close', ({ session, generation }: LspProcess) => {
      const running = sessions.get(session);
      if (running && running.info.generation === generation) closeServer(running);
    }),
  ];

  return async () => {
    stopping = true;
    for (const remove of handlers) remove();
    // An offline node must not hold the plugin open indefinitely.
    for (const running of sessions.values()) closeServer(running);
    const grace = new Promise((resolve) => { setTimeout(resolve, 5000).unref(); });
    const stopped = Promise.allSettled(starts.values()).then(() => Promise.all(closing.values()));
    await Promise.race([stopped, grace]);
  };
}
