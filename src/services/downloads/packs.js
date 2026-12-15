'use strict';

// Keep the original pack and loader pins. Only cache public files with a
// published digest. The helper still selects, installs and tracks pack files.
const fs = require('node:fs');
const { dataPath, safeJoin } = require('../../storage/pathGuard');
const { readEntryBuffers } = require('../../utils/zip');
const api = require('../modrinthApi');
const sources = require('./sources');
const cache = require('./cache');
const segments = require('./segments');
const install = require('./install');
const { mapped } = require('./platform');
const packRules = require('./packRules');
const httpError = require('../../utils/httpError');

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
  const [route, ...alternatives] = require('./platform').routes(url, f.downloads);
  const digest = f.hashes?.sha512 || f.hashes?.sha1;
  if (!route || !/^(?:[0-9a-f]{128}|[0-9a-f]{40})$/.test(digest)) return null;
  return { ...route, alternatives, digest, limit, size: f.fileSize || f.size };
}

// Both catalog previews and native pack boots use the same pinned release.
// Never accept a browser-supplied download URL or substitute a newer version.
async function catalogRelease(platform, ref, versionId) {
  const limit = 512 * 1024 ** 2;
  let project, version, file, digest;
  if (platform === 'modrinth') {
    version = await api.getVersion(versionId);
    project = await api.getProject(ref);
    if (version.id !== versionId || project.project_type !== 'modpack' || project.id !== version.project_id)
      throw httpError(400, 'This version does not belong to the selected modpack.');
    file = api.primaryFile(version);
    if (!file?.filename?.endsWith('.mrpack')) throw httpError(422, 'No Modrinth pack archive for this version.');
    digest = file.hashes?.sha512 || file.hashes?.sha1;
  } else if (platform === 'curseforge') {
    const cf = require('../curseforgeApi');
    project = await cf.getMod(Number(ref));
    if (project?.classId !== 4471 || String(project.modId) !== ref)
      throw httpError(400, 'Select a CurseForge modpack project.');
    const release = await cf.getFile(project.modId, Number(versionId));
    if (release?.modId !== project.modId || String(release.fileId) !== versionId)
      throw httpError(400, 'This file does not belong to the selected modpack.');
    if (!release.downloadUrl) throw httpError(403, 'The author requires a manual download. Import the exported ZIP.');
    file = { url: release.downloadUrl, size: release.fileLength };
    digest = require('../../utils/contentHashes').fromCurseforge(release.hashes).sha1;
  } else throw httpError(400, 'Unsupported pack platform.');
  if (
    (file.size != null && (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > limit)) ||
    !/^(?:[a-f0-9]{40}|[a-f0-9]{128})$/.test(digest)
  )
    throw httpError(422, 'Missing pack checksum or invalid archive size.');
  const u = URL.parse(file.url);
  if (
    !u ||
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !(platform === 'modrinth'
      ? u.host === 'cdn.modrinth.com'
      : ['edge.forgecdn.net', 'mediafilez.forgecdn.net'].includes(u.host))
  )
    throw httpError(422, 'Import this pack manually using its archive.');
  return { project, version, file, digest, limit };
}

async function catalogIndex(platform, ref, versionId) {
  const { project, file, digest } = await catalogRelease(platform, ref, versionId);
  const name = platform === 'modrinth' ? 'modrinth.index.json' : 'manifest.json';
  const archive = safeJoin(cache.cacheDir(), digest + '.jar');
  if (await cache.valid(archive, digest)) {
    const entries = await readEntryBuffers(archive, (n) => n === name, {
      maxEntryBytes: 2 * 1024 ** 2,
      maxTotalBytes: 2 * 1024 ** 2,
    });
    if (entries.has(name)) return { project, text: entries.get(name).toString('utf8') };
  }
  const text = (await readCatalogIndex(file, name, digest))?.text;
  if (!text) throw httpError(422, 'Cannot read this manifest separately. Use the full archive or upload the manifest.');
  return { project, text };
}

