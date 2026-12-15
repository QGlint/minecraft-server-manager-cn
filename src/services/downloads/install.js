'use strict';

// Prepare only files that the image and installers already know how to consume.
// Nothing here executes an installer, unpacks a Maven jar or edits a helper manifest.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { dataPath, safeJoin } = require('../../storage/pathGuard');
const { readZipIndex } = require('../../utils/zip');
const { getVersionManifest } = require('../mojang');
const { neoforgePrefix } = require('../loaderVersions');
const cache = require('./cache');
const sources = require('./sources');
const logger = require('../../logger')('install');
const db = require('../../db');

const repositories = [
  ['https://maven.neoforged.net/releases/', '/maven/'],
  ['https://maven.minecraftforge.net/', '/maven/'],
  ['https://libraries.minecraft.net/', '/libraries/'],
  ['https://maven.fabricmc.net/', '/maven/'],
  ['https://repo.maven.apache.org/maven2/', '/maven/'],
  ['https://repo1.maven.org/maven2/', '/maven/'],
  ['https://files.minecraftforge.net/maven/', '/maven/'],
];

// Published releases with independently checked digests can bootstrap even when
// the official Maven host is unreachable. Other builds fetch their own checksum.
const known = new Map([
  [
    'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.1.2.116/neoforge-26.1.2.116-installer.jar',
    'dde01cf8d0fb1d9b936088e3f71f48ee2c37434d5b60046628ecbd0b01164dcb',
  ],
  [
    'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.3.0.119/neoforge-26.3.0.119-installer.jar',
    '59c2e0cc29382afba2935f8314e42d5f4ce8b22b361a7ed27a15cedcd21a7309',
  ],
  [
    'https://maven.neoforged.net/releases/net/neoforged/neoforge/26.4.0.28-beta/neoforge-26.4.0.28-beta-installer.jar',
    '547d4e24ad8b9647cd8575763f5859be6f3e541baaab2734fce43b4c52141fbf',
  ],
]);

// Leave legacy Forge coordinates and operator-supplied installers to itzg.
function automaticNeoForge(env) {
  return (
    env.TYPE === 'NEOFORGE' &&
    env.VERSION !== '1.20.1' &&
    Boolean(neoforgePrefix(env.VERSION)) &&
    /^(latest|beta)?$/i.test(env.NEOFORGE_VERSION || '') &&
    !env.NEOFORGE_INSTALLER &&
    !env.NEOFORGE_INSTALLER_URL
  );
}

async function resolveNeoForge(env, log) {
  const channel = (env.NEOFORGE_VERSION || '').toLowerCase();
  log('Resolving NeoForge for Minecraft ' + env.VERSION);
  // Use the full list: the dropdown can truncate stable builds behind newer betas.
  const builds = await require('../loaderVersions').neoforgeBuilds(env.VERSION);
  const stable = builds.find(({ version }) => /^\d+(?:\.\d+){2,3}$/.test(version));
  const beta = builds.find(({ version }) => /^\d+(?:\.\d+){2,3}-beta$/.test(version));
  const selected = channel === 'beta' ? beta : channel === 'latest' ? stable : stable || beta;
  if (!selected) {
    log('No matching NeoForge build in the mirror index. Using the image installer.');
    return;
  }
  log('Resolved NeoForge ' + selected.version + ' for Minecraft ' + env.VERSION);
  return installerSpec({ ...env, NEOFORGE_VERSION: selected.version });
}

function installerSpec(env) {
  const { TYPE: type, VERSION: mc } = env;
  if (!['NEOFORGE', 'FORGE'].includes(type) || !/^\d+\.\d+(?:\.\d+)?$/.test(mc)) return;
  const version = env[type + '_VERSION'];
  if (!/^\d+(?:\.\d+){2,3}(?:-beta)?$/.test(version) || env[type + '_INSTALLER'] || env[type + '_INSTALLER_URL'])
    return;
  const neo = type === 'NEOFORGE';
  if (neo && (!neoforgePrefix(mc) || !version.startsWith(neoforgePrefix(mc)))) return;
  const coordinate = neo
    ? 'net/neoforged/neoforge/' + version + '/neoforge-' + version
    : 'net/minecraftforge/forge/' + mc + '-' + version + '/forge-' + mc + '-' + version;
  const file = coordinate + '-installer.jar';
  return { url: repositories[neo ? 0 : 1][0] + file, mirrorPath: '/maven/' + file };
}

const backupMaven = 'https://maven.creeperhost.net/';

