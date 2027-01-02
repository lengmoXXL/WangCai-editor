// A workspace provider backed by a small data file instead of terminal-agent: no shell, node connection or polling.
// Cases that do not exercise terminals or machine outages use it to open and close workspaces cheaply.
const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { basename, join } = require('node:path');

exports.activate = ({ host, global, ui }) => {
  const home = process.env.HOME;
  const storage = join(host.dataDirectory, 'workspaces.json');
  mkdirSync(host.dataDirectory, { recursive: true });
  let rows = existsSync(storage) ? JSON.parse(readFileSync(storage, 'utf8')) : [];
  let next = rows.reduce((max, row) => Math.max(max, Number(/^w(\d+)$/.exec(row.id)?.[1] ?? 0)), 0);
  let active;
  const label = '\u672c\u673a';
  const save = () => {
    writeFileSync(`${storage}.tmp`, JSON.stringify(rows));
    renameSync(`${storage}.tmp`, storage);
  };
  const workspaceView = (row) => ({
    id: row.id, machineId: 'local', cwd: row.cwd, name: row.label, sessionId: row.sessionId,
  });
  const front = () => {
    const row = rows.find((item) => item.id === active);
    return row ? { machine: { id: 'local', name: label }, sessionId: row.sessionId, workspaceId: row.id, name: row.label } : null;
  };
  const publishActive = () => global.publish('workspace:active', front());

  ui.handle('workspaces', () => rows);
  ui.handle('workspace-menu', () => [{ key: 'local', label }]);
  ui.handle('config', () => ({ workspaces: rows.map(workspaceView), active }));
  ui.handle('states', () => [{ machineId: 'local', status: 'connected', generation: 1, sessions: [] }]);
  ui.handle('cwd', ({ workspaceId }) => {
    const row = rows.find((item) => item.id === workspaceId);
    if (!row) throw new Error('Unknown workspace');
    return row.cwd;
  });
  ui.handle('workspace-create', async ({ key, after } = {}) => {
    if (key !== 'local') throw new Error('Unknown machine');
    const id = `w${++next}`;
    const row = { id, label: '~', machine: label, running: true, cwd: home, sessionId: `s-${id}` };
    const at = typeof after === 'string' ? rows.findIndex((item) => item.id === after) : -1;
    if (at < 0) rows.push(row);
    else rows.splice(at + 1, 0, row);
    active = id;
    save();
    await global.publish('workspaces', rows);
    await publishActive();
    return { id };
  });
  ui.handle('workspace-select', async ({ id }) => {
    if (!rows.some((item) => item.id === id)) throw new Error('Unknown workspace');
    active = id;
    await publishActive();
  });
  ui.handle('workspace-close', async ({ id }) => {
    const at = rows.findIndex((item) => item.id === id);
    if (at < 0) return;
    rows.splice(at, 1);
    save();
    if (active === id) {
      active = undefined;
      await publishActive();
    }
    await global.publish('workspaces', rows);
  });
  ui.handle('workspace-rename', ({ id, name }) => {
    const row = rows.find((item) => item.id === id);
    if (row) {
      row.label = typeof name === 'string' && name.trim()
        ? name.trim()
        : row.cwd === home ? '~' : basename(row.cwd) || '/';
    }
    save();
    return global.publish('workspaces', rows);
  });
  ui.handle('workspace-move', ({ id, before }) => {
    if (id === before) return;
    const at = rows.findIndex((item) => item.id === id);
    if (at < 0) return;
    const [row] = rows.splice(at, 1);
    const target = rows.findIndex((item) => item.id === before);
    if (target < 0) rows.push(row);
    else rows.splice(target, 0, row);
    save();
    return global.publish('workspaces', rows);
  });
};