async function readCatalogIndex(file, name, digest) {
  const db = require('../../db');
  const key = 'pack-index:' + name + ':' + digest;
  const hit = db.get('SELECT value_json FROM api_cache WHERE key=?', key);
  if (hit) return JSON.parse(hit.value_json);
  return sources.singleFlight(key, async () => {
    const result = await require('./earlyIndex').remoteIndex(file, name);
    if (result)
      db.run(
        "INSERT OR REPLACE INTO api_cache(key,value_json,fetched_at) VALUES(?,?,datetime('now'))",
        key,
        JSON.stringify(result)
      );
    return result;
  });
}

async function catalogArchive(platform, ref, versionId, log = (_msg) => {}, onBlock = null, dir = null) {
  const { project, version, file, digest, limit } = await catalogRelease(platform, ref, versionId);
  // Keep the original installer/manifest contract. Only build a tiny local
  // ZIP if the directory proves every omitted file is irrelevant to servers.
  if (dir && file.size > 128 * 1024 && !fs.existsSync(safeJoin(cache.cacheDir(), digest + '.jar'))) {
    const mr = platform === 'modrinth';
    const name = mr ? 'modrinth.index.json' : 'manifest.json';
    const result = await readCatalogIndex(file, name, digest).catch(() => null);
    if (result?.names) {
      const importer = require('../contentZip');
      const prefixes = mr
        ? ['overrides/', 'server-overrides/']
        : [importer.parsePackManifest(result.text).overridesPrefix];
      const bundled = result.names.filter(
        (n) => !n.endsWith('/') && prefixes.some((p) => n.toLowerCase().startsWith(p.toLowerCase()))
      );
      if (!bundled.length) {
        const archive = safeJoin(dir, 'manifest.zip');
        await fs.promises.writeFile(archive, result.text);
        await importer.wrapIndex(archive);
        log('MSM is installing from the pinned manifest without downloading the full archive');
        return { project, version, file, archive };
      }
      log('Server overrides in the archive: ' + bundled.length);
      if (onBlock) onBlock(null, 0, project.slug, version, result.text);
    }
  }
  log('Downloading modpack ' + project.slug + ' ' + versionId);
  const archive = await cache.artifact({
    ...(mapped(file.url) || { url: file.url, mirrorPath: '' }),
    digest,
    limit,
    size: file.size,
    onBlock:
      platform === 'modrinth' && onBlock ? (bytes, offset) => onBlock(bytes, offset, project.slug, version) : null,
  });
  return { project, version, file, archive };
}

function active() {
  return sources.tracking.getStore()?.current() !== false;
}
// Resolve only registry-confirmed dependencies, never arbitrary URLs from a
// partial archive. Full archive verification remains the commit boundary.
async function warmMods(id, env, text, slug, version, running, log) {
  const importer = require('../contentZip');
  const manifest = importer.parseMrpackIndex(text);
  if (!loaderEnv(JSON.parse(text).dependencies, env)) return;
  const pins = new Set(
    (version.dependencies || [])
      .filter((d) => d.dependency_type === 'embedded' && d.version_id)
      .map((d) => d.project_id + '/' + d.version_id)
  );
  if (!pins.size) return;
  const rules = await packRules.imageRules(id, env, log);
  const include = packRules.selector(rules, slug, env, []);
  const { items } = await importer.resolveMrpackEntries(manifest.files, include);
  const queue = items
    .filter(
      (item) =>
        item.registryFile &&
        pins.has(item.projectId + '/' + item.versionId) &&
        item.hashes.sha512 &&
        Number.isSafeInteger(item.size) &&
        item.size > 0 &&
        item.size <= 512 * 1024 ** 2 &&
        /^mods\/[^/]+\.jar$/i.test(item.path)
    )
    .sort((a, b) => b.size - a.size);
  if (!running() || !queue.length) return;
  log('MSM resolved ' + queue.length + ' pinned mods while downloading the pack');
  let budget = 4 * 1024 ** 3,
    errors = 0;
  async function worker(smallOnly) {
    while (running() && queue.length && errors < 4) {
      // Give small files their own lane, even while a large file is slow.
      if (smallOnly && queue.at(-1).size >= segments.MIN) break;
      const item = smallOnly ? queue.pop() : queue.shift();
      if (item.size > budget || item.hashes.sha512 === api.primaryFile(version)?.hashes?.sha512) continue;
      const route = mapped(item.downloadUrl);
      if (!route) continue;
      budget -= item.size;
      try {
        await cache.artifact({
          ...route,
          digest: item.hashes.sha512,
          size: item.size,
          limit: item.size,
          allowSegments: true,
        });
      } catch {
        errors++;
      }
    }
  }
  await Promise.all([worker(false), worker(true)]);
}

