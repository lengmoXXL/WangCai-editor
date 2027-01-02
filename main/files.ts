import { posix } from 'node:path';
import { workspaceAlias, type MachineConnection, type FileChanges } from '@lengmoxxl/sdk';
import type { MainContext } from '@lengmoxxl/sdk/channel';
import { errorMessage, fileKey, type FileClick, type ImageBytes, type PathCompletion, type ReadResult } from '../shared';
import type { machineAccess } from './machines';
import { listFiles } from './search';

// SDK writes rename a staging file over the destination. Reads and watches follow the same link chain.
async function fileDestination(connection: MachineConnection, path: string, links?: Set<string>) {
  if (!posix.isAbsolute(path)) throw new Error('文件路径必须是绝对路径');
  for (let depth = 0; ; depth++) {
    const parts = path.split('/').filter(Boolean);
    let prefix = '';
    const entries = parts.map(part => prefix += '/' + part);
    const link = await connection.subprocess.exec('/bin/sh', ['-c', `for name do
  [ -L "$name" ] || continue
  printf '%s\\0' "$name"
  readlink -n "$name" || exit 2
  exit 0
done
exit 1`, 'sh', ...entries], { cwd: '/' });
    if (link.code === 1) return path;
    if (link.code !== 0) throw new Error(Buffer.from(link.stderr).toString().trim() || '无法读取符号链接');
    if (depth === 40) throw new Error('符号链接层数过多');
    const [name, target] = Buffer.from(link.stdout).toString().split('\0');
    links?.add(posix.normalize(name));
    const destination = posix.isAbsolute(target) ? target : `${posix.dirname(name)}/${target}`;
    path = destination + prefix.slice(name.length);
  }
}

// `~` names the machine's own home, not the window process's.
const namesHome = (path: string) => path === '~' || path.startsWith('~/');
async function homeDirectory(connection: MachineConnection) {
  const result = await connection.subprocess.exec('/bin/sh', ['-c', 'printf %s "$HOME"'], { cwd: '/' });
  if (result.code !== 0) throw new Error(Buffer.from(result.stderr).toString().trim() || `无法确定主目录（退出码 ${result.code}）`);
  const home = Buffer.from(result.stdout).toString('utf8');
  if (!posix.isAbsolute(home)) throw new Error('无法确定主目录');
  return posix.normalize(home).replace(/\/+$/, '') || '/';
}
const homeRemainder = (path: string) => path.slice(2).replace(/^\/+/, '');
const expandHome = async (connection: MachineConnection, path: string) => {
  const home = await homeDirectory(connection);
  return path === '~' ? home : posix.resolve(home, homeRemainder(path) || '.');
};

// The size of a file on the machine, without reading it: the node's own stat says only whether it is a directory.
async function fileSize(connection: MachineConnection, path: string) {
  const sized = await connection.subprocess.exec('/bin/sh', ['-c', 'stat -L -c %s -- "$1" 2>/dev/null || stat -L -f %z -- "$1" 2>/dev/null', 'sh', path], { cwd: '/' });
  return parseInt(Buffer.from(sized.stdout).toString(), 10);
}

type Listen = (path: string, changed: (event: FileChanges) => void, rearm?: boolean) => Promise<() => void>;

