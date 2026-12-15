'use strict';
require('./helpers/env');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const { installerSpec, libraries, seed, prepare } = require('../src/services/downloads/install');
const { dataPath } = require('../src/storage/pathGuard');
const { migrate } = require('../src/db/migrate');
migrate();

test('only pinned, compatible installers with no user override get prepared', () => {
  const env = { TYPE: 'NEOFORGE', VERSION: '26.4', NEOFORGE_VERSION: '26.4.0.28-beta' };
  assert.equal(
    installerSpec(env).mirrorPath,
    '/maven/net/neoforged/neoforge/26.4.0.28-beta/neoforge-26.4.0.28-beta-installer.jar'
  );
  assert.equal(installerSpec({ ...env, VERSION: '26.3' }), undefined);
  assert.equal(installerSpec({ ...env, NEOFORGE_INSTALLER: '/custom.jar' }), undefined);
  assert.equal(installerSpec({ ...env, NEOFORGE_VERSION: 'latest' }), undefined);
  assert.equal(installerSpec({ ...env, NEOFORGE_VERSION: '../../unsafe' }), undefined);
  const forge = installerSpec({ TYPE: 'FORGE', VERSION: '1.20.1', FORGE_VERSION: '47.4.10' });
  assert.equal(
    forge.url,
    'https://maven.minecraftforge.net/net/minecraftforge/forge/1.20.1-47.4.10/forge-1.20.1-47.4.10-installer.jar'
  );
});

test('prefetch accepts only matching repository paths and checksums, once', () => {
  const lib = (name, base = 'https://libraries.minecraft.net/', sha1 = 'a'.repeat(40)) => ({
    downloads: { artifact: { path: name, url: base + name, sha1 } },
  });
  const profile = {
    libraries: [
      lib('com/example/a.jar'),
      lib('de/oceanlabs/mcp/mcp_config/1.20.1/config.zip', 'https://maven.minecraftforge.net/'),
      lib('x/../../x.zip'),
      lib('x/../../x.jar'),
      lib('test/abc.jar', 'https://untrusted.example/'),
      lib('x/z.jar', 'https://libraries.minecraft.net/', 'bad'),
      lib('a/b.jar', 'https://maven.neoforged.net/releases/'),
      lib('org/example/pkg-1.jar', 'https://repo.maven.apache.org/maven2/'),
    ],
  };
  assert.deepEqual(
    libraries(profile, profile).map((item) => item.mirrorPath),
    [
      '/libraries/com/example/a.jar',
      '/maven/de/oceanlabs/mcp/mcp_config/1.20.1/config.zip',
      '/maven/a/b.jar',
      '/maven/org/example/pkg-1.jar',
    ]
  );
});

test('seeding never shares a writable inode or replaces existing files and rejects traversal', async () => {
  const dir = dataPath('lab');
  const file = dataPath('cache.jar');
  fs.mkdirSync(dir);
  fs.writeFileSync(file, 'abc');
  await seed(dir, 'a/file.jar', file);
  fs.writeFileSync(path.join(dir, 'a/file.jar'), 'user');
  assert.equal(fs.readFileSync(file, 'utf8'), 'abc');
  await seed(dir, 'a/file.jar', file);
  assert.equal(fs.readFileSync(path.join(dir, 'a/file.jar'), 'utf8'), 'user');
  await assert.rejects(seed(dir, '../other.jar', file));
});

test('official mode leaves all installer paths and the vanilla type alone', async () => {
  const env = { TYPE: 'VANILLA', VERSION: '26.4' };
  assert.deepEqual(await prepare({}, env), []);
  assert.equal(env.TYPE, 'VANILLA');
});