async function prepare(id, env, dir, exclusions, log) {
  if (
    !sources.policy().domestic ||
    env.PROXY ||
    /^(?:true|yes|on|1)$/i.test(env.MODRINTH_FORCE_MODLOADER_REINSTALL || env.FORCE_MODLOADER_REINSTALL)
  )
    return [];
  let warming,
    finished = false;
  const onBlock = (bytes, offset, slug, version, direct = null) => {
    if (warming || !active()) return;
    const text = direct || require('./earlyIndex').partialIndex(bytes, offset);
    if (text)
      warming = warmMods(id, env, text, slug, version, () => !finished && active(), log).catch(() =>
        log('Waiting for verified pack index')
      );
  };
  let release;
  try {
    release = await catalogArchive('modrinth', env.MODRINTH_MODPACK, env.MODRINTH_VERSION, log, onBlock, dir);
  } finally {
    finished = true;
    // Do not stall the verified queue behind speculative network reads.
    // The cache joins in-flight work by digest when each item is needed.
  }
  const { project, version, file, archive } = release;
  const indexName = 'modrinth.index.json';
  const entries = await readEntryBuffers(archive, (n) => n === indexName, {
    maxEntryBytes: 2 * 1024 ** 2,
    maxTotalBytes: 2 * 1024 ** 2,
  });
  const text = entries.get(indexName).toString('utf8');
  const result = await prepareIndex(id, { text, slug: project.slug, dir, exclusions, log, env });
  if (!result) return [];
  const { stage } = result;
  const ignored = await require('./overrides').inspectOverrides(
    id,
    archive,
    ['overrides/', 'server-overrides/'],
    env,
    result.rules,
    project.slug
  );
  for (const item of ignored) log('Client-only override: ' + item.path);
  if (active()) require('../playerMods').rememberEmbedded(id, require('../contentZip').parseMrpackIndex(text), ignored);
  const plan = {
    ignored,
    project: { id: project.id, slug: project.slug, title: project.title, project_type: 'modpack' },
    version: {
      id: version.id,
      project_id: version.project_id,
      version_number: version.version_number,
      name: version.name,
      version_type: version.version_type,
      files: [file],
    },
    loader: result.loader,
    files: result.ready,
  };
  fs.linkSync(archive, safeJoin(stage, 'original.mrpack'));
  fs.writeFileSync(safeJoin(stage, 'plan.json'), JSON.stringify(plan));
  return result.files;
}

// The manifest alone is enough to resolve pinned files and prepare the loader.
// Keep archive overrides and the native helper's install plan in prepare().
async function prepareIndex(id, { text, slug, dir, exclusions, log, env = {}, rules = null }) {
  const index = JSON.parse(text);
  const loader = loaderEnv(index.dependencies, env);
  if (!loader || index.game !== 'minecraft' || !Array.isArray(index.files) || index.files.length > 2000 || !active())
    return null;
  const root = dataPath('servers', id);
  const stage = safeJoin(dir, 'pack');
  fs.mkdirSync(stage, { recursive: true });
  const [defaults, excluded] = await Promise.all([rules ?? packRules.imageRules(id, env, log), exclusions(index)]);
  if (!active()) return null;
  const include = packRules.selector(defaults, slug, env, excluded);
  let filtered = 0;
  const candidates = [];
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
    if (!Array.isArray(f.downloads) || !f.downloads.length) continue;
    const target = safeJoin(root, f.path);
    if (fs.existsSync(target)) continue; // same skip-existing contract as mc-image-helper
    budget -= limit;
    candidates.push({ i, path: f.path, size: limit });
  }
  // Resolve only missing, eligible files using the same MSM importer as
  // uploaded packs. Keep the pack installer in charge of the final filenames
  // and manifest instead of registering a second, user-managed overlay.
  const importer = require('../contentZip');
  const wanted = new Set(candidates.map((item) => item.path));
  const manifest = importer.parseMrpackIndex(text);
  const { items, clientOnly } = await importer.resolveMrpackEntries(manifest.files.filter((f) => wanted.has(f.path)));
  const clientPaths = new Set(clientOnly.map((f) => f.path));
  const work = candidates.filter(
    ({ path }) => !clientPaths.has(path) || include({ path, env: { server: 'unsupported' } })
  );
  filtered += candidates.length - work.length;
  log('Pack files filtered before download: ' + filtered);
  const resolved = new Map(
    items.filter((item) => item.registryFile && item.projectId && item.versionId).map((item) => [item.path, item])
  );
  for (const row of work) {
    const f = index.files[row.i];
    const item = resolved.get(row.path);
    if (item && (item.hashes.sha512 || item.hashes.sha1) === (f.hashes?.sha512 || f.hashes?.sha1))
      row.download = importer.mrpackDownload(item);
    else row.spec = publicArtifact(f, f.downloads[0], row.size);
  }
  const result = await stageFiles(id, { work, stage, loader, filtered, log });
  if (result && active()) {
    const extras = manifest.files.filter(
      (f) => !include({ path: f.path, env: { server: f.serverEnv } }) || clientPaths.has(f.path)
    );
    require('../playerMods').remember(id, manifest, extras);
  }
  return result && { ...result, rules: defaults };
}

