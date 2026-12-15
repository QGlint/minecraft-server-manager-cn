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
      lib('x/../../x.jar'),
      lib('test/abc.jar', 'https://untrusted.example/'),
      lib('x/z.jar', 'https://libraries.minecraft.net/', 'bad'),
      lib('a/b.jar', 'https://maven.neoforged.net/releases/'),
    ],
  };
  assert.deepEqual(
    libraries(profile, profile).map((item) => item.mirrorPath),
    ['/libraries/com/example/a.jar', '/maven/a/b.jar']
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
