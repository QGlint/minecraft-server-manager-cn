// @ts-nocheck — dynamic zip/registry JSON interop.
'use strict';

// Mod-zip importer. One upload endpoint, three zip shapes, auto-detected:
//   mrpack — a Modrinth modpack (modrinth.index.json): files pinned by sha1/
//     sha512 + download URL, canonicalized back into Modrinth projects via the
//     hash-reverse-lookup API, plus overrides/ and server-overrides/ trees
//     (server-overrides win). Files are hash-verified while downloading.
//   curseforge-pack — a CurseForge modpack export: manifest.json pinning
//     {projectID, fileID} pairs + an overrides/ tree. Resolved via the CF bulk
//     endpoints (not one GET per mod), partitioned into downloadable vs
//     blocked (authors can forbid API downloads), installed as overlay mods.
//   jars — a hand-assembled zip of mod/plugin jars. Each jar is identified
//     (Modrinth sha1 → CF fingerprint → embedded metadata) and judged against
//     the target server before anything installs.
// Preview never mutates; import tolerates per-item failure like the wizard's
// from-mods loop. Overrides extraction is opt-in, zip-slip-guarded, and backs
// up every file it would overwrite first (reversible by construction).

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const crypto = require('node:crypto');
const path = require('node:path');
const httpError = require('../utils/httpError');
const { readZipIndex, forEachEntryBuffer, extractZipSafe, safeEntryName } = require('../utils/zip');
const { curseforgeFingerprint } = require('../utils/murmur2');
const { recordEvent } = require('../events');
const { dataPath } = require('../storage/pathGuard');
const curseforge = require('./curseforgeApi');
const modrinth = require('./modrinthApi');
const modIdentify = require('./modIdentify');
const modsService = require('./mods');
const serversService = require('./servers');

const MAX_MANIFEST_FILES = 1000; // a pack pinning more than this is malformed
const MAX_JARS = 500;
const MAX_OVERRIDE_ENTRIES = 20000;
const MAX_OVERRIDE_BYTES = 8 * 1024 ** 3; // decompression-bomb ceiling (headers can lie; sizes re-checked on extract)

// ---- Pre-installed-server detection -----------------------------------------
//
// "Custom zip" uploads are usually loose mod/plugin jars, but they can also be
// a FULLY PREPARED server directory (someone ran an FTB pack's installer
// locally and zipped the result). Such a zip already contains the loader's
// installed libraries, so the container should be pinned to that SAME loader
// build - itzg's start script then reconciles instead of installing/replacing
// a fresh loader, and the user never has to type NEOFORGE_VERSION etc. These
// patterns recognize the launcher-args file each loader drops into `libraries/`
// when it installs itself.