// Keep the installer and its fallback checksum on independent hosts.
// Only fixed Maven coordinates built by installerSpec can use this path.
async function checksum(url, source) {
  if (known.has(url)) return known.get(url);
  const key = 'installer-digest:' + url;
  const hit = db.get('SELECT value_json FROM api_cache WHERE key=?', key);
  if (hit) return JSON.parse(hit.value_json);
  const backupKey = key + ':backup';
  const backupHit = source.domestic && db.get('SELECT value_json FROM api_cache WHERE key=?', backupKey);
  if (backupHit) return JSON.parse(backupHit.value_json);
  const prefix = repositories.slice(0, 2).find(([base]) => url.startsWith(base))?.[0];
  const read = (target, length, timeout) =>
    sources.request(target, { guarded: true, timeout }, async (res) => {
      const hash = (await sources.readText(res, 512)).trim().split(/\s/)[0].toLowerCase();
      if (hash.length !== length || !/^[a-f0-9]+$/.test(hash)) throw new Error('Invalid installer digest');
      return hash;
    });
  let digest;
  try {
    digest = await read(url + '.sha1', 40, source.domestic ? 6000 : 15000);
  } catch (err) {
    if (!source.domestic || !prefix || err.code === 'CANCELLED') throw err;
    sources.tracking
      .getStore()
      ?.log(
        'Installer checksum unavailable at ' + new URL(url).hostname + '; checking SHA-256 at maven.creeperhost.net'
      );
    digest = await read(backupMaven + url.slice(prefix.length) + '.sha256', 64, 15000);
  }
  db.run(
    "INSERT OR REPLACE INTO api_cache(key,value_json,fetched_at) VALUES(?,?,datetime('now'))",
    digest.length === 64 ? backupKey : key,
    JSON.stringify(digest)
  );
  return digest;
}

function libraries(...profiles) {
  const results = new Map();
  for (const profile of profiles)
    for (const lib of profile.libraries || []) {
      const a = lib.downloads?.artifact;
      if (
        !a ||
        !/^[a-f0-9]{40}$/.test(a.sha1) ||
        !/^(?:[a-zA-Z0-9_+-][\w.+-]*\/)+[\w+-][\w.+-]*\.(?:jar|zip)$/.test(a.path)
      )
        continue;
      const match = repositories.find(([prefix]) => a.url === prefix + a.path);
      if (!match) continue;
      results.set(a.path, {
        url: a.url,
        mirrorPath: match[1] + a.path,
        digest: a.sha1,
        relative: a.path,
        limit: 64 * 1024 * 1024,
      });
    }
  if (results.size > 400) throw new Error('Too many installer libraries');
  return [...results.values()];
}

async function minecraftJar(mc, source) {
  const manifest = await getVersionManifest();
  const digest = manifest.versions.find((v) => v.id === mc)?.sha1;
  if (!/^[0-9a-f]{40}$/.test(digest)) throw new Error('No Minecraft version digest');
  const metaPath = '/v1/packages/' + digest + '/' + mc + '.json';
  const key = 'minecraft-server:' + digest;
  const cached = db.get('SELECT value_json FROM api_cache WHERE key=?', key);
  const info = cached
    ? JSON.parse(cached.value_json)
    : await sources.request(
        'https://piston-meta.mojang.com' + metaPath,
        { source, mirrorPath: '/version/' + mc + '/json', guarded: true },
        async (res) => {
          const text = await sources.readText(res);
          if (crypto.createHash('sha1').update(text).digest('hex') !== digest)
            throw Object.assign(new Error('Minecraft metadata checksum mismatch'), { code: 'CHECKSUM_MISMATCH' });
          const server = JSON.parse(text).downloads?.server;
          if (
            !/^[0-9a-f]{40}$/.test(server?.sha1) ||
            server.url !== 'https://piston-data.mojang.com/v1/objects/' + server.sha1 + '/server.jar'
          )
            throw new Error('Invalid Minecraft server download');
          return server;
        }
      );
  if (!cached)
    db.run(
      "INSERT OR REPLACE INTO api_cache(key,value_json,fetched_at) VALUES(?,?,datetime('now'))",
      key,
      JSON.stringify({ url: info.url, sha1: info.sha1 })
    );
  return cache.artifact({
    source,
    url: info.url,
    mirrorPath: new URL(info.url).pathname,
    digest: info.sha1,
    limit: 160 * 1024 * 1024,
  });
}