// A CurseForge manifest pins (project, file) pairs rather than URLs. Respect
// file distribution permissions and never manufacture a CDN link for a gap.
async function prepareCurseforge(id, { text, dir, log, env = {} }) {
  const importer = require('../contentZip');
  const manifest = importer.parsePackManifest(text);
  const key = manifest.loader === 'fabric' ? 'fabric-loader' : manifest.loader;
  const loader = loaderEnv({ minecraft: manifest.mcVersion, [key]: manifest.loaderVersion }, {});
  if (!loader) return null;
  const players = require('../playerMods');
  const { items, clientOnly, excluded } = await players.splitCurseforge(
    await importer.resolveManifestEntries(manifest.files),
    env
  );
  const entries = [];
  const work = [];
  const names = new Set();
  let filtered = clientOnly.length;
  let budget = 4 * 1024 ** 3;
  for (const [i, item] of items.entries()) {
    if (!item.required) {
      filtered++;
      continue;
    }
    const label = item.projectId + '/' + item.fileId;
    const { meta, downloadUrl } = importer.curseforgeDownload(item);
    const size = item.size;
    const path = 'mods/' + item.fileName;
    const usable =
      item.downloadable &&
      typeof item.fileName === 'string' &&
      /^[^/\\\0]+\.jar$/i.test(item.fileName) &&
      Number.isSafeInteger(size) &&
      size > 0 &&
      size <= 512 * 1024 ** 2 &&
      size <= budget &&
      /^[0-9a-f]{40}$/.test(meta.expectedHashes.sha1) &&
      !names.has(path);
    entries[i] = { path: usable ? path : label, fileSize: size, hashes: meta.expectedHashes };
    if (!usable) {
      work.push({ i, path: label, size: 0 });
      continue;
    }
    names.add(path);
    budget -= size;
    work.push({ i, path, size, download: { meta, downloadUrl } });
  }
  const stage = safeJoin(dir, 'pack');
  fs.mkdirSync(stage, { recursive: true });
  const result = await stageFiles(id, { work, stage, loader, filtered, log });
  if (result && active()) {
    players.remember(id, manifest, clientOnly);
    if (excluded.size) fs.writeFileSync(safeJoin(stage, 'cf-client-mods'), [...excluded].join(','));
  }
  return result && { ...result, entries };
}

function pinnedCurseforge(env) {
  return (
    (env.TYPE === 'AUTO_CURSEFORGE' || env.MODPACK_PLATFORM === 'AUTO_CURSEFORGE') &&
    /^[a-zA-Z0-9_-]+$/.test(env.CF_SLUG || '') &&
    /^[1-9]\d{0,14}$/.test(env.CF_FILE_ID || '') &&
    !env.CF_DOWNLOADS_REPO &&
    !env.CF_MODPACK_ZIP &&
    !env.CF_MODPACK_MANIFEST &&
    !env.CF_PAGE_URL &&
    !env.PROXY
  );
}

