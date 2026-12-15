'use strict';

// Keep the original pack and loader pins. Only cache public files with a
// published digest. The helper still selects, installs and tracks pack files.
const fs = require('node:fs');
const { dataPath, safeJoin } = require('../../storage/pathGuard');
const { readEntryBuffers } = require('../../utils/zip');
const api = require('../modrinthApi');
const sources = require('./sources');
const cache = require('./cache');
const install = require('./install');
const { mapped } = require('./platform');
const packRules = require('./packRules');

function loaderEnv(deps, env) {
  const loaders = ['forge', 'neoforge', 'fabric-loader'].filter((k) => deps?.[k]);
  if (loaders.length !== 1 || deps['quilt-loader'] || !/^\d+\.\d+(?:\.\d+)?$/.test(deps.minecraft)) return null;
  const key = loaders[0],
    v = deps[key];
  const type = key === 'fabric-loader' ? 'FABRIC' : key.toUpperCase();
  if (
    typeof v !== 'string' ||
    !/^\d+(?:\.\d+){2,3}(?:-beta)?$/.test(v) ||
    (env.MODRINTH_LOADER && env.MODRINTH_LOADER.toUpperCase() !== type) ||
    (env.VERSION && env.VERSION !== 'LATEST' && env.VERSION !== deps.minecraft) ||
    env[type + '_INSTALLER'] ||
    env[type + '_INSTALLER_URL']
  )
    return null;
  return { TYPE: type, VERSION: deps.minecraft, [type === 'FABRIC' ? 'FABRIC_LOADER_VERSION' : type + '_VERSION']: v };
}

function publicArtifact(f, url, limit) {
  const route = mapped(url);
  const digest = f.hashes?.sha512 || f.hashes?.sha1;
  if (!route || !/^(?:[0-9a-f]{128}|[0-9a-f]{40})$/.test(digest)) return null;
  return { ...route, digest, limit };
}

function active() {
  return sources.tracking.getStore()?.current() !== false;
}
async function prepare(id, env, dir, exclusions, log) {
  if (
    !sources.policy().domestic ||
    env.PROXY ||
    /^(?:true|yes|on|1)$/i.test(env.MODRINTH_FORCE_MODLOADER_REINSTALL || env.FORCE_MODLOADER_REINSTALL)
  )
    return [];
  const version = await api.getVersion(env.MODRINTH_VERSION);
  const file = api.primaryFile(version);
  if (version.id !== env.MODRINTH_VERSION || !file?.filename?.endsWith('.mrpack') || file.size > 512 * 1024 ** 2)
    return [];
  const artifact = publicArtifact(file, file.url, 512 * 1024 ** 2);
  if (!artifact) return [];
  const project = await api.getProject(env.MODRINTH_MODPACK);
  if (project.project_type !== 'modpack' || project.id !== version.project_id) return [];
  log('Downloading modpack ' + project.slug + ' ' + version.id);
  const archive = await cache.artifact(artifact);
  const indexName = 'modrinth.index.json';
  const entries = await readEntryBuffers(archive, (n) => n === indexName, {
    maxEntryBytes: 2 * 1024 ** 2,
    maxTotalBytes: 2 * 1024 ** 2,
  });
  const index = JSON.parse(entries.get(indexName).toString('utf8'));
  const loader = loaderEnv(index.dependencies, env);
  if (!loader || index.game !== 'minecraft' || !Array.isArray(index.files) || index.files.length > 2000 || !active())
    return [];
  const root = dataPath('servers', id);
  const stage = safeJoin(dir, 'pack');
  fs.mkdirSync(stage, { recursive: true });
  const plan = {
    project: { id: project.id, slug: project.slug, title: project.title, project_type: 'modpack' },
    version: {
      id: version.id,
      project_id: version.project_id,
      version_number: version.version_number,
      name: version.name,
      version_type: version.version_type,
      files: [file],
    },
    loader,
    files: {},
  };
  const [rules, excluded] = await Promise.all([packRules.imageRules(id, env, log), exclusions(index)]);
  if (!active()) return [];
  const include = packRules.selector(rules, project.slug, env, excluded);
  let filtered = 0;
  const work = [];
  let budget = 4 * 1024 ** 3;
  for (const [i, f] of index.files.entries()) {
    if (!f || typeof f.path !== 'string' || !/^(mods|resourcepacks|shaderpacks)\/[^/\\\0]+\.(jar|zip)$/i.test(f.path))
      continue;
    if (!include(f)) {
      filtered++;
      continue;
    }
    const limit = f.fileSize;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512 * 1024 ** 2 || limit > budget) continue;
    const spec = publicArtifact(f, f.downloads?.[0], limit);
    if (!spec) continue;
    const target = safeJoin(root, f.path);
    if (fs.existsSync(target)) continue; // same skip-existing contract as mc-image-helper
    budget -= limit;
    work.push({ i, spec: { ...spec, partial: safeJoin(root, f.path + '.download') } });
  }
  log('Pack files filtered before download: ' + filtered);
  let done = 0,
    failures = 0;
  const total = work.length;
  async function worker() {
    while (active() && work.length && failures < 6) {
      const { i, spec } = work.shift();
      try {
        const local = await cache.artifact(spec);
        if (!active()) return;
        fs.linkSync(local, safeJoin(stage, String(i)));
        plan.files[i] = true;
      } catch (err) {
        failures++;
        log('Using original pack URL for file ' + i + ' (' + (err.code || err.name) + ')');
      }
      log('Downloading mods ' + ++done + '/' + total);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  if (!active()) return [];
  const files = await install.prepare({ id }, loader, log);
  if (!active()) return [];
  fs.linkSync(archive, safeJoin(stage, 'original.mrpack'));
  fs.writeFileSync(safeJoin(stage, 'plan.json'), JSON.stringify(plan));
  log(
    'Verified pack files: ' + Object.keys(plan.files).length + '/' + total + '; ' + loader.TYPE + ' ' + loader.VERSION
  );
  return files;
}
module.exports = { loaderEnv, prepare, publicArtifact };