async function watchFile(connection: MachineConnection, path: string, listen: Listen, changed: () => void, failed: (error: unknown) => void) {
  const subscriptions = new Map<string, () => void>();
  // Watches whose directory changed and must be re-armed on the next scan; they stay active until replaced.
  const refreshing = new Set<string>();
  let names = new Set<string>();
  let active = true;
  let queued = Promise.resolve();
  const onChange = ({ created, modified, removed }: FileChanges) => {
    const touched = [...created, ...modified, ...removed].filter(entry => names.has(entry) || entry === '/');
    if (!touched.length) return;
    for (const watched of subscriptions.keys()) {
      if (touched.some(entry => watched === entry || watched.startsWith(entry === '/' ? '/' : entry + '/'))) refreshing.add(watched);
    }
    queued = queued.then(scan).then(() => {
      if (active) changed();
    }, (error: unknown) => {
      // Refreshing watches stay armed until their replacements register, so a later scan or event tries again.
      failed(error);
      // The reader can still refresh its content even when re-arming the watches failed.
      if (active) changed();
    });
  };
  const scan = async () => {
    if (!active) return;
    const links = new Set<string>();
    const target = posix.normalize(await fileDestination(connection, path, links));
    links.add(target);
    const next = new Set<string>(), wanted = new Set<string>();
    let added = false;
    const observe = async (entry: string) => {
      wanted.add(entry);
      if (!active || (subscriptions.has(entry) && !refreshing.has(entry))) return;
      // Each registration gets its own listener so detaching the old one cannot remove the replacement from a shared watch.
      const replacing = refreshing.has(entry);
      const listener = (change: FileChanges) => onChange(change);
      const stop = await listen(entry, listener, replacing);
      if (!active) { stop(); return; }
      if (replacing) {
        refreshing.delete(entry);
        subscriptions.get(entry)?.();
      }
      subscriptions.set(entry, stop);
      added = true;
    };
    for (const name of links) {
      let child = name, parent = posix.dirname(name);
      while (parent !== '/' && !(await connection.fs.stat(parent))?.isDirectory) {
        child = parent;
        parent = posix.dirname(parent);
      }
      for (let entry = child; entry !== '/'; entry = posix.dirname(entry)) {
        next.add(entry);
        if (!names.has(entry)) added = true;
        names.add(entry);
        try { await observe(posix.dirname(entry)); }
        catch {
          // A searchable directory can deny watches while a known child is still readable.
          if (entry !== child) continue;
          try { await observe(child); }
          catch (error) { if (name === target) throw error; }
        }
      }
    }
    names = next;
    for (const [entry, stop] of subscriptions) if (!wanted.has(entry)) {
      subscriptions.delete(entry);
      refreshing.delete(entry);
      stop();
    }
    // Resolve again after arming a new name to catch a link changed during registration.
    if (added) await scan();
  };
  const close = () => {
    active = false;
    for (const stop of subscriptions.values()) stop();
    subscriptions.clear();
  };
  try { await (queued = scan()); }
  catch (error) { close(); throw error; }
  return close;
}