test('Fabric caches only the versioned game jar and leaves custom launchers alone', async (t) => {
  const settings = require('../src/services/settings');
  const db = require('../src/db');
  const cache = require('../src/services/downloads/cache');
  settings.set('downloadSource', { mode: 'bmclapi', base: '' });
  t.after(() => settings.set('downloadSource', { mode: 'official', base: '' }));
  const version = '1.21.11',
    sha1 = 'c'.repeat(40);
  const policy = require('../src/services/downloads/sources').policy();
  const put = (key, value) =>
    db.run(
      "INSERT OR REPLACE INTO api_cache(key,value_json,fetched_at) VALUES(?,?,datetime('now'))",
      key,
      JSON.stringify(value)
    );
  put('mojang-version-manifest' + policy.suffix, { versions: [{ id: version, sha1 }] });
  put('minecraft-server:' + sha1, { url: 'https://piston-data.mojang.com/v1/objects/' + sha1 + '/server.jar', sha1 });
  const file = dataPath('game.jar');
  fs.writeFileSync(file, 'verified');
  const mock = t.mock.method(cache, 'artifact', async () => file);
  const env = { TYPE: 'FABRIC', VERSION: version };
  await prepare({ id: 'other' }, { ...env, FABRIC_LAUNCHER_URL: 'https://example.com/test.jar' });
  await prepare({ id: 'other' }, { ...env, VERSION: 'LATEST' });
  await prepare({ id: 'fabric' }, env);
  await prepare({ id: 'fabric' }, env);
  assert.equal(mock.mock.callCount(), 1);
  assert.equal(
    fs.readFileSync(dataPath('servers', 'fabric', '.fabric', 'server', version + '-server.jar'), 'utf8'),
    'verified'
  );
  assert.deepEqual(env, { TYPE: 'FABRIC', VERSION: version });
});

test('domestic installs can check the installer against an independent SHA-256 when Maven times out', async (t) => {
  const settings = require('../src/services/settings');
  const cache = require('../src/services/downloads/cache');
  const guard = require('../src/utils/urlGuard');
  const calls = [];
  settings.set('downloadSource', { mode: 'bmclapi', base: '' });
  t.after(() => settings.set('downloadSource', { mode: 'official', base: '' }));
  const expected = 'e'.repeat(64);
  t.mock.method(guard, 'safeFetch', async (url) => {
    calls.push(url);
    if (url.startsWith('https://maven.neoforged.net/')) throw Object.assign(Error('timeout'), { code: 'ETIMEDOUT' });
    return new Response(expected + '\n');
  });
  const captured = [];
  t.mock.method(cache, 'artifact', async (spec) => {
    captured.push(spec);
    throw new Error('stop at artifact boundary');
  });
  for (let i = 0; i < 2; i++)
    await prepare({ id: 'test_neo' }, { TYPE: 'NEOFORGE', VERSION: '1.21.1', NEOFORGE_VERSION: '21.1.248' });
  const coord = 'net/neoforged/neoforge/21.1.248/neoforge-21.1.248-installer.jar';
  assert.deepEqual(calls, [
    'https://maven.neoforged.net/releases/' + coord + '.sha1',
    'https://maven.creeperhost.net/' + coord + '.sha256',
  ]);
  assert.equal(captured.length, 2);
  assert.equal(captured[0].digest, expected);
  assert.equal(captured[0].mirrorPath, '/maven/' + coord);
  assert.equal(captured[0].url, 'https://maven.neoforged.net/releases/' + coord);
  assert.equal(captured[1].digest, expected);
});

test('NeoForge auto prefers stable, respects explicit channels and never overrides custom installers', async (t) => {
  const settings = require('../src/services/settings');
  settings.set('downloadSource', { mode: 'bmclapi' });
  t.after(() => settings.set('downloadSource', { mode: 'official' }));
  const lookup = t.mock.method(require('../src/services/loaderVersions'), 'neoforgeBuilds', async () => [
    { version: '26.4.0.33-alpha' },
    { version: '26.4.0.32-beta' },
    { version: '26.4.0.31' },
  ]);
  const seen = [];
  t.mock.method(require('../src/services/downloads/sources'), 'request', async (url, opts, consume) =>
    consume(new Response('e'.repeat(40)))
  );
  t.mock.method(require('../src/services/downloads/cache'), 'artifact', async (input) => {
    seen.push(input.mirrorPath.split('/').at(-1));
    throw Error('stop at artifact boundary');
  });
  for (const channel of ['', 'LATEST', 'beta', '26.4.0.28-beta']) {
    const env = { TYPE: 'NEOFORGE', VERSION: '26.4', NEOFORGE_VERSION: channel };
    await prepare({ id: 'test_channel' }, env);
    assert.equal(env.NEOFORGE_VERSION, channel);
    await prepare({ id: 'test_custom' }, { ...env, NEOFORGE_INSTALLER: 'custom.jar' });
  }
  assert.equal(lookup.mock.callCount(), 3);
  assert.deepEqual(
    seen,
    ['31', '31', '32-beta', '28-beta'].map((v) => 'neoforge-26.4.0.' + v + '-installer.jar')
  );
});
