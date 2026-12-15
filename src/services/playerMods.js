'use strict';

// Retain identifiers, not arbitrary pack URLs, uploaded jars or override files.
// The exporter resolves these through the same exact hash checks as installed mods.
const fs = require('node:fs');
const { dataPath } = require('../storage/pathGuard');
const httpError = require('../utils/httpError');

function read(id) {
  try {
    return JSON.parse(fs.readFileSync(dataPath('imports', id, 'players.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return {};
  }
}

function save(id, delta) {
  const dir = dataPath('imports', id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = dataPath('imports', id, 'players.json');
  fs.writeFileSync(path + '.tmp', JSON.stringify({ ...read(id), ...delta }), { mode: 0o600 });
  fs.renameSync(path + '.tmp', path);
}

function list(manifest, files) {
  const mods = files.filter(
    (f) => /^mods\/[^/\\:\x00-\x1f]{1,240}\.jar$/i.test(f.path) && f.clientEnv !== 'unsupported'
  );
  return {
    mc: manifest.mcVersion,
    loader: manifest.loader,
    files: mods.map((f) => ({
      name: f.path.slice(5),
      sha1: /^[a-f0-9]{40}$/.test(f.sha1) ? f.sha1 : null,
      sha512: /^[a-f0-9]{128}$/.test(f.sha512) ? f.sha512 : null,
      optional: f.clientEnv === 'optional',
    })),
  };
}

function remember(id, manifest, clientOnly) {
  const automatic = list(manifest, clientOnly);
  const serverOnly = manifest.files
    .filter((f) => f.clientEnv === 'unsupported')
    .map((f) => f.sha1 || f.sha512)
    .filter((hash) => /^(?:[a-f0-9]{40}|[a-f0-9]{128})$/.test(hash));
  save(id, { automatic: { ...automatic, serverOnly } });
}

function rememberEmbedded(id, manifest, files) {
  save(id, { embedded: list(manifest, files) });
}

function matches(group, mc, loader) {
  return (!group.mc || !mc || group.mc === mc) && (!group.loader || !loader || group.loader === loader);
}

function curseforgeFile(e) {
  return {
    path: 'mods/' + (e.fileName || 'curseforge-' + e.fileId + '.jar'),
    sha1: e.downloadable ? require('../utils/contentHashes').fromCurseforge(e.hashes).sha1 : null,
    clientEnv: e.required ? 'required' : 'optional',
  };
}

// CF manifests do not declare sides. Only act on a positive match for the
// same published file. A registry outage must not block a CF installation.
async function splitCurseforge(entries, env = {}) {
  const force = new Set(String(env.CF_FORCE_INCLUDE_MODS || '').split(/[,\s]+/));
  const candidates = entries.filter((e) => !force.has(String(e.projectId)) && !force.has(e.slug));
  const hashes = candidates.map((e) => curseforgeFile(e).sha1).filter((h) => /^[a-f0-9]{40}$/.test(h));
  const clientOnly = [];
  const excluded = new Set();
  if (hashes.length) {
    const api = require('./modrinthApi');
    try {
      const versions = await api.getVersionsByHashes(hashes);
      const ids = Object.values(versions).map((v) => v.project_id);
      const projects = ids.length ? await api.getProjectsBulk(ids) : {};
      for (const e of candidates) {
        const file = curseforgeFile(e);
        const version = versions[file.sha1];
        if (!version?.files?.some((f) => f.hashes?.sha1 === file.sha1)) continue;
        const project = projects[version.project_id];
        if (project?.server_side !== 'unsupported' || project.client_side === 'unsupported') continue;
        clientOnly.push(file);
        excluded.add(e.projectId);
      }
    } catch {
      // Keep the original entries if the optional cross-platform lookup fails.
      return { items: entries, clientOnly: [], excluded: new Set() };
    }
  }
  return { items: entries.filter((e) => !excluded.has(e.projectId)), clientOnly, excluded };
}

async function supplement(server, zipPath) {
  const importer = require('./contentZip');
  const { type, manifest } = await importer.inspect(zipPath);
  if (!['mrpack', 'curseforge-pack'].includes(type)) throw httpError(400, 'Upload a Modrinth or CurseForge manifest.');
  const loader = require('./mods').loaderOf(server);
  const installed = loader && require('./loaderPin').readInstalled(server.id, loader);
  const mc = installed?.mcVersion || (/^(LATEST|SNAPSHOT)$/.test(server.mc_version) ? null : server.mc_version);
  if (!matches({ mc: manifest.mcVersion, loader: manifest.loader }, mc, loader))
    throw httpError(400, 'The player manifest targets another Minecraft version or loader.');
  let files = manifest.files;
  if (type === 'curseforge-pack') {
    const entries = await importer.resolveManifestEntries(files);
    files = entries.map(curseforgeFile);
  }
  const extra = list(manifest, files);
  if (!extra.files.length) throw httpError(400, 'No client mods found in this manifest.');
  save(server.id, { extra });
  return extra.files.length;
}

module.exports = { splitCurseforge, read, save, remember, rememberEmbedded, supplement, matches };
