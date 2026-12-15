'use strict';

const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');
const { dataPath, safeJoin } = require('../../storage/pathGuard');
const { forEachEntryBuffer, readZipIndex } = require('../../utils/zip');
const { parseJarMeta } = require('../modIdentify');
const api = require('../modrinthApi');
const { selector } = require('./packRules');

// Only an attributed mod failure, never unrelated mixin warnings or an
// arbitrary client class name elsewhere in the crash report.
function clientFailures(text) {
  const failed = new Set();
  for (const section of text.split(/^-- /m).slice(1)) {
    if (!/^MOD [\w.-]+ --/i.test(section)) continue;
    const file = /^\s*Mod File:\s*(?:\/data\/|\.\/)?(mods\/[^/\\\r\n]+\.jar)\s*$/im.exec(section);
    if (
      file &&
      /^\s*Exception message:\s*java\.lang\.(?:ClassNotFoundException|NoClassDefFoundError): net[./]minecraft[./]client[./]/m.test(
        section
      )
    )
      failed.add(file[1]);
  }
  return failed;
}

async function lastFailure(id) {
  try {
    const dir = dataPath('servers', id, 'crash-reports');
    const latest = (await fs.readdir(dir))
      .filter((n) => /^crash-[\d_.-]+-(?:fml|server)\.txt$/.test(n))
      .sort()
      .pop();
    if (!latest) return null;
    const report = safeJoin(dir, latest);
    const stat = await fs.lstat(report);
    if (!stat.isFile() || stat.size > 4 * 1024 ** 2) return null;
    return { files: clientFailures(await fs.readFile(report, 'utf8')), time: stat.mtimeMs };
  } catch {
    return null;
  }
}

async function inspectOverrides(id, archive, prefixes, env = {}, rules = {}, slug = '') {
  const { entries } = await readZipIndex(archive);
  const names = new Map();
  let budget = 512 * 1024 ** 2;
  for (const prefix of prefixes)
    for (const entry of entries) {
      if (!entry.name.startsWith(prefix)) continue;
      const rel = entry.name.slice(prefix.length);
      if (!/^mods\/[\p{L}\p{N}._ ()[\]+-]{1,240}\.jar$/iu.test(rel)) continue;
      if (entry.size > 64 * 1024 ** 2 || entry.size > budget || names.size >= 500) continue;
      budget -= entry.size;
      names.set(entry.name, rel);
    }
  if (!names.size) return [];
  const report = await lastFailure(id);
  const mods = [];
  const include = selector(rules, slug, env, []);
  await forEachEntryBuffer(
    archive,
    (n) => names.has(n),
    async ({ name, buffer }) => {
      const path = names.get(name);
      if (include({ path, env: { server: 'unsupported' } })) return;
      const sha1 = createHash('sha1').update(buffer).digest('hex');
      const digest = createHash('sha256').update(buffer).digest('hex');
      let client = (await parseJarMeta(buffer))?.clientOnly === true;
      if (report?.files.has(path)) {
        const file = dataPath('servers', id, path);
        const stat = await fs.lstat(file).catch(() => null);
        if (
          stat?.isFile() &&
          stat.mtimeMs <= report.time &&
          stat.size === buffer.length &&
          (await require('./cache').valid(file, digest))
        )
          client = true;
      }
      mods.push({ path, name, sha1, digest, client });
    },
    { maxEntryBytes: 64 * 1024 ** 2 }
  );
  const hashes = mods.filter((m) => !m.client).map((m) => m.sha1);
  const versions = hashes.length ? await api.getVersionsByHashes(hashes).catch(() => ({})) : {};
  const ids = Object.values(versions).map((v) => v.project_id);
  const projects = ids.length ? await api.getProjectsBulk(ids).catch(() => ({})) : {};
  return mods.filter((m) => m.client || projects[versions[m.sha1]?.project_id]?.server_side === 'unsupported');
}
module.exports = { inspectOverrides, clientFailures };