export function registerFiles(context: MainContext, { withConnection }: ReturnType<typeof machineAccess>, signal: AbortSignal) {
  // Local image bytes cross the JSON channel as base64.
  const imageTypes = new Map(Object.entries({
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
    svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif', ico: 'image/x-icon',
  }));
  const pictureType = (path: string) => imageTypes.get(path.slice(path.lastIndexOf('.') + 1).toLowerCase());
  // The largest file the editor takes: the node reads a whole file only up to this size, so a larger one is the preview's to draw.
  const readCeiling = 16 * 1024 * 1024;
  const handlers = [
    context.ui.handle('read', ({ machine, path }: { machine: FileClick['machine']; path: string }): Promise<ReadResult> =>
      withConnection(machine, async (connection) => {
        // What the preview draws, and what is too large to read here, is the preview's to show: neither is read.
        if (pictureType(path) !== undefined || await fileSize(connection, path) > readCeiling) return { preview: true } as const;
        const bytes = await connection.fs.readFile(path).catch(async (error: unknown) => {
          // Only a stat that answers null means the file is gone; one that fails says nothing about it.
          if (await connection.fs.stat(path).then((stat) => stat === null, () => false)) return { missing: true } as const;
          return { reason: `读取失败：${errorMessage(error)}` };
        });
        if ('missing' in bytes || 'reason' in bytes) return bytes;
        let text: string;
        try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { return { notText: '暂不支持二进制或非 UTF-8 文件' }; }
        if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) return { notText: '暂不支持二进制文件' };
        return { text };
      })),
    context.ui.handle('resolve', ({ machine, path, workspaceId, base }: { machine: FileClick['machine']; path?: string; workspaceId?: string; base?: string }) =>
      withConnection(machine, async (connection) => {
        const target = path === undefined ? await context.request<string>(workspaceAlias, 'cwd', { workspaceId })
          : namesHome(path) ? await expandHome(connection, path) : posix.resolve(base!, path);
        const stat = await connection.fs.stat(target);
        if (!stat && path !== undefined) return { type: 'file', machine, path: target, missing: true };
        if (!stat) throw new Error(`路径不存在: ${target}`);
        if (path === undefined && !stat.isDirectory) throw new Error(`工作区路径不是目录: ${target}`);
        return { type: stat.isDirectory ? 'directory' : 'file', machine, path: target };
      })),
  ];

  const completionCeiling = 200;
  handlers.push(context.ui.handle('complete-path', ({ machine, base, path }: { machine: FileClick['machine']; base: string; path: string }): Promise<PathCompletion[]> =>
    withConnection(machine, async (connection) => {
      if (path === '~') return [{ name: '~', path: '~/', isDirectory: true }];
      const slash = path.lastIndexOf('/');
      const typedDirectory = slash < 0 ? '' : path.slice(0, slash + 1);
      const prefix = path.slice(slash + 1);
      const directory = namesHome(path)
        ? posix.resolve(await homeDirectory(connection), homeRemainder(typedDirectory) || '.')
        : typedDirectory ? posix.resolve(base, typedDirectory) : posix.resolve(base);
      let entries;
      try {
        entries = await connection.fs.readDirectory(directory);
      } catch {
        // A missing or unreadable directory has no completions; the path field itself stays editable.
        return [];
      }
      const includeHidden = prefix.startsWith('.');
      return entries
        .filter(entry => entry.name !== '.' && entry.name !== '..' && entry.name.startsWith(prefix) && (includeHidden || !entry.name.startsWith('.')))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, completionCeiling)
        .map(entry => ({ name: entry.name, path: `${typedDirectory}${entry.name}${entry.isDirectory ? '/' : ''}`, isDirectory: entry.isDirectory }));
    })));

  const imageCeiling = 10 * 1024 * 1024;
  handlers.push(context.ui.handle('read-image', ({ machine, path }: { machine: FileClick['machine']; path: string }): Promise<ImageBytes> =>
    withConnection(machine, async (connection) => {
      const mime = pictureType(path);
      if (!mime) throw new Error('暂不支持该图片格式');
      if (await fileSize(connection, path) > imageCeiling) throw new Error('图片过大，无法预览');
      const bytes = await connection.fs.readFile(path);
      if (bytes.byteLength > imageCeiling) throw new Error('图片过大，无法预览');
      return { mime, data: Buffer.from(bytes).toString('base64') };
    })));
  // A wiki link names a note from the workspace root, or by name anywhere in the workspace when the path does not
  // name a file.
  handlers.push(context.ui.handle('resolve-wiki', async ({ machine, base, target, subpath, workspace }: { machine: FileClick['machine']; base: string; target: string; subpath?: string; workspace?: string }): Promise<{ path: string; line?: number } | null> => {
    if (!workspace) return null;
    return withConnection(machine, async (connection) => {
      const root = workspace;
      const named = target.replace(/\.md$/i, '');
      // A link with no target names the note it sits in.
      let path: string | undefined = target ? undefined : base;
      if (path === undefined) {
        for (const candidate of /\.md$/i.test(target) ? [target] : [target, `${target}.md`]) {
          const at = posix.resolve(root, candidate);
          const stat = await connection.fs.stat(at);
          if (stat && !stat.isDirectory) { path = at; break; }
        }
      }
      if (!path) {
        // rg's globs are case-sensitive and read names as patterns, so the workspace is listed and matched by name here.
        const files = await listFiles(connection, root, []);
        const key = posix.basename(named).toLowerCase();
        const same = files.filter((file) => posix.basename(file).toLowerCase().replace(/\.md$/, '') === key);
        path = same.sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
      }
      if (!path) return null;
      let line: number | undefined;
      if (subpath) {
        const rows = Buffer.from(await connection.fs.readFile(path)).toString('utf8').replace(/^\uFEFF/, '').split(/\r\n?|\n/);
        const block = subpath.startsWith('^') && subpath.length > 1 ? subpath.slice(1) : undefined;
        const heading = block ? undefined : subpath.split('#').filter(Boolean).pop();
        const blockPattern = block ? new RegExp(`\\^${block.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`) : undefined;
        const at = blockPattern
          ? rows.findIndex((row) => blockPattern.test(row))
          : heading ? rows.findIndex((row) => /^#{1,6}\s+(.+?)\s*$/.exec(row)?.[1].toLowerCase() === heading.toLowerCase()) : -1;
        if (at >= 0) line = at + 1;
      }
      return { path, line };
    });
  }));
  handlers.push(context.ui.handle('write', ({ machine, path, text }: { machine: FileClick['machine']; path: string; text: string }) =>
    withConnection(machine, async connection => {
      const destination = await fileDestination(connection, path);
      // A save writes a file that is there; it never brings one back.
      if (await connection.fs.stat(destination) === null) throw new Error('文件不存在');
      return connection.fs.writeFile(destination, Buffer.from(text, 'utf8'));
    })));

  type Subscription = { listeners: Set<(event: FileChanges) => void>; ready: Promise<void>; stop?: () => void };
  const subscriptions = new Map<string, Subscription>();
  const startWatch = (machine: FileClick['machine'], path: string, listeners: Subscription['listeners']) =>
    withConnection(machine, async (connection, keep) => {
      const stop = await connection.fs.watch(path, {}, event => { for (const notify of listeners) notify(event); });
      const release = keep();
      return () => { stop(); release(); };
    });
  const listen = async (machine: FileClick['machine'], path: string, listener: (event: FileChanges) => void, rearm = false) => {
    const key = fileKey({ machine, path });
    let watch = subscriptions.get(key);
    if (!watch) {
      const listeners = new Set<(event: FileChanges) => void>();
      const created: Subscription = { listeners, ready: Promise.resolve() };
      created.ready = startWatch(machine, path, listeners).then((stop) => {
        if (subscriptions.get(key) === created) created.stop = stop;
        else stop();
      });
      watch = created;
      subscriptions.set(key, watch);
    }
    watch.listeners.add(listener);
    try { await watch.ready; }
    catch (error) {
      if (subscriptions.get(key) === watch) subscriptions.delete(key);
      throw error;
    }
    if (rearm && subscriptions.get(key) === watch) {
      try {
        const nextStop = await startWatch(machine, path, watch.listeners);
        if (subscriptions.get(key) !== watch) nextStop();
        else {
          const previous = watch.stop;
          watch.stop = nextStop;
          previous?.();
        }
      } catch (error) {
        // Keep the previous watcher so the other listeners still receive changes.
        watch.listeners.delete(listener);
        if (subscriptions.get(key) === watch && !watch.listeners.size) {
          subscriptions.delete(key);
          watch.stop?.();
        }
        throw error;
      }
    }
    return () => {
      watch.listeners.delete(listener);
      if (subscriptions.get(key) !== watch || watch.listeners.size) return;
      subscriptions.delete(key);
      watch.stop?.();
    };
  };

  type WatchedPath = { holders: Set<string>; started?: Promise<void>; close?: () => void };
  const watchers = new Map<string, WatchedPath>();
  handlers.push(context.ui.handle('watch', async ({ holder, machine, path, active }: { holder: string; machine: FileClick['machine']; path: string; active: boolean }) => {
    const key = fileKey({ machine, path });
    const existing = watchers.get(key);
    if (!active) {
      if (existing?.holders.delete(holder) && !existing.holders.size) {
        watchers.delete(key);
        existing.close?.();
      }
      return;
    }
    const watched: WatchedPath = existing ?? { holders: new Set() };
    watched.holders.add(holder);
    if (watched.started) return watched.started;
    watchers.set(key, watched);
    watched.started = withConnection(machine, async (connection, keep) => {
      const close = await watchFile(connection, path, (entry, notify) => listen(machine, entry, notify), () => context.ui.publish('changed', key), (error) => {
        context.log.warn(`Rescan ${key}: ${errorMessage(error)}`);
      });
      if (signal.aborted || watchers.get(key) !== watched) { close(); return; }
      const release = keep();
      watched.close = () => { close(); release(); };
    }).catch((error: unknown) => {
      watched.started = undefined;
      throw error;
    });
    return watched.started;
  }));

  return () => {
    for (const remove of handlers) remove();
    for (const watcher of watchers.values()) watcher.close?.();
    watchers.clear();
  };
}
