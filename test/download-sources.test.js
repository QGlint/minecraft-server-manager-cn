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