async function seed(dir, relative, file) {
  if (sources.tracking.getStore()?.current() === false) throw new Error('Boot cancelled');
  const target = safeJoin(dir, relative);
  await fs.mkdir(path.dirname(target), { recursive: true });
  // Never hard-link into a writable instance or overwrite operator-managed files.
  const temp = safeJoin(dir, relative + '.' + crypto.randomUUID() + '.part');
  try {
    await fs.copyFile(file, temp, fs.constants.COPYFILE_EXCL);
    await fs.link(temp, target);
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function prepare(server, env, onProgress = (_msg) => {}) {
  const source = sources.policy();
  const binds = [];
  if (!source.mirror || env.MODPACK_PLATFORM || env.GENERIC_PACK || env.VERSION_FROM_MODRINTH_PROJECTS) return binds;
  const mc = env.VERSION;
  let spec = installerSpec(env);
  if (source.domestic && automaticNeoForge(env)) {
    try {
      spec = await resolveNeoForge(env, onProgress);
    } catch (err) {
      onProgress('NeoForge version lookup failed. Using the image installer (' + (err.code || err.name) + ')');
    }
    if (sources.tracking.getStore()?.current() === false) return binds;
  }
  const release = /^(?:1\.(?:1[89]|2\d)|[2-9]\d\.\d+)(?:\.\d+)?$/.test(mc);
  const vanilla = release && env.TYPE === 'VANILLA' && !env.CUSTOM_SERVER && !env.CUSTOM_JAR_EXEC;
  const fabric =
    release &&
    env.TYPE === 'FABRIC' &&
    !env.FABRIC_LAUNCHER &&
    !env.FABRIC_LAUNCHER_URL &&
    !Object.values(env).some((value) => String(value).includes('fabric.installer.server.gameJar'));
  if (!vanilla && !spec && !fabric) return binds;
  try {
    if (fabric) {
      // Fabric's unattended ServerLauncher looks here before it contacts Mojang.
      // Keep its own bootstrap, library resolver and loader-version handling.
      const root = dataPath('servers', server.id);
      const target = '.fabric/server/' + mc + '-server.jar';
      try {
        await fs.access(safeJoin(root, target));
        return binds;
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
      }
      onProgress('Preparing Minecraft server…');
      await seed(root, target, await minecraftJar(mc, source));
      return binds;
    }
    if (vanilla) {
      onProgress('Preparing Minecraft server…');
      const jar = await minecraftJar(mc, source);
      const location = '/msm/server.jar';
      binds.push(cache.bind(jar, location));
      // start-deployCustom accepts local files. Preserve the original family and
      // leave TYPE in the DB untouched for version changes and official mode.
      Object.assign(env, { TYPE: 'CUSTOM', CUSTOM_SERVER: location, FAMILY: 'VANILLA' });
      return binds;
    }
    onProgress('Preparing ' + env.TYPE + ' installer…');
    const file = await cache.artifact({
      ...spec,
      digest: await checksum(spec.url, source),
      source,
      limit: 32 * 1024 * 1024,
    });
    const { texts } = await readZipIndex(file, {
      textEntry: (name) => ['install_profile.json', 'version.json'].includes(name),
      maxTextBytes: 2 * 1024 * 1024,
    });
    const install = JSON.parse(texts.get('install_profile.json'));
    const version = JSON.parse(texts.get('version.json'));
    if (install.minecraft !== mc || version.inheritsFrom !== mc)
      throw new Error('Installer Minecraft version mismatch');
    const items = libraries(install, version);
    const location = '/msm/installer.jar';
    binds.push(cache.bind(file, location));
    env[env.TYPE + '_INSTALLER'] = location;
    const root = dataPath('servers', server.id);
    const dir = safeJoin(root, 'libraries');
    await fs.mkdir(dir, { recursive: true });
    if (
      install.serverJarPath === '{LIBRARY_DIR}/net/minecraft/server/{MINECRAFT_VERSION}/server-{MINECRAFT_VERSION}.jar'
    ) {
      const target = 'net/minecraft/server/' + mc + '/server-' + mc + '.jar';
      try {
        await fs.access(safeJoin(dir, target));
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        onProgress('Preparing Minecraft server…');
        try {
          await seed(dir, target, await minecraftJar(mc, source));
        } catch (e) {
          logger.warn('Server jar prefetch failed. Installer will resolve it.', { reason: e.message });
        }
      }
    }
    let failed = 0;
    let done = 0;
    // Two workers, no speculative parallel transfers from multiple mirrors.
    async function worker() {
      while (items.length && failed < 4 && Date.now() < deadline && sources.tracking.getStore()?.current() !== false) {
        const item = items.shift();
        try {
          const target = safeJoin(dir, item.relative);
          if (!(await cache.valid(target, item.digest)))
            await seed(
              dir,
              item.relative,
              await cache.artifact({
                ...item,
                source,
                backupUrl:
                  source.domestic && item.url.startsWith(repositories[0][0]) ? backupMaven + item.relative : '',
              })
            );
        } catch {
          failed++;
        }
        onProgress('Preparing libraries ' + ++done + '/' + total + '…');
      }
    }
    const deadline = Date.now() + 180000;
    const total = items.length;
    await Promise.all([worker(), worker()]);
    if (failed || items.length)
      logger.warn('Leaving missing libraries to the installer.', { failed, pending: items.length });
  } catch (err) {
    onProgress('Continuing with the image installer (' + (err.code || err.name) + ')');
    logger.warn('Prefetch unavailable. Continuing with the image installer.', { reason: err.message });
  }
  return binds;
}

module.exports = { prepare, installerSpec, automaticNeoForge, libraries, seed };
