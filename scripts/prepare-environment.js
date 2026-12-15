'use strict';

// Standalone CN manifest preparation. No Docker socket, game process or panel
// database is needed. Only write inside a new directory under the output mount.
const fs = require('node:fs');
const path = require('node:path');

async function main([manifest, output, defaults, slug = '']) {
  if (!manifest || !output) throw new Error('Usage: prepare-environment.js INDEX OUTPUT [IMAGE_RULES [PACK_SLUG]]');
  if (fs.statSync(manifest).size > 2 * 1024 ** 2) throw new Error('Index exceeds 2 MiB');
  const text = fs.readFileSync(manifest, 'utf8');
  const index = JSON.parse(text);
  const rules = defaults ? JSON.parse(fs.readFileSync(defaults, 'utf8')) : {};
  const root = path.resolve(output);
  fs.mkdirSync(root, { mode: 0o700 });
  process.env.DATA_DIR = root;
  process.env.MSM_REGION = 'CN';
  process.env.MSM_DOWNLOAD_SOURCE = 'auto';
  require('../src/db/migrate').migrate();
  const { dataPath, safeJoin } = require('../src/storage/pathGuard');
  const { prepareIndex, prepareCurseforge } = require('../src/services/downloads/packs');
  const { clientFiles } = require('../src/services/downloads/modrinth');
  const { valid } = require('../src/services/downloads/cache');
  const sources = require('../src/services/downloads/sources');
  const id = 'environment';
  const game = dataPath('servers', id);
  const dir = dataPath('boot');
  for (const p of [game, dir, dataPath('tmp')]) fs.mkdirSync(p, { recursive: true });
  const start = Date.now();
  const record = (row) =>
    fs.appendFileSync(dataPath('downloads.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n');
  const log = (msg) => {
    record({ msg });
    console.log(msg);
  };
  await sources.tracking.run({ serverId: id, log, record, current: () => true }, async () => {
    record({ status: 'begin', files: index.files?.length });
    const cf = index.manifestType === 'minecraftModpack';
    if (cf) require('../src/services/apiKeys').importFromEnvOnce();
    const result = cf
      ? await prepareCurseforge(id, { text, dir, log })
      : await prepareIndex(id, { text, dir, rules, slug, log, exclusions: (idx) => clientFiles({}, idx) });
    if (!result) throw new Error('Expected a Minecraft index with a pinned Forge, NeoForge or Fabric loader');
    const { ready, stage, files, selected, entries = index.files, ...summary } = result;
    const missing = [];
    for (const i of selected) {
      const f = entries[i];
      if (!ready[i]) {
        missing.push(f.path);
        continue;
      }
      const dest = safeJoin(game, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(safeJoin(stage, String(i)), dest, fs.constants.COPYFILE_EXCL);
      if (
        fs.statSync(dest).size !== f.fileSize ||
        !(await valid(dest, f.hashes.sha512 || f.hashes.sha1)) ||
        (f.hashes.sha512 && f.hashes.sha1 && !(await valid(dest, f.hashes.sha1)))
      )
        throw new Error('Invalid file: ' + f.path);
    }
    for (const bind of files)
      fs.copyFileSync(bind.file, safeJoin(dir, path.basename(bind.containerPath)), fs.constants.COPYFILE_EXCL);
    const fabric = summary.loader.TYPE === 'FABRIC';
    const mc = summary.loader.VERSION;
    const serverJar = fabric
      ? '.fabric/server/' + mc + '-server.jar'
      : 'libraries/net/minecraft/server/' + mc + '/server-' + mc + '.jar';
    const report = {
      ...summary,
      elapsedMs: Date.now() - start,
      verified: Object.keys(ready).length,
      missing,
      unhandled: index.files.length - summary.filtered - summary.total,
      installer: files.some((b) => b.containerPath === '/msm/installer.jar'),
      minecraft: fs.existsSync(safeJoin(game, serverJar)),
    };
    record({ status: 'done', ...report });
    fs.writeFileSync(dataPath('report.json'), JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report));
    if (missing.length || report.unhandled || (!fabric && !report.installer) || !report.minecraft) process.exitCode = 2;
  });
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
