'use strict';

// Older installations and uploads predate the shared download cache. Index
// only regular mod files by size, once per boot. Never link a writable game
// file into the cache or serve bytes without checking the published digest.
const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const { dataPath, safeJoin } = require('../../storage/pathGuard');

async function index() {
  const files = new Map();
  let remaining = 30000;
  async function add(file) {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || !stat.size || stat.size > 512 * 1024 ** 2) return;
    const group = files.get(stat.size) || [];
    if (group.length < 16) group.push(file);
    files.set(stat.size, group);
  }
  const db = require('../../db');
  for (const row of db.all("SELECT rel_path FROM library_files WHERE category='mod' LIMIT 10000")) {
    try {
      await add(dataPath(row.rel_path));
    } catch {
      /* removed */
    }
  }
  for (const row of db.all('SELECT id FROM servers WHERE deleted_at IS NULL')) {
    try {
      const dir = dataPath('servers', row.id, 'mods');
      if (!(await fs.lstat(dir)).isDirectory()) continue;
      for (const name of await fs.readdir(dir)) {
        if (!/\.jar$/i.test(name)) continue;
        if (--remaining < 0) return files;
        await add(safeJoin(dir, name)).catch(() => {});
      }
    } catch {
      /* missing or inaccessible instance */
    }
  }
  return files;
}

async function reuse(ctx, size, digest, dest, valid) {
  if (!ctx?.serverId || !Number.isSafeInteger(size) || size <= 0) return false;
  const files = await (ctx.localMods ??= index().catch(() => new Map()));
  for (const candidate of files.get(size) || []) {
    const tmp = dest + '.local';
    try {
      if (!(await valid(candidate, digest))) continue;
      await fs.copyFile(candidate, tmp, constants.COPYFILE_EXCL);
      if ((await fs.stat(tmp)).size !== size || !(await valid(tmp, digest))) continue;
      await fs.rename(tmp, dest);
      return true;
    } catch {
      /* changed while copying, try another source */
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }
  return false;
}

module.exports = { reuse };
