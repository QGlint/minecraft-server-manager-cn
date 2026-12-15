'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const servers = require('../src/services/servers');
const tasks = require('../src/services/tasks');
const rules = require('../src/services/downloads/packRules');
const cache = require('../src/services/downloads/cache');
const api = require('../src/services/modrinthApi');

test('JSON preview → selected mod files → pinned loader → start, with the real content library', async (t) => {
  await app.start();
  t.after(() => app.stop());
  const cookie = await app.adminCookie();
  require('../src/services/settings').set('downloadSource', { mode: 'bmclapi' });
  t.mock.method(rules, 'localRules', async () => ({ globalExcludes: ['FancyMenu'] }));
  t.mock.method(api, 'getVersionsByHashes', async () => ({}));
  t.mock.method(api, 'getVersionsBulk', async () => []);
  t.mock.method(servers, 'ensureOwnership', async () => {});
  let created;
  t.mock.method(servers, 'createServer', async (input) => {
    created = input;
    const id = 'srv_test_' + input.type;
    db.run(
      "INSERT INTO servers (id,display_name,type,mc_version,port_game,port_rcon,rcon_password_cipher,heap_mb,container_memory_mb) VALUES(?,?,?,?,?,?, 'x',1024,1536)",
      id,
      input.name,
      input.type,
      input.mcVersion,
      input.portGame,
      input.portGame + 1000
    );
    return servers.getServer(id);
  });
  const started = t.mock.method(servers, 'startServer', async (id) => {
    assert.ok(fs.existsSync(dataPath('servers', id, 'mods', created.name + '.jar')));
  });
  const data = Buffer.from('pinned test file');
  const digest = crypto.createHash('sha512').update(data).digest('hex');
  fs.mkdirSync(cache.cacheDir(), { recursive: true });
  fs.writeFileSync(dataPath('cache', 'downloads', digest + '.jar'), data);
  let complete;
  t.mock.method(tasks, 'run', (_title, _opts, fn) => {
    complete = fn({ step: () => {} });
    return 'test_job';
  });
  let port = 25570;
  for (const [loader, key, version, variable] of [
    ['forge', 'forge', '47.4.10', 'FORGE_VERSION'],
    ['fabric', 'fabric-loader', '0.16.10', 'FABRIC_LOADER_VERSION'],
    ['neoforge', 'neoforge', '21.1.90', 'NEOFORGE_VERSION'],
  ]) {
    const mc = loader === 'neoforge' ? '1.21.1' : '1.20.1';
    const mod = {
      path: 'mods/' + loader + '.jar',
      downloads: ['https://cdn.modrinth.com/data/abcdefgh/versions/12345678/permitted.jar'],
      fileSize: data.length,
      hashes: { sha512: digest },
    };
    const index = {
      game: 'minecraft',
      dependencies: { minecraft: mc, [key]: version },
      files: [
        mod,
        { ...mod, path: 'mods/FancyMenu.jar' },
        { ...mod, path: 'mods/client.jar', env: { server: 'unsupported' } },
        { ...mod, path: 'mods/unselected.jar' },
      ],
    };
    const form = new FormData();
    form.append('file', new Blob([JSON.stringify(index)]), 'modrinth.index.json');
    const preview = await app.req('POST', '/api/mods/zip-preview', { cookie, form });
    assert.equal(preview.status, 200, preview.text);
    assert.deepEqual(
      preview.json.preview.items.map((item) => item.path),
      [mod.path, 'mods/unselected.jar']
    );
    const pack = preview.json.preview.pack;
    const post = await app.req('POST', '/api/servers/from-zip', {
      cookie,
      body: {
        name: loader,
        loader: pack.loader,
        mcVersion: pack.mcVersion,
        loaderVersion: pack.loaderVersion,
        uploadToken: preview.json.uploadToken,
        selections: [mod.path],
        portGame: port++,
      },
    });
    assert.equal(post.status, 202, post.text);
    const result = await complete;
    assert.deepEqual(result.report.failed, []);
    assert.equal(created.env[variable], version);
    assert.equal(created.type, loader.toUpperCase());
    assert.deepEqual(fs.readdirSync(dataPath('servers', result.serverId, 'mods')), [loader + '.jar']);
    assert.deepEqual(fs.readFileSync(dataPath('servers', result.serverId, mod.path)), data);
    assert.equal(fs.existsSync(dataPath('tmp', preview.json.uploadToken)), false);
  }
  assert.equal(started.mock.callCount(), 3);
});
