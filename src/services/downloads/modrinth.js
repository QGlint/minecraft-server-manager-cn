'use strict';

const api = require('../modrinthApi');

const guard = require('../../utils/urlGuard');
const db = require('../../db');
const { crc32, inflateRawSync } = require('node:zlib');

const WINDOW = 128 * 1024;
const INDEX_LIMIT = 2 * 1024 * 1024;
const literalPath = /^(?:mods|resourcepacks|shaderpacks)\/[\p{L}\p{N}._ ()[\]+-]{1,240}\.(?:jar|zip)$/iu;

// Read only a complete leading modrinth.index.json entry, never extract the
// archive. File names in a pack can differ from the original release names.
// Other ZIP layouts and servers without Range support use release metadata.
function indexPaths(bytes) {
  if (bytes.length < 30 || bytes.readUInt32LE(0) !== 0x04034b50 || bytes.readUInt16LE(6) & 9) return null;
  const nameEnd = 30 + bytes.readUInt16LE(26);
  if (bytes.toString('utf8', 30, nameEnd) !== 'modrinth.index.json') return null;
  const start = nameEnd + bytes.readUInt16LE(28);
  const end = start + bytes.readUInt32LE(18);
  const size = bytes.readUInt32LE(22);
  const method = bytes.readUInt16LE(8);
  if (end > bytes.length || size > INDEX_LIMIT || ![0, 8].includes(method)) return null;
  const compressed = bytes.subarray(start, end);
  const data = method === 8 ? inflateRawSync(compressed, { maxOutputLength: INDEX_LIMIT }) : compressed;
  if (data.length !== size || crc32(data) !== bytes.readUInt32LE(14)) return null;
  const index = JSON.parse(data.toString('utf8'));
  return pathsFromIndex(index);
}

function pathsFromIndex(index) {
  if (index.game !== 'minecraft' || !Array.isArray(index.files) || index.files.length > 2000) return null;
  const entries = [];
  for (const file of index.files) {
    if (typeof file?.path !== 'string' || !literalPath.test(file.path)) continue;
    const match = /^https:\/\/cdn\.modrinth\.com\/data\/([a-zA-Z0-9]{8})\/versions\//.exec(file.downloads?.[0]);
    if (match) entries.push({ project: match[1], path: file.path });
  }
  return entries.length ? entries : null;
}

async function packPaths(version) {
  const file = api.primaryFile(version);
  if (
    !file ||
    !/^https:\/\/cdn\.modrinth\.com\/data\//.test(file.url) ||
    !file.filename.endsWith('.mrpack') ||
    !/^[a-f0-9]{40}$/.test(file.hashes?.sha1) ||
    !Number.isSafeInteger(file.size) ||
    file.size <= 0
  )
    return null;
  const key = 'modrinth-index:' + file.hashes.sha1;
  const hit = db.get('SELECT value_json FROM api_cache WHERE key=?', key);
  if (hit) return JSON.parse(hit.value_json);
  const length = Math.min(WINDOW, file.size);
  const range = 'bytes=0-' + (length - 1);
  const res = await guard.safeFetch(file.url, {
    httpsOnly: true,
    headers: { Range: range, 'User-Agent': 'MinecraftServerManager/0.1 (self-hosted panel; contact via repo)' },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status !== 206 || res.headers.get('content-range') !== 'bytes 0-' + (length - 1) + '/' + file.size) {
    await res.body.cancel();
    return null;
  }
  const chunks = [];
  let count = 0;
  for await (const chunk of res.body) {
    count += chunk.length;
    if (count > length) return null;
    chunks.push(chunk);
  }
  const paths = indexPaths(Buffer.concat(chunks));
  if (paths)
    db.run(
      "INSERT OR REPLACE INTO api_cache(key,value_json,fetched_at) VALUES(?,?,datetime('now'))",
      key,
      JSON.stringify(paths)
    );
  return paths;
}

// Leave local files, custom API servers and unpinned versions to the installer.
function pinnedPack(env) {
  return (
    (env.TYPE === 'MODRINTH' || env.MODPACK_PLATFORM === 'MODRINTH') &&
    !env.MODRINTH_API_BASE_URL &&
    /^[a-zA-Z0-9_-]+$/.test(env.MODRINTH_MODPACK || '') &&
    /^[a-zA-Z0-9]{8}$/.test(env.MODRINTH_VERSION || '')
  );
}

// Some packs declare every entry server-required. Resolve the pack's pinned
// dependencies in batches. Never exclude a whole project by a fuzzy slug.
async function clientFiles(env, index = null) {
  let paths = index && pathsFromIndex(index);
  if (!paths && index && !env.MODRINTH_VERSION) return [];
  if (!paths) {
    const version = await api.getVersion(env.MODRINTH_VERSION);
    if (version.id !== env.MODRINTH_VERSION) return [];
    if (!index) paths = await packPaths(version).catch(() => null);
    if (!paths) return bounded(await releaseFiles(version));
  }
  const projects = await api.getProjectsBulk(paths.map((f) => f.project));
  return bounded(paths.filter((f) => projects[f.project]?.server_side === 'unsupported').map((f) => f.path));
}

function bounded(result) {
  return Buffer.byteLength(result.join(',')) <= 64000 ? result : [];
}

async function releaseFiles(version) {
  const deps = (version.dependencies || []).filter(
    (d) =>
      d.dependency_type !== 'incompatible' &&
      /^[a-zA-Z0-9]{8}$/.test(d.project_id || '') &&
      /^[a-zA-Z0-9]{8}$/.test(d.version_id || '')
  );
  if (!deps.length || deps.length > 2000) return [];
  const projects = await api.getProjectsBulk(deps.map((d) => d.project_id));
  const client = new Map(
    deps.filter((d) => projects[d.project_id]?.server_side === 'unsupported').map((d) => [d.version_id, d.project_id])
  );
  if (!client.size) return [];
  const versions = await api.getVersionsBulk([...client.keys()]);
  const files = new Set();
  for (const v of versions) {
    if (!client.has(v.id) || client.get(v.id) !== v.project_id) continue;
    const project = projects[v.project_id];
    const folder = { mod: 'mods', resourcepack: 'resourcepacks', shader: 'shaderpacks' }[project.project_type];
    if (!folder) continue;
    const file = api.primaryFile(v)?.filename;
    // itzg splits values at commas and newlines and recognises regexes
    // surrounded by slashes. Pass only literal directory/filename pairs.
    const name = folder + '/' + file;
    if (literalPath.test(name)) files.add(name);
  }
  return [...files];
}

module.exports = { pinnedPack, clientFiles, indexPaths };