const NATIVE_LOADER_PROBES = [
  // neoforge: libraries/net/neoforged/neoforge/<build>/unix_args.txt
  { loader: 'neoforge', re: /^libraries\/net\/neoforged\/neoforge\/([^/]+)\// },
  // forge: libraries/net/minecraftforge/forge/<mc>-<build>/unix_args.txt
  { loader: 'forge', re: /^libraries\/net\/minecraftforge\/forge\/([\d.]+)-([^/]+)\// },
  // fabric: libraries/net/fabricmc/fabric-loader/<build>/
  { loader: 'fabric', re: /^libraries\/net\/fabricmc\/fabric-loader\/([^/]+)\// },
  // quilt: libraries/org/quiltmc/quilt-loader/<build>/
  { loader: 'quilt', re: /^libraries\/org\/quiltmc\/quilt-loader\/([^/]+)\// },
];

/**
 * Best-effort scan of a zip for a pre-installed loader install. Returns what
 * it finds (never throws on a partial/invalid layout):
 *   { isPreparedServer, loader, loaderVersion, mcVersion }
 * A zip is treated as a pre-installed server when it contains a `libraries/`
 * loader tree AND a server marker (`versions/`, `server.properties`, …) —
 * loose mod jars alone never qualify.
 */
async function detectNativeLoader(zipPath) {
  const { entries } = await readZipIndex(zipPath);
  const names = entries.map((e) => e.name);
  const hasLibraries = names.some((n) => n.startsWith('libraries/'));
  const hasServerMarker = names.some((n) => /^(server\.jar|server\.properties|eula\.txt|versions\/)/.test(n));
  if (!hasLibraries || !hasServerMarker) {
    return { isPreparedServer: false, loader: null, loaderVersion: null, mcVersion: null };
  }
  let loader = null;
  let loaderVersion = null;
  let mcVersion = null;
  for (const n of names) {
    for (const probe of NATIVE_LOADER_PROBES) {
      const m = probe.re.exec(n);
      if (!m || !m[1]) continue;
      loader = probe.loader;
      if (probe.loader === 'forge') {
        mcVersion = m[1];
        loaderVersion = m[2];
      } else {
        loaderVersion = m[1];
      }
      break;
    }
    if (loader) break;
  }
  // versions/<mc>/... — present in loader-installed server dirs (vanilla and
  // loader launchers both read it). Forge's version already rode on its path.
  if (!mcVersion) {
    const v = names.find((n) => /^versions\/[^/]+\//.test(n));
    if (v) mcVersion = v.split('/')[1] || null;
  }
  return { isPreparedServer: true, loader, loaderVersion, mcVersion };
}

// Identify every jar in a zip with bounded memory: each jar is buffered, parsed
// and hashed one at a time (metadata extracted while the buffer is in hand),
// then its compact hash/meta record is kept and the buffer is freed before the
// next jar. Peak memory is ~one jar instead of every jar at once (previews of
// big packs would otherwise hold the whole pack in RAM). Falls back to the
// same identifyJars pipeline, so identities are byte-for-byte unchanged.
//
// When {tmpDir} is provided, each jar buffer is also written to a temp file in
// that directory during the pass. The returned jarPaths Map<entryName, tmpPath>
// lets the install loop reference those pre-extracted files without retaining
// any buffers in memory.
async function identifyJarsBounded(zipPath, { tmpDir } = {}) {
  const jars = [];
  const jarPaths = new Map();
  let idx = 0;
  await forEachEntryBuffer(zipPath, isJarEntry, async ({ name, buffer }) => {
    const meta = await modIdentify.parseJarMeta(buffer);
    jars.push({
      name,
      size: buffer.length,
      sha1: crypto.createHash('sha1').update(buffer).digest('hex'),
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      fingerprint: curseforgeFingerprint(buffer),
      meta,
    });
    if (tmpDir) {
      const file = path.join(tmpDir, `zipjar-${Date.now()}-${idx++}-${path.basename(name).replace(/[^\w.-]/g, '_')}`);
      await fsp.writeFile(file, buffer);
      jarPaths.set(name, file);
    }
  });
  const identified = await modIdentify.identifyJars(jars);
  return { identified, jarPaths };
}

// ---- Detection & manifest parsing ------------------------------------------

/** Parse a CurseForge modpack manifest.json (throws 400 on junk). */
function parsePackManifest(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw httpError(400, 'manifest.json is not valid JSON');
  }
  if (!raw || raw.manifestType !== 'minecraftModpack' || !Array.isArray(raw.files)) {
    throw httpError(400, 'manifest.json is not a CurseForge modpack manifest');
  }
  if (raw.files.length > MAX_MANIFEST_FILES) {
    throw httpError(400, `Manifest pins ${raw.files.length} files, but the ${MAX_MANIFEST_FILES} limit blocks it`);
  }
  const files = raw.files
    .map((f) => ({
      projectId: Number(f.projectID ?? f.projectId),
      fileId: Number(f.fileID ?? f.fileId),
      required: f.required !== false,
    }))
    .filter((f) => Number.isFinite(f.projectId) && Number.isFinite(f.fileId));
  const loaderId = String(
    ((raw.minecraft && raw.minecraft.modLoaders) || []).find((l) => l && l.primary)?.id ||
      ((raw.minecraft && raw.minecraft.modLoaders) || [])[0]?.id ||
      ''
  );
  const dash = loaderId.indexOf('-');
  return {
    name: String(raw.name || 'CurseForge modpack').slice(0, 120),
    version: String(raw.version || '').slice(0, 60),
    author: String(raw.author || '').slice(0, 120),
    mcVersion: String((raw.minecraft && raw.minecraft.version) || '').slice(0, 32),
    loader: dash > 0 ? loaderId.slice(0, dash).toLowerCase() : loaderId.toLowerCase() || null,
    loaderVersion: dash > 0 ? loaderId.slice(dash + 1) : null,
    files,
    overridesPrefix: `${String(raw.overrides || 'overrides').replace(/\/+$/, '')}/`,
  };
}

// ---- mrpack (Modrinth modpack) parsing --------------------------------------

const MRPACK_LOADER_KEYS = {
  'fabric-loader': 'fabric',
  'quilt-loader': 'quilt',
  forge: 'forge',
  neoforge: 'neoforge',
};

/** Parse a modrinth.index.json (throws 400 on junk). */
function parseMrpackIndex(text) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw httpError(400, 'modrinth.index.json is not valid JSON');
  }
  if (!raw || raw.game !== 'minecraft' || !Array.isArray(raw.files)) {
    throw httpError(400, 'modrinth.index.json is not a Modrinth modpack index');
  }
  if (raw.files.length > MAX_MANIFEST_FILES) {
    throw httpError(400, `Pack pins ${raw.files.length} files, but the ${MAX_MANIFEST_FILES} limit blocks it`);
  }
  const deps = raw.dependencies || {};
  const loaderKey = Object.keys(MRPACK_LOADER_KEYS).find((k) => deps[k]);
  const files = raw.files
    .filter((f) => f && typeof f.path === 'string' && Array.isArray(f.downloads) && f.downloads.length)
    .map((f) => ({
      path: f.path.replace(/\\/g, '/'),
      sha1: (f.hashes && f.hashes.sha1) || null,
      sha512: (f.hashes && f.hashes.sha512) || null,
      url: String(f.downloads[0]),
      alternatives: f.downloads.filter((u) => typeof u === 'string').slice(0, 8),
      size: Number(f.fileSize) || null,
      serverEnv: (f.env && f.env.server) || 'required',
      clientEnv: (f.env && f.env.client) || 'required',
    }));
  return {
    name: String(raw.name || 'Modrinth modpack').slice(0, 120),
    version: String(raw.versionId || '').slice(0, 60),
    author: '',
    summary: String(raw.summary || '').slice(0, 300),
    mcVersion: String(deps.minecraft || '').slice(0, 32),
    loader: loaderKey ? MRPACK_LOADER_KEYS[loaderKey] : null,
    loaderVersion: loaderKey ? String(deps[loaderKey]).slice(0, 60) : null,
    files,
  };
}

/**
 * Canonicalize mrpack entries back into Modrinth projects via the sha1
 * reverse lookup - a file Modrinth doesn't know (custom re-upload) keeps its
 * embedded download URL and installs as a plain URL source.
 * Client-only files (env.server === "unsupported") and non-mods/ paths are
 * partitioned out for the preview/report rather than silently dropped.
 */
async function resolveMrpackEntries(files, include = (file) => file.env?.server !== 'unsupported') {
  const modFiles = [];
  const clientOnly = [];
  const nonMod = [];
  for (const f of files) {
    if (!safeEntryName(f.path)) continue; // hostile path - drop outright
    if (!f.path.startsWith('mods/')) nonMod.push(f);
    else if (!include({ path: f.path, env: { server: f.serverEnv } })) clientOnly.push(f);
    else modFiles.push(f);
  }
  let byHash = {};
  let projects = {};
  try {
    byHash = await modrinth.getVersionsByHashes(modFiles.map((f) => f.sha1));
  } catch (err) {
    // Do not turn a rate limit into another request to the same API.
    if (err.status === 429) byHash = null;
  }
  if (byHash && modFiles.some((f) => !byHash[f.sha1])) {
    // Some networks allow GETs but drop the bulk hash POST. The filename in
    // the manifest can be renamed, so verify coordinates AND pinned hashes.
    const pins = new Map();
    for (const f of modFiles) {
      const m = /^https:\/\/cdn\.modrinth\.com\/data\/([a-zA-Z0-9]{8})\/versions\/([a-zA-Z0-9]{8})\/[^/?#]+$/.exec(
        f.url
      );
      if (m && !byHash[f.sha1] && /^[a-f0-9]{40}$/.test(f.sha1))
        pins.set(f.sha1, { project: m[1], version: m[2], sha512: f.sha512 });
    }
    const ids = [...new Set([...pins.values()].map((pin) => pin.version))];
    const versions = ids.length ? await modrinth.getVersionsBulk(ids).catch(() => []) : [];
    for (const v of versions)
      for (const file of v.files || []) {
        const pin = pins.get(file.hashes?.sha1);
        if (
          pin &&
          pin.project === v.project_id &&
          pin.version === v.id &&
          (!pin.sha512 || pin.sha512 === file.hashes.sha512)
        )
          byHash[file.hashes.sha1] = v;
      }
  }
  byHash ??= {};
  try {
    const projectIds = Object.values(byHash).map((v) => v.project_id);
    projects = projectIds.length ? await modrinth.getProjectsBulk(projectIds) : {};
  } catch {
    /* Modrinth unreachable - entries still install from their embedded URLs */
  }
  const items = modFiles
    .filter((f) => {
      const project = f.sha1 && projects[byHash[f.sha1]?.project_id];
      if (project?.server_side !== 'unsupported' || include({ path: f.path, env: { server: 'unsupported' } }))
        return true;
      clientOnly.push(f);
      return false;
    })
    .map((f) => {
      const fileName = path.basename(f.path);
      const v = (f.sha1 && byHash[f.sha1]) || null;
      const p = v ? projects[v.project_id] || {} : {};
      // Select the exact registry file, never a different build or a version's
      // primary jar when the manifest pins a secondary artifact.
      const match = v?.files?.find(
        (item) =>
          item.hashes?.sha1 === f.sha1 &&
          (!f.sha512 || f.sha512 === item.hashes?.sha512) &&
          /^https:\/\/cdn\.modrinth\.com\/data\/[\w-]+\/versions\/[\w-]+\/[^/?#]+$/.test(item.url)
      );
      return {
        // fileId doubles as the selection key, like the CF branch's numeric one.
        fileId: f.path,
        path: f.path,
        fileName,
        name: p.title || (v && v.name) || fileName,
        version: (v && v.version_number) || null,
        projectId: (v && v.project_id) || null,
        versionId: (v && v.id) || null,
        slug: p.slug || null,
        iconUrl: p.icon_url || null,
        resolved: true,
        downloadable: true,
        registryFile: Boolean(match),
        downloadUrl: match?.url || f.url,
        alternatives: f.alternatives,
        size: match?.size || f.size,
        hashes: { sha1: f.sha1 || undefined, sha512: f.sha512 || undefined },
        mcVersions: (v && v.game_versions) || [],
        loaders: (v && v.loaders) || [],
        url: p.slug ? `https://modrinth.com/mod/${p.slug}` : null,
      };
    });
  return { items, clientOnly, nonMod };
}

async function serverPackEntries(manifest, server = null, slug = '') {
  const rules = require('./downloads/packRules');
  const env = server?.env || require('./settings').get('instanceEnvDefaults', {});
  const image = serversService.resolveImage(
    server || { mc_version: manifest.mcVersion, type: manifest.loader?.toUpperCase() }
  );
  const defaults =
    (env.MODRINTH_DEFAULT_EXCLUDE_INCLUDES ?? rules.DEFAULT_RULES) === rules.DEFAULT_RULES
      ? await rules.localRules(image)
      : {};
  const include = rules.selector(defaults, slug || env.MODRINTH_MODPACK || '', env, []);
  return resolveMrpackEntries(manifest.files, include);
}

// A mixed pack can deliberately ship Fabric mods via Sinytra Connector.
// Require exact registry matches for both Connector and Forgified Fabric API.
// Keep the result unverified, and never override an MC version mismatch.
function mrpackVerdict(e, items, target) {
  if (!e.loaders.length) return { status: 'unknown', loaderOk: null, mcOk: null };
  const verdict = modIdentify.verdictFor(
    { source: 'modrinth', loaders: e.loaders, mcVersions: e.mcVersions, kind: 'mod' },
    target
  );
  if (
    verdict.status === 'wrong-loader' &&
    verdict.mcOk === true &&
    ['forge', 'neoforge'].includes(target.loader) &&
    e.loaders.includes('fabric') &&
    e.registryFile &&
    ['u58R1TMW', 'Aqlf1Shp'].every((id) =>
      items.some(
        (i) =>
          i.registryFile && i.projectId === id && i.loaders.includes(target.loader) && i.mcVersions.includes(target.mc)
      )
    )
  )
    return { status: 'unknown', loaderOk: null, mcOk: true, viaConnector: true };
  return verdict;
}

function mrpackDownload(e, targetKind = 'mod') {
  return {
    downloadUrl: e.downloadUrl,
    kind: targetKind,
    meta: {
      category: targetKind,
      // Canonicalized files keep real Modrinth provenance (and become
      // update-checkable); unknown re-uploads stay plain URL sources.
      platform: e.projectId ? 'modrinth' : 'url',
      manifestFile: true,
      alternatives: e.alternatives,
      projectId: e.projectId || null,
      fileId: e.versionId || null,
      name: e.name,
      filename: e.fileName,
      version: e.version,
      iconUrl: e.iconUrl,
      mcVersions: e.mcVersions,
      loaders: e.loaders,
      expectedHashes: e.hashes,
      size: e.size,
    },
  };
}

function curseforgeDownload(e, targetKind = 'mod') {
  return {
    downloadUrl: e.downloadUrl,
    kind: targetKind,
    meta: {
      category: targetKind,
      platform: 'curseforge',
      projectId: String(e.projectId),
      fileId: String(e.fileId),
      name: e.name,
      filename: e.fileName,
      version: e.version,
      iconUrl: e.iconUrl,
      mcVersions: e.mcVersions,
      loaders: e.loaders,
      size: e.size,
      expectedHashes: require('../utils/contentHashes').fromCurseforge(e.hashes),
    },
  };
}

const isJarEntry = (name) =>
  name.toLowerCase().endsWith('.jar') && !name.startsWith('__MACOSX/') && !path.basename(name).startsWith('.');

// mrpack override trees, in apply order: server-overrides extract second, so
// the server-specific file wins where both trees carry the same path.
const MRPACK_OVERRIDE_PREFIXES = ['overrides/', 'server-overrides/'];

/**
 * Detect what kind of zip this is and index it.
 * @returns {{type: 'mrpack'|'curseforge-pack'|'jars', manifest?, jarEntries, overridesEntries, overridesPrefixes?}}
 */
async function inspect(zipPath) {
  const { entries, texts } = await readZipIndex(zipPath, {
    textEntry: (n) => n === 'manifest.json' || n === 'modrinth.index.json',
  });
  const mrpackText = texts.get('modrinth.index.json');
  if (mrpackText) {
    let manifest = null;
    try {
      manifest = parseMrpackIndex(mrpackText);
    } catch {
      /* an index that isn't a Modrinth pack → fall through to the other shapes */
    }
    if (manifest) {
      const overridesEntries = entries.filter(
        (e) => MRPACK_OVERRIDE_PREFIXES.some((p) => e.name.startsWith(p)) && !e.name.endsWith('/')
      );
      return {
        type: 'mrpack',
        manifest,
        jarEntries: [],
        overridesEntries,
        overridesPrefixes: MRPACK_OVERRIDE_PREFIXES,
      };
    }
  }
  const manifestText = texts.get('manifest.json');
  if (manifestText) {
    let manifest = null;
    try {
      manifest = parsePackManifest(manifestText);
    } catch {
      /* a manifest.json that isn't a CF pack manifest → fall through to jar detection */
    }
    if (manifest) {
      const overridesEntries = entries.filter(
        (e) => e.name.startsWith(manifest.overridesPrefix) && !e.name.endsWith('/')
      );
      return { type: 'curseforge-pack', manifest, jarEntries: [], overridesEntries };
    }
  }
  const jarEntries = entries.filter((e) => isJarEntry(e.name));
  if (!jarEntries.length) {
    throw httpError(
      400,
      'Unrecognized zip: neither a CurseForge modpack export (manifest.json) nor an archive containing mod jars'
    );
  }
  if (jarEntries.length > MAX_JARS) {
    throw httpError(400, `Zip contains ${jarEntries.length} jars, but the ${MAX_JARS} limit blocks it`);
  }
  return { type: 'jars', manifest: null, jarEntries, overridesEntries: [] };
}

// ---- Shared helpers ---------------------------------------------------------

function serverTarget(serverId) {
  const server = serversService.getServer(serverId);
  if (!server) throw httpError(404, 'Server not found');
  return server;
}

async function installedIndex(serverId) {
  const items = await modsService.listContent(serverId).catch(() => []);
  const keys = new Set();
  const filenames = new Set();
  for (const m of items) {
    if (m.platform && m.projectId) keys.add(`${m.platform}:${m.projectId}`);
    if (m.file) filenames.add(m.file);
  }
  return { keys, filenames };
}

/** Resolve manifest {projectId, fileId} pairs via the CF bulk endpoints. */
async function resolveManifestEntries(manifestFiles) {
  const files = await curseforge.getFilesBulk(manifestFiles.map((f) => f.fileId));
  const mods = await curseforge.getModsBulk(manifestFiles.map((f) => f.projectId));
  const fileById = new Map(files.map((f) => [Number(f.fileId), f]));
  const modById = new Map(mods.map((m) => [Number(m.modId), m]));
  return manifestFiles.map((entry) => {
    const candidate = fileById.get(entry.fileId);
    const file = candidate && (candidate.modId == null || candidate.modId === entry.projectId) ? candidate : null;
    const mod = modById.get(entry.projectId) || null;
    const { mcVersions, loaders } = modIdentify.splitCfGameVersions((file && file.gameVersions) || []);
    const slug = (mod && mod.slug) || String(entry.projectId);
    return {
      projectId: entry.projectId,
      fileId: entry.fileId,
      required: entry.required,
      resolved: Boolean(file),
      name: (mod && mod.name) || (file && file.name) || `Project ${entry.projectId}`,
      slug,
      fileName: (file && file.fileName) || null,
      version: (file && file.name) || null,
      iconUrl: (mod && mod.iconUrl) || null,
      downloadable: Boolean(file && file.downloadUrl),
      downloadUrl: (file && file.downloadUrl) || null,
      hashes: (file && file.hashes) || [],
      size: file?.fileLength || null,
      url: `https://www.curseforge.com/minecraft/mc-mods/${slug}/files/${entry.fileId}`,
      mcVersions,
      loaders,
    };
  });
}

// ---- Preview ----------------------------------------------------------------

/**
 * Non-mutating preview of a zip against a server: what's inside, what fits,
 * what's blocked, what's already installed.
 */
async function previewForServer(serverId, zipPath) {
  const server = serverTarget(serverId);
  const kind = modsService.contentKindOf(server);
  const serverMc = server.mc_version;
  const serverLoader = modsService.loaderOf(server);
  const info = await inspect(zipPath);
  const installed = await installedIndex(serverId);
  const judge = (identityish) => modIdentify.verdictFor(identityish, { kind, loader: serverLoader, mc: serverMc });

  if (info.type === 'mrpack') {
    const { items: resolved, clientOnly, nonMod } = await serverPackEntries(info.manifest, server);
    const items = resolved.map((e) => ({
      ...e,
      alternatives: undefined,
      downloadUrl: undefined, // server-side detail, same as the CF branch
      hashes: undefined,
      verdict: mrpackVerdict(e, resolved, { kind, loader: serverLoader, mc: serverMc }),
      installed: (e.projectId && installed.keys.has(`modrinth:${e.projectId}`)) || installed.filenames.has(e.fileName),
    }));
    const warnings = [];
    if (
      info.manifest.mcVersion &&
      serverMc &&
      !/^(LATEST|SNAPSHOT)/.test(serverMc) &&
      info.manifest.mcVersion !== serverMc
    ) {
      warnings.push(`Pack targets Minecraft ${info.manifest.mcVersion}, this server runs ${serverMc}`);
    }
    if (info.manifest.loader && serverLoader && info.manifest.loader !== serverLoader) {
      warnings.push(`Pack targets ${info.manifest.loader}, this server runs ${serverLoader}`);
    }
    if (clientOnly.length) warnings.push(`${clientOnly.length} client-only file(s) will be skipped`);
    if (nonMod.length) warnings.push(`${nonMod.length} non-mod file(s) (resource/shader packs) will be skipped`);
    return {
      type: 'mrpack',
      pack: {
        name: info.manifest.name,
        version: info.manifest.version,
        author: info.manifest.author,
        summary: info.manifest.summary,
        mcVersion: info.manifest.mcVersion,
        loader: info.manifest.loader,
        loaderVersion: info.manifest.loaderVersion,
      },
      items,
      overrides: { count: info.overridesEntries.length },
      warnings,
    };
  }

  if (info.type === 'curseforge-pack') {
    const { items: resolved, clientOnly } = await require('./playerMods').splitCurseforge(
      await resolveManifestEntries(info.manifest.files),
      server.env
    );
    const items = resolved.map((e) => ({
      ...e,
      downloadUrl: undefined, // CDN URL is server-side detail; the client gets the CF page url
      hashes: undefined,
      verdict: e.resolved
        ? judge({ source: 'curseforge', loaders: e.loaders, mcVersions: e.mcVersions, kind: 'mod' })
        : { status: 'unknown', loaderOk: null, mcOk: null },
      installed:
        installed.keys.has(`curseforge:${e.projectId}`) || (e.fileName ? installed.filenames.has(e.fileName) : false),
    }));
    const warnings = [];
    if (
      info.manifest.mcVersion &&
      serverMc &&
      !/^(LATEST|SNAPSHOT)/.test(serverMc) &&
      info.manifest.mcVersion !== serverMc
    ) {
      warnings.push(`Pack targets Minecraft ${info.manifest.mcVersion}, this server runs ${serverMc}`);
    }
    if (info.manifest.loader && serverLoader && info.manifest.loader !== serverLoader) {
      warnings.push(`Pack targets ${info.manifest.loader}, this server runs ${serverLoader}`);
    }
    return {
      skipped: { clientOnly: clientOnly.map((f) => f.path) },
      type: 'curseforge-pack',
      pack: {
        name: info.manifest.name,
        version: info.manifest.version,
        author: info.manifest.author,
        mcVersion: info.manifest.mcVersion,
        loader: info.manifest.loader,
        loaderVersion: info.manifest.loaderVersion,
      },
      items,
      overrides: { count: info.overridesEntries.length },
      warnings,
    };
  }

  // jars
  const { identified } = await identifyJarsBounded(zipPath);
  const items = identified.map((j) => ({
    entry: j.filename,
    filename: path.basename(j.filename),
    size: j.size,
    sha256: j.sha256,
    identity: j.identity,
    verdict: judge(j.identity),
    installed:
      (j.identity && j.identity.platform && installed.keys.has(`${j.identity.platform}:${j.identity.projectId}`)) ||
      installed.filenames.has(path.basename(j.filename)),
  }));
  return { type: 'jars', items, overrides: { count: 0 }, warnings: [] };
}

/**
 * Server-less preview for the wizard's "create from zip" flow: what's inside,
 * plus (for jar zips) the loader / MC version / content kind inferred from the
 * identified jars, so the wizard can prefill server creation.
 */
async function wrapIndex(zipPath) {
  if ((await fsp.stat(zipPath)).size > 2 * 1024 * 1024) throw httpError(413, 'Pack manifest exceeds 2 MiB.');
  const text = await fsp.readFile(zipPath, 'utf8');
  let name;
  try {
    parseMrpackIndex(text);
    name = 'modrinth.index.json';
  } catch {
    parsePackManifest(text);
    name = 'manifest.json';
  }
  const zip = require('archiver')('zip');
  const finished = require('node:stream/promises').pipeline(zip, fs.createWriteStream(zipPath));
  zip.append(text, { name });
  await Promise.all([finished, zip.finalize()]);
}

async function previewStandalone(zipPath, expectedType = '', slug = '') {
  const info = await inspect(zipPath);
  if (expectedType && info.type !== expectedType)
    throw httpError(422, 'This release does not contain the expected pack manifest.');
  if (info.type === 'mrpack') {
    const { items, clientOnly, nonMod } = await serverPackEntries(info.manifest, null, slug);
    return {
      type: 'mrpack',
      pack: {
        name: info.manifest.name,
        version: info.manifest.version,
        author: info.manifest.author,
        summary: info.manifest.summary,
        mcVersion: info.manifest.mcVersion,
        loader: info.manifest.loader,
        loaderVersion: info.manifest.loaderVersion,
      },
      skipped: { clientOnly: clientOnly.map((f) => f.path), nonMod: nonMod.map((f) => f.path) },
      items: items.map((e) => ({
        ...e,
        downloadUrl: undefined,
        alternatives: undefined,
        hashes: undefined,
        verdict: mrpackVerdict(e, items, { kind: 'mod', loader: info.manifest.loader, mc: info.manifest.mcVersion }),
      })),
      overrides: { count: info.overridesEntries.length },
      inferred: { loader: info.manifest.loader, mcVersion: info.manifest.mcVersion, kind: 'mod' },
    };
  }
  if (info.type === 'curseforge-pack') {
    const { items: resolved, clientOnly } = await require('./playerMods').splitCurseforge(
      await resolveManifestEntries(info.manifest.files),
      require('./settings').get('instanceEnvDefaults', {})
    );
    const items = resolved.map((e) => ({
      ...e,
      downloadUrl: undefined,
      hashes: undefined,
      verdict: e.resolved
        ? modIdentify.verdictFor(
            { source: 'curseforge', loaders: e.loaders, mcVersions: e.mcVersions, kind: 'mod' },
            { kind: 'mod', loader: info.manifest.loader, mc: info.manifest.mcVersion }
          )
        : { status: 'unknown' },
    }));
    return {
      skipped: { clientOnly: clientOnly.map((f) => f.path) },
      type: 'curseforge-pack',
      pack: {
        name: info.manifest.name,
        version: info.manifest.version,
        author: info.manifest.author,
        mcVersion: info.manifest.mcVersion,
        loader: info.manifest.loader,
        loaderVersion: info.manifest.loaderVersion,
      },
      items,
      overrides: { count: info.overridesEntries.length },
      inferred: { loader: info.manifest.loader, mcVersion: info.manifest.mcVersion, kind: 'mod' },
    };
  }
  const { identified } = await identifyJarsBounded(zipPath);
  const items = identified.map((j) => ({
    entry: j.filename,
    filename: path.basename(j.filename),
    size: j.size,
    identity: j.identity,
  }));
  // Majority vote across identified jars. mcVersions lists every version a
  // build supports, so count each; loaders likewise.
  const tally = (values) => {
    const counts = new Map();
    for (const v of values) counts.set(v, (counts.get(v) || 0) + 1);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  };
  const loaderVotes = tally(
    items.flatMap((i) => ((i.identity && i.identity.loaders) || []).map((l) => l.toLowerCase()))
  );
  const kindVotes = tally(items.map((i) => (i.identity && i.identity.kind) || 'mod'));
  const kind = (kindVotes[0] && kindVotes[0][0]) || 'mod';
  const modLoaderVotes = loaderVotes.filter(([l]) => ['fabric', 'forge', 'neoforge', 'quilt'].includes(l));
  const mcVotes = tally(items.flatMap((i) => (i.identity && i.identity.mcVersions) || []));
  // A zip that embedded its own loader install (e.g. a locally-prepared FTB
  // server) can be created WITHOUT MSM re-supplying loader versions - the
  // already-installed build is what the container should pin to.
  const native = await detectNativeLoader(zipPath);
  return {
    type: 'jars',
    items,
    overrides: { count: 0 },
    native,
    inferred: {
      kind,
      loader: kind === 'plugin' ? 'paper' : (modLoaderVotes[0] && modLoaderVotes[0][0]) || null,
      mcVersion: (mcVotes[0] && mcVotes[0][0]) || null,
      mcVersionOptions: mcVotes.map(([v]) => v).slice(0, 20),
    },
  };
}

// ---- Overrides apply --------------------------------------------------------

/**
 * Extract a pack's overrides tree(s) into the server dir. Every file that
 * would be overwritten is copied into a timestamped backup dir first.
 * `overridesPrefix` may be a single prefix (CF packs) or an ordered list
 * (mrpack: overrides/ then server-overrides/ - later prefixes extract later,
 * so the server-specific copy of a shared path wins).
 */
async function applyOverridesTo(serverId, zipPath, overridesPrefix, { actor = 'system' } = {}) {
  const server = serverTarget(serverId);
  const prefixes = Array.isArray(overridesPrefix) ? overridesPrefix : [overridesPrefix];
  const serverDir = dataPath('servers', serverId);
  const { entries } = await readZipIndex(zipPath);
  const overrideFiles = entries.filter((e) => prefixes.some((p) => e.name.startsWith(p)) && !e.name.endsWith('/'));
  if (!overrideFiles.length) return { applied: 0, backedUp: 0, backupDir: null };
  if (overrideFiles.length > MAX_OVERRIDE_ENTRIES) throw httpError(400, 'Overrides tree has too many files');
  const totalBytes = overrideFiles.reduce((n, e) => n + (e.size || 0), 0);
  if (totalBytes > MAX_OVERRIDE_BYTES) throw httpError(413, 'Overrides tree is too large');

  const clientMods = await require('./downloads/overrides').inspectOverrides(serverId, zipPath, prefixes, server.env);
  const ignored = new Set(clientMods.map((m) => m.name));
  // Reversibility first: copy aside everything the extraction would replace
  // (a path present in several trees is backed up once).
  // backupRel is a POSIX-style path on purpose: it's reported to callers, stored
  // in the history event, and compared against '/'-separated zip entry names
  // below - path.join would use '\' on Windows and break all three.
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupRel = `.import-backups/${stamp}`;
  const backupDir = path.join(serverDir, backupRel);
  let backedUp = 0;
  const backedUpRels = new Set();
  for (const e of overrideFiles) {
    if (ignored.has(e.name)) continue;
    const prefix = prefixes.find((p) => e.name.startsWith(p));
    const rel = e.name.slice(prefix.length);
    if (!rel || backedUpRels.has(rel) || !safeEntryName(rel)) continue;
    backedUpRels.add(rel);
    const target = path.join(serverDir, rel);
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      const dest = path.join(backupDir, rel);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.copyFile(target, dest);
      backedUp += 1;
    }
  }

  let applied = 0;
  const appliedRels = new Set();
  for (const prefix of prefixes) {
    await extractZipSafe(zipPath, serverDir, {
      map: (name) => {
        if (!name.startsWith(prefix) || ignored.has(name)) return null;
        const rel = name.slice(prefix.length);
        if (!rel) return null;
        // Never let overrides touch the panel's own backup tree.
        if (rel === '.import-backups' || rel.startsWith('.import-backups/')) return null;
        if (!name.endsWith('/') && !appliedRels.has(rel)) {
          appliedRels.add(rel);
          applied += 1;
        }
        return rel;
      },
    });
  }
  recordEvent({
    serverId,
    actor,
    type: 'mod-installed',
    summary: `Modpack overrides applied: ${applied} files (${backedUp} overwritten files backed up to ${backupRel}).`,
    details: { applied, backedUp, backupDir: backedUp ? backupRel : null },
  });
  require('./playerMods').rememberEmbedded(
    serverId,
    { mcVersion: server.mc_version, loader: modsService.loaderOf(server) },
    clientMods
  );
  return { applied, backedUp, backupDir: backedUp ? backupRel : null };
}

// ---- Import -----------------------------------------------------------------

// Keep quota checks, filename conflicts and overlay writes in manifest
// order, but overlap network reads in a bounded window.
async function installQueue(queue, resolve, serverId, kind, actor, onStep, report, current) {
  const library = require('./library');
  const { MIN } = require('./downloads/segments');
  let segmented = false;
  async function fetchFile(e) {
    const allowSegments = !segmented && e.size >= MIN;
    if (allowSegments) segmented = true;
    try {
      if (!current()) return {};
      const spec = resolve(e, kind);
      const lib = await library.downloadToLibrary(spec.downloadUrl, spec.meta, {
        actor,
        serverId,
        allowSegments,
      });
      return { spec, lib };
    } catch (error) {
      return { error };
    } finally {
      if (allowSegments) segmented = false;
    }
  }
  const pending = queue.slice(0, 3).map(fetchFile);
  for (let i = 0; i < queue.length; i++) {
    const e = queue[i];
    onStep(`Installing mod ${i + 1}/${queue.length}: ${e.name}…`);
    const { spec, lib, error } = await pending.shift();
    if (!current()) return;
    if (i + 3 < queue.length) pending.push(fetchFile(queue[i + 3]));
    try {
      if (error) throw error;
      const { filename } = await modsService.installResolved(serverId, spec, { actor, prepared: lib });
      report.installed.push({ name: e.name, filename });
    } catch (err) {
      report.failed.push({ name: e.name, reason: err.message });
    }
  }
}

/**
 * Install a previewed zip into a server.
 * selections: for curseforge-pack — fileIds to install (default: every
 * resolved downloadable entry); for jars — entry names (default: every jar
 * whose verdict isn't wrong-*). applyOverrides only applies to pack zips.
 * @returns {installed, failed, blocked, skipped, overrides}
 */
async function importForServer(
  serverId,
  zipPath,
  {
    selections = null,
    applyOverrides = false,
    actor = 'system',
    onStep = () => {},
    current = () => true,
    firstBoot = false,
  } = {}
) {
  const server = serverTarget(serverId);
  // Server-type-derived, like every other install path — a hardcoded 'mod'
  // would file pack jars under mods/ on a Paper-family server, where the Mods
  // tab never lists them (so they couldn't even be removed from the panel).
  const targetKind = modsService.contentKindOf(server);
  const info = await inspect(zipPath);
  const report = { installed: [], failed: [], blocked: [], skipped: [], overrides: null };

  if (info.type === 'mrpack') {
    onStep(`Resolving ${info.manifest.files.length} files via Modrinth…`);
    const { items, clientOnly, nonMod } = await serverPackEntries(info.manifest, server);
    for (const f of clientOnly) report.skipped.push({ name: path.basename(f.path), reason: 'client-only' });
    for (const f of nonMod) {
      report.skipped.push({ name: path.basename(f.path), reason: 'not a server mod (resource/shader pack)' });
    }
    const wanted = selections ? new Set(selections.map(String)) : null;
    const queue = [];
    for (const e of items) {
      if (wanted && !wanted.has(e.path)) report.skipped.push({ name: e.name, reason: 'deselected' });
      else queue.push(e);
    }
    await installQueue(queue, mrpackDownload, serverId, targetKind, actor, onStep, report, current);
    if (applyOverrides && current() && !(firstBoot && report.failed.length)) {
      onStep('Applying pack overrides…');
      report.overrides = await applyOverridesTo(serverId, zipPath, info.overridesPrefixes, { actor });
    }
    if (current() && !report.failed.length) require('./playerMods').remember(serverId, info.manifest, clientOnly);
  } else if (info.type === 'curseforge-pack') {
    onStep(`Resolving ${info.manifest.files.length} mods via CurseForge…`);
    const { items: entries, clientOnly } = await require('./playerMods').splitCurseforge(
      await resolveManifestEntries(info.manifest.files),
      server.env
    );
    for (const f of clientOnly) report.skipped.push({ name: path.basename(f.path), reason: 'client-only' });
    const wanted = selections ? new Set(selections.map(Number)) : null;
    const queue = [];
    // Missing/blocked status outranks deselection: the UI force-unchecks those
    // rows, so 'deselected' would hide a pack's real gaps from the report and
    // the event log.
    for (const e of entries) {
      if (!e.resolved && firstBoot && wanted && !wanted.has(e.fileId)) {
        report.skipped.push({ name: e.name, reason: 'unavailable on CurseForge' });
      } else if (!e.resolved) {
        report.failed.push({ name: e.name, reason: 'file no longer exists on CurseForge' });
      } else if (!e.downloadable) {
        report.blocked.push({
          name: e.name,
          fileName: e.fileName,
          url: e.url,
          projectId: e.projectId,
          fileId: e.fileId,
        });
      } else if (wanted && !wanted.has(e.fileId)) {
        report.skipped.push({ name: e.name, reason: 'deselected' });
      } else {
        queue.push(e);
      }
    }
    await installQueue(queue, curseforgeDownload, serverId, targetKind, actor, onStep, report, current);
    if (applyOverrides && current() && !(firstBoot && report.failed.length)) {
      onStep('Applying pack overrides…');
      report.overrides = await applyOverridesTo(serverId, zipPath, info.manifest.overridesPrefix, { actor });
    }
    if (current() && !report.failed.length) require('./playerMods').remember(serverId, info.manifest, clientOnly);
  } else {
    onStep(`Reading ${info.jarEntries.length} jars…`);
    const tmpDir = dataPath('tmp');
    await fsp.mkdir(tmpDir, { recursive: true });
    const { identified, jarPaths } = await identifyJarsBounded(zipPath, { tmpDir });
    const identityByEntry = new Map(identified.map((j) => [j.filename, j.identity]));
    // Documented default (no selections): install every jar whose verdict isn't
    // wrong-* — unidentified jars stay in, but a jar known to be the wrong
    // loader/kind/MC for this server never installs implicitly.
    const judge = (entry) =>
      modIdentify.verdictFor(identityByEntry.get(entry) || null, {
        kind: targetKind,
        loader: modsService.loaderOf(server),
        mc: server.mc_version,
      });
    const wanted = selections ? new Set(selections) : null;
    const names = [];
    const clientMods = [];
    for (const item of identified) {
      const entry = item.filename;
      if (firstBoot && (item.clientOnly || item.meta?.clientOnly)) {
        clientMods.push({ path: 'mods/' + path.basename(entry), sha1: item.sha1 });
        report.skipped.push({ name: path.basename(entry), reason: 'client-only' });
        continue;
      }
      const verdict = wanted ? null : judge(entry);
      if (wanted && !wanted.has(entry)) {
        report.skipped.push({ name: path.basename(entry), reason: 'deselected' });
      } else if (verdict && verdict.status.startsWith('wrong-')) {
        report.skipped.push({ name: path.basename(entry), reason: verdict.status });
      } else {
        names.push(entry);
      }
    }
    if (firstBoot && current())
      require('./playerMods').rememberEmbedded(
        serverId,
        { mcVersion: server.mc_version, loader: modsService.loaderOf(server) },
        clientMods
      );
    const selected = new Set(names);
    for (const [entry, file] of jarPaths) {
      if (!selected.has(entry)) await fsp.rm(file, { force: true });
    }
    for (let i = 0; i < names.length; i += 1) {
      const entry = names[i];
      const base = path.basename(entry);
      onStep(`Installing ${i + 1}/${names.length}: ${base}…`);
      const tmpFile =
        jarPaths.get(entry) || path.join(tmpDir, `zipjar-${Date.now()}-${i}-${base.replace(/[^\w.-]/g, '_')}`);
      try {
        if (!current()) continue;
        const res = await modsService.installLocalContent(serverId, tmpFile, base, {
          identity: identityByEntry.get(entry) || null,
          actor,
        });
        report.installed.push({ name: res.name || base, filename: res.filename });
      } catch (err) {
        report.failed.push({ name: base, reason: err.message });
      } finally {
        await fsp.rm(tmpFile, { force: true }).catch(() => {});
      }
    }
  }

  if (!current()) return report;
  recordEvent({
    serverId,
    actor,
    type: 'mod-installed',
    summary: `Zip import: ${report.installed.length} installed, ${report.failed.length} failed, ${report.blocked.length} need manual download.`,
    details: {
      installed: report.installed.length,
      failed: report.failed.length,
      blocked: report.blocked.length,
      skipped: report.skipped.length,
    },
  });
  return report;
}

module.exports = {
  inspect,
  detectNativeLoader,
  parsePackManifest,
  parseMrpackIndex,
  resolveMrpackEntries,
  mrpackDownload,
  curseforgeDownload,
  previewForServer,
  wrapIndex,
  previewStandalone,
  importForServer,
  applyOverridesTo,
  resolveManifestEntries,
};
