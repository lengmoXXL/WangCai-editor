const { after } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

// A data directory of its own for a test file, outside the source tree, taken away when the file's tests end.
module.exports = (name) => {
  const directory = mkdtempSync(join(tmpdir(), `wangcai-editor-${name}-`));
  after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
