'use strict';
require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
require('../src/db/migrate').migrate();
const guard = require('../src/utils/urlGuard');
const settings = require('../src/services/settings');
const cache = require('../src/services/downloads/cache');
const packs = require('../src/services/downloads/packs');
const { mapped } = require('../src/services/downloads/platform');
const { dataPath } = require('../src/storage/pathGuard');
const { jarBuffer } = require('./helpers/zipfix');
const api = require('../src/services/modrinthApi');
const install = require('../src/services/downloads/install');
const sha512 = (b) => crypto.createHash('sha512').update(b).digest('hex');
const cdn = 'https://cdn.modrinth.com/data/12345678/versions/abcdefgh/';
settings.set('downloadSource', { mode: 'bmclapi' });

test('map only public file URLs, never credentials, signed links or metadata', () => {
  assert.equal(mapped(cdn + 'mod.jar').source.mirror, 'https://mod.mcimirror.top');
  assert.ok(mapped('https://edge.forgecdn.net/files/1452/31/mod.jar'));
  for (const u of [
    cdn + 'mod.jar?key=private',
    'https://evil.example/data/1/versions/2/file.jar',
    'https://api.modrinth.com/v2/version/abc',
    'http://cdn.modrinth.com/data/x/versions/y/f',
  ])
    assert.equal(mapped(u), null);
  assert.equal(mapped(cdn + 'mod.jar', { domestic: false }), null);
});

test('a new request resumes a partial SHA512 file and verifies all bytes before use', async (t) => {
  const data = 'download complete';
  const digest = sha512(data),
    root = cache.cacheDir();
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, digest + '.part'), 'download');
  const stub = t.mock.method(guard, 'safeFetch', async (url, opts) => {
    assert.equal(opts.headers.Range, 'bytes=8-');
    return Object.assign(new Response(' complete', { status: 206, headers: { 'content-range': 'bytes 8-16/17' } }), {
      hostname: 'cdn.modrinth.com',
    });
  });
  const input = { ...mapped(cdn + 'resume.jar'), digest, limit: 17, serverId: 'srv_transfer' };
  const file = await cache.artifact(input);
  assert.equal(fs.readFileSync(file, 'utf8'), data);
  assert.equal(await cache.artifact(input), file);
  assert.equal(stub.mock.callCount(), 1);
  const measured = require('../src/services/traffic').snapshot('srv_transfer', null);
  assert.equal(measured.download, Math.round(9 / 5));
  assert.deepEqual(measured.sources, ['mod.mcimirror.top → cdn.modrinth.com']);
});

test('bad mirror content and ignored ranges cannot corrupt the official fallback', async (t) => {
  const digest = sha512('correct');
  fs.writeFileSync(path.join(cache.cacheDir(), digest + '.part'), 'cor');
  const urls = [];
  t.mock.method(guard, 'safeFetch', async (url, opts) => {
    urls.push(url);
    if (urls.length === 1) {
      assert.equal(opts.headers.Range, 'bytes=3-');
      return new Response('invalid');
    }
    assert.equal(opts.headers.Range, undefined);
    return new Response('correct');
  });
  const spec = { ...mapped(cdn + 'full.jar'), digest, limit: 7 };
  assert.equal(fs.readFileSync(await cache.artifact(spec), 'utf8'), 'correct');
  assert.equal(urls.length, 2);
  assert.equal(urls[1], spec.url);
});

for (const [loader, key, version] of [
  ['forge', 'forge', '47.4.10'],
  ['neoforge', 'neoforge', '21.1.90'],
  ['fabric', 'fabric-loader', '0.18.1'],
]) {
  test(
    loader +
      ' pack uses its pinned dependencies, skips client-only files and leaves the instance to the native installer',
    async (t) => {
      const env = {
        TYPE: 'MODRINTH',
        MODRINTH_VERSION: 'abcdefgh',
        MODRINTH_MODPACK: 'tiny-pack',
        VERSION: '1.21.1',
        MODRINTH_LOADER: loader,
      };
      const deps = { minecraft: env.VERSION, [key]: version };
      assert.equal(packs.loaderEnv(deps, { ...env, VERSION: '1.20.2' }), null);
      assert.equal(packs.loaderEnv({ ...deps, [key]: '../../evil' }, env), null);
      const mod = (name) => ({
        path: 'mods/' + name + '.jar',
        fileSize: 4,
        downloads: [cdn + name + '.jar'],
        hashes: { sha512: sha512('test') },
      });
      const index = {
        game: 'minecraft',
        dependencies: deps,
        files: [mod('shared'), mod('gui'), { ...mod('client'), env: { server: 'unsupported' } }],
      };
      const zip = await jarBuffer({ 'modrinth.index.json': JSON.stringify(index) });
      const dir = dataPath('stage', loader);
      fs.mkdirSync(dir, { recursive: true });
      const archive = path.join(dir, 'original.zip'),
        file = path.join(dir, 'file');
      fs.writeFileSync(archive, zip);
      fs.writeFileSync(file, 'test');
      t.mock.method(api, 'getVersion', async () => ({
        id: 'abcdefgh',
        project_id: '12345678',
        files: [{ url: cdn + 'a.mrpack', filename: 'a.mrpack', hashes: { sha512: sha512(zip) } }],
      }));
      t.mock.method(api, 'getProject', async () => ({ id: '12345678', slug: 'tiny-pack', project_type: 'modpack' }));
      const get = t.mock.method(cache, 'artifact', async (spec) => (spec.url.endsWith('.mrpack') ? archive : file));
      const prepare = t.mock.method(install, 'prepare', async () => []);
      await packs.prepare('srv_' + loader, env, dir, ['mods/gui.jar'], () => {});
      assert.equal(get.mock.callCount(), 2);
      assert.equal(prepare.mock.calls[0].arguments[1].TYPE, loader.toUpperCase());
      assert.equal(
        prepare.mock.calls[0].arguments[1][
          loader === 'fabric' ? 'FABRIC_LOADER_VERSION' : loader.toUpperCase() + '_VERSION'
        ],
        version
      );
      assert.equal(env.TYPE, 'MODRINTH');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'pack', 'plan.json'))).files, { 0: true });
    }
  );
}