// The native helper reads CF_MODPACK_ZIP and checks CF_DOWNLOADS_REPO/mods
// before network downloads. Leave restricted or unresolved files to it.
async function prepareNativeCurseforge(id, env, dir, log) {
  const cf = require('../curseforgeApi');
  const project = await cf.getModBySlug(env.CF_SLUG);
  if (!project || project.slug !== env.CF_SLUG || project.classId !== 4471) return [];
  const { archive } = await catalogArchive('curseforge', String(project.modId), String(env.CF_FILE_ID), log, null, dir);
  const entries = await readEntryBuffers(archive, (n) => n === 'manifest.json', {
    maxEntryBytes: 2 * 1024 ** 2,
    maxTotalBytes: 2 * 1024 ** 2,
  });
  const text = entries.get('manifest.json')?.toString('utf8');
  if (!text || !active()) return [];
  const result = await prepareCurseforge(id, { text, dir, log, env });
  if (!result || !active()) return [];
  const repo = safeJoin(result.stage, 'downloads');
  fs.mkdirSync(safeJoin(repo, 'mods'), { recursive: true });
  for (const i of Object.keys(result.ready)) {
    fs.linkSync(safeJoin(result.stage, i), safeJoin(repo, result.entries[i].path));
  }
  const manifest = require('../contentZip').parsePackManifest(text);
  const ignored = await require('./overrides').inspectOverrides(id, archive, [manifest.overridesPrefix], env);
  if (active()) require('../playerMods').rememberEmbedded(id, manifest, ignored);
  if (ignored.length) fs.writeFileSync(safeJoin(result.stage, 'cf-excludes'), ignored.map((m) => m.path).join(','));
  fs.linkSync(archive, safeJoin(result.stage, 'curseforge.zip'));
  return result.files;
}

async function stageFiles(id, { work, stage, loader, filtered, log }) {
  const root = dataPath('servers', id);
  const ready = {};
  const matched = work.filter((row) => row.download).length;
  log('MSM matched ' + matched + ' pinned mod files for download');
  let done = 0,
    failures = 0;
  const selected = work.map(({ i }) => i);
  const total = work.length;
  async function worker(smallOnly = false) {
    while (active() && work.length && failures < 6) {
      if (smallOnly && work.at(-1).size >= segments.MIN) return;
      const { i, path, size, download, spec } = smallOnly ? work.pop() : work.shift();
      const allowSegments = !smallOnly;
      try {
        if (!download && !spec) {
          log('No verified public file for entry ' + i);
          done++;
          continue;
        }
        const partial = safeJoin(root, path + '.download');
        const dest = safeJoin(stage, String(i));
        if (download) {
          const { downloadUrl, meta } = download;
          const digest = meta.expectedHashes.sha512 || meta.expectedHashes.sha1;
          // Pack assets need no UI icon fetch. Preserve the manifest's size ceiling.
          const file = await require('../library').downloadToLibrary(
            downloadUrl,
            { ...meta, iconUrl: null, size },
            { serverId: id, partial, allowSegments }
          );
          if (!active()) return;
          await fs.promises.copyFile(dataPath(file.rel_path), dest, fs.constants.COPYFILE_EXCL);
          if (!(await cache.valid(dest, digest))) throw new Error('Library content changed');
        } else {
          const local = await cache.artifact({ ...spec, partial, allowSegments });
          if (!active()) return;
          fs.linkSync(local, dest);
        }
        ready[i] = true;
      } catch (err) {
        failures++;
        log('Could not prepare file ' + i + ' (' + (err.code || err.name) + ')');
      }
      log('Downloading mods ' + ++done + '/' + total);
    }
  }
  // Two large transfers may use ranges. Reserve two workers for small
  // files so an in-flight prefetch cannot hold the remaining manifest.
  work.sort((a, b) => b.size - a.size);
  await Promise.all([worker(), worker(), worker(true), worker(true)]);
  if (!active()) return null;
  const files = await install.prepare({ id }, loader, log);
  if (!active()) return null;
  log('Verified pack files: ' + Object.keys(ready).length + '/' + total + '; ' + loader.TYPE + ' ' + loader.VERSION);
  return { stage, files, ready, selected, total, loader, filtered, matched };
}
module.exports = {
  pinnedCurseforge,
  prepareNativeCurseforge,
  catalogArchive,
  catalogIndex,
  loaderEnv,
  prepare,
  prepareIndex,
  prepareCurseforge,
  publicArtifact,
};
