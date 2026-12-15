'use strict';
require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
require('../src/db/migrate').migrate();
const settings = require('../src/services/settings');
const sources = require('../src/services/downloads/sources');
const guard = require('../src/utils/urlGuard');
const loaders = require('../src/services/loaderVersions');
const images = require('../src/docker/images');

test('auto follows the selected country and explicit sources win', () => {
  settings.set('downloadSource', { mode: 'auto', base: '' });
  settings.setCountry('cn');
  process.env.MC_IMAGE_REPO_CN = 'registry.example/itzg/minecraft-server';
  assert.equal(images.imageRef('java25'), 'registry.example/itzg/minecraft-server:java25');
  assert.equal(sources.policy().domestic, true);
  settings.setCountry('jp');
  assert.equal(sources.policy().mirror, '');
  settings.setCountry('cn');
  settings.set('downloadSource', { mode: 'official', base: '' });
  assert.equal(sources.policy().mirror, '');
  assert.throws(() => sources.validateSource('custom', 'https://user:pass@mirror.invalid'));
  assert.throws(() => sources.validateSource('custom', 'http://mirror.invalid'));
  assert.equal(sources.validateSource('custom', 'https://example.net/p/').base, 'https://example.net/p');
});

test('NeoForge mirror XML uses existing beta filtering and coalesces concurrent fetches', async (t) => {
  settings.set('downloadSource', sources.validateSource('bmclapi'));
  const stub = t.mock.method(guard, 'safeFetch', async (url) => {
    assert.equal(url, 'https://bmclapi2.bangbang93.com/maven/net/neoforged/neoforge/maven-metadata.xml');
    return new Response('<metadata><version>26.4.0.28-beta</version><version>26.4.0.30+pre-3</version></metadata>');
  });
  const [result] = await Promise.all([1, 2].map(() => loaders.getBuilds('neoforge', '26.4')));
  assert.deepEqual(
    result.builds.map((b) => b.version),
    ['', '26.4.0.28-beta']
  );
  assert.equal(stub.mock.callCount(), 1);
});

test('invalid mirror metadata and rate limits fall back without caching bad responses', async (t) => {
  settings.set('downloadSource', sources.validateSource('custom', 'https://mirror.example'));
  let calls = 0;
  t.mock.method(guard, 'safeFetch', async () =>
    ++calls === 1
      ? new Response('<metadata><version>fake</version>')
      : new Response('', { status: 429, headers: { 'retry-after': '120' } })
  );
  t.mock.method(globalThis, 'fetch', async () => Response.json({ versions: ['26.4.0.27-beta'] }));
  const result = await loaders.getBuilds('neoforge', '26.4');
  assert.equal(result.builds[1].version, '26.4.0.27-beta');
  for (let i = 0; i < 2; i++)
    await sources.request('https://official.example/test', { mirrorPath: '/test' }, (r) => r.json());
  assert.equal(calls, 2);
  const stats = sources.diagnostics();
  assert.equal(stats.lastFallback.reason, 'HTTP 429');
  assert.equal(stats.throttled[0].host, 'mirror.example');
  assert.equal(sources.retryDelay('120'), 120000);
  assert.equal(sources.retryDelay(null), 60000);
});

test('Compose region seeds automatic settings until an administrator chooses a country', () => {
  process.env.MSM_REGION = 'cn';
  settings.setCountry('auto');
  assert.equal(settings.getCountry(), 'CN');
  settings.setCountry('DE');
  assert.equal(settings.getCountry(), 'DE');
  delete process.env.MSM_REGION;
});

test('Quilt falls back to its own Maven repository on registry failure', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url);
    return urls.length === 1
      ? new Response('offline', { status: 502 })
      : new Response('<metadata><version>0.30.1</version></metadata>');
  });
  const result = await loaders.getBuilds('quilt');
  assert.equal(result.builds[1].version, '0.30.1');
  assert.deepEqual(urls, [
    'https://meta.quiltmc.org/v3/versions/loader',
    'https://maven.quiltmc.org/repository/release/org/quiltmc/quilt-loader/maven-metadata.xml',
  ]);
});

test('platform library reuse checks the current file against the published digest', async () => {
  const fs = require('node:fs'),
    crypto = require('node:crypto'),
    library = require('../src/services/library');
  const { dataPath } = require('../src/storage/pathGuard');
  const file = dataPath('mod.jar');
  fs.writeFileSync(file, 'test');
  for (const [platform, algo] of [
    ['modrinth', 'sha512'],
    ['curseforge', 'sha1'],
  ]) {
    const meta = {
      category: 'mod',
      platform,
      projectId: 'p1',
      fileId: 'v1',
      filename: 'test.jar',
      expectedHashes: { [algo]: crypto.createHash(algo).update('test').digest('hex') },
    };
    const row = await library.importFile(file, meta);
    const db = require('../src/db');
    db.run('UPDATE library_files SET platform=? WHERE id=?', platform, row.id);
    const url = 'https://127.0.0.1/invalid';
    const hit = await library.downloadToLibrary(url, meta);
    assert.equal(hit.id, row.id);
    fs.writeFileSync(dataPath(row.rel_path), 'edited');
    await assert.rejects(library.downloadToLibrary(url, meta), /private or internal/);
    fs.writeFileSync(dataPath(row.rel_path), 'test');
  }
});
