const { join } = require('node:path');
const testkit = require('@lengmoxxl/wangcai-testkit');
const shared = require('@lengmoxxl/wangcai-testkit/shared.cjs')(testkit);

// Files that do not exercise language services run without them: spawning a server for every opened file only adds
// startup work to editor, editing, preview and search cases.
const lspOff = {
  typescript: false, javascript: false, typescriptreact: false, javascriptreact: false,
  go: false, rust: false, c: false, cpp: false, java: false, kotlin: false,
  python: false, shell: false, markdown: false,
};

const mockWorkspace = join(__dirname, 'mock-workspace');

const prepare = (lists) => {
  if (!lists || typeof lists !== 'object') return lists;
  let prepared = lists;
  // Cases outside terminal-agent's own coverage use the lightweight workspace provider instead of real shells.
  if (process.env.WANGCAI_TEST_MOCK_WORKSPACE === '1') {
    if (Array.isArray(prepared.workspaces)) {
      prepared = {
        ...prepared,
        workspaces: prepared.workspaces.map((entry) => {
          const id = typeof entry === 'string' ? entry : entry?.id;
          return id === 'terminal-agent' ? { id, directory: mockWorkspace } : entry;
        }),
      };
    }
    if (Array.isArray(prepared.tabs)) {
      prepared = {
        ...prepared,
        tabs: prepared.tabs.filter((tab) => (typeof tab === 'string' ? tab : tab?.id) !== 'terminal'),
      };
    }
  }
  if (process.env.WANGCAI_TEST_NO_LSP === '1' && Array.isArray(prepared.tabs)) {
    prepared = {
      ...prepared,
      tabs: prepared.tabs.map((tab) => {
        const spec = typeof tab === 'string' ? { id: tab } : tab;
        if (!spec || spec.id !== 'editor') return tab;
        return { ...spec, config: { ...(spec.config ?? {}), lsp: lspOff } };
      }),
    };
  }
  return prepared;
};

module.exports = {
  withWindow: (prefix, lists, body) => shared.withWindow(prefix, prepare(lists), body),
  withHome: (prefix, lists, body, focused) => shared.withHome(prefix, prepare(lists), body, focused),
};
