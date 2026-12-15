'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const app = require('./helpers/app');
const db = require('../src/db');
const { dataPath } = require('../src/storage/pathGuard');
const { readZipIndex } = require('../src/utils/zip');
const api = require('../src/services/modrinthApi');
const invites = require('../src/integrations/invites');
const content = require('../src/services/contentZip');
const hash = (name, algo = 'sha1') => crypto.createHash(algo).update(name).digest('hex');

test('an installed pack exports exact versions and a safe manifest which imports via zip or raw JSON', async (t) => {
  const id = app.seedServer('srv_pack_list');
  db.run(
    "UPDATE servers SET type='MODRINTH',mc_version='LATEST',env_json=? WHERE id=?",
    JSON.stringify({ MODRINTH_LOADER: 'neoforge' }),
    id
  );
  const path = (...parts) => dataPath('servers', id, ...parts);
  fs.mkdirSync(path('mods'), { recursive: true });
  for (const file of ['shared.jar', 'server.jar', 'private.jar', 'off.jar.disabled'])
    fs.writeFileSync(path('mods', file), file);
  fs.writeFileSync(
    path('.neoforge-manifest.json'),
    JSON.stringify({ forgeVersion: '21.1.66', minecraftVersion: '1.21.1' })
  );
  fs.writeFileSync(path('server.properties'), 'private');
  const file = 'shared.jar';
  const v = {
    id: 'ver',
    project_id: 'shared',
    files: [
      { filename: 'other.jar', hashes: { sha1: hash('other') } },
      {
        filename: file,
        url: 'https://cdn.modrinth.com/data/shared/versions/ver/shared.jar',
        hashes: { sha1: hash(file), sha512: hash(file, 'sha512') },
        size: file.length,
      },
    ],
    loaders: ['neoforge'],
    game_versions: ['1.21.1'],
  };
  t.mock.method(api, 'getVersionsByHashes', async () => ({
    [hash(file)]: v,
    [hash('server.jar')]: { project_id: 'server' },
  }));
  t.mock.method(api, 'getProjectsBulk', async () => ({
    shared: { id: 'shared', client_side: 'required' },
    server: { id: 'server', client_side: 'unsupported' },
  }));
  const pack = await invites.generateMrpack(id, { host: 'play.example.org:25565' });
  const { entries, texts } = await readZipIndex(pack.absPath, { textEntry: (n) => n === 'modrinth.index.json' });
  const index = JSON.parse(texts.get('modrinth.index.json'));
  assert.deepEqual(index.dependencies, { minecraft: '1.21.1', neoforge: '21.1.66' });
  assert.deepEqual(
    index.files.map((f) => f.path),
    ['mods/shared.jar']
  );
  assert.deepEqual(pack.manual, ['private.jar']);
  assert.deepEqual(entries.map((e) => e.name).sort(), [
    'MSM-manual-mods.txt',
    'modrinth.index.json',
    'overrides/servers.dat',
  ]);
  assert.equal((await content.previewStandalone(pack.absPath)).items.length, 1);
  const raw = path('index.json');
  fs.writeFileSync(raw, JSON.stringify(index));
  await content.wrapIndex(raw);
  const preview = await content.previewStandalone(raw);
  assert.equal(preview.items[0].verdict.status, 'ok');
  assert.equal(preview.pack.loaderVersion, '21.1.66');
});

test('client-only mods survive server import; players can add a separate manifest without changing server files', async (t) => {
  await app.start();
  t.after(() => app.stop());
  const cookie = await app.adminCookie();
  const id = app.seedServer('srv_client_split');
  db.run(
    "UPDATE servers SET type='FABRIC',mc_version='26.3',env_json=? WHERE id=?",
    JSON.stringify({ FABRIC_LOADER_VERSION: '0.20.1' }),
    id
  );
  const folder = dataPath('servers', id, 'mods');
  fs.mkdirSync(folder, { recursive: true });
  const versions = {};
  const projects = {};
  function entry(name, env = {}, project = name) {
    const file = {
      filename: name + '.jar',
      hashes: { sha1: hash(name), sha512: hash(name, 'sha512') },
      url: 'https://cdn.modrinth.com/data/' + project + '/versions/v' + name + '/' + name + '.jar',
      size: 10,
    };
    versions[hash(name)] = { id: 'v' + name, project_id: project, files: [file] };
    projects[project] = { id: project, server_side: env.server, client_side: env.client };
    return { path: 'mods/' + name + '.jar', hashes: file.hashes, downloads: [file.url], env, fileSize: 10 };
  }
  const shared = entry('shared');
  const server = entry('server', { client: 'unsupported' });
  const client = entry('hud', { server: 'unsupported', client: 'optional' });
  const deps = { minecraft: '26.3', 'fabric-loader': '0.20.1' };
  const index = (files) => ({ game: 'minecraft', dependencies: deps, files });
  t.mock.method(api, 'getVersionsByHashes', async () => versions);
  t.mock.method(api, 'getProjectsBulk', async () => projects);
  t.mock.method(require('../src/services/downloads/packRules'), 'localRules', async () => ({}));
  const raw = dataPath('tmp', 'players.json');
  fs.mkdirSync(dataPath('tmp'), { recursive: true });
  fs.writeFileSync(raw, JSON.stringify(index([shared, server, client])));
  await content.wrapIndex(raw);
  const report = await content.importForServer(id, raw, { selections: [] });
  assert.ok(report.skipped.some((item) => item.reason === 'client-only'));
  for (const name of ['shared', 'server']) fs.writeFileSync(folder + '/' + name + '.jar', name);
  const page = await app.req('GET', '/servers/' + id + '/mods', { cookie });
  assert.equal(page.status, 200);
  assert.match(page.text, /id="player-mods-tab"/);
  assert.match(page.text, /id="server-mods-tab"/);
  const endpoint = '/api/servers/' + id + '/mods/player-list';
  const upload = async (json) => {
    const form = new FormData();
    form.append('file', new Blob([JSON.stringify(json)]), 'modrinth.index.json');
    return app.req('POST', endpoint, { cookie, form });
  };
  const extra = entry('map');
  versions[extra.hashes.sha512] = versions[extra.hashes.sha1];
  extra.hashes = { sha512: extra.hashes.sha512 };
  const old = entry('outdated', {}, 'shared');
  const hidden = entry('private');
  versions[hash('private')].files[0].url = 'https://private.example/file.jar?secret=never';
  const invalid = await upload({ ...index([extra]), dependencies: { minecraft: '1.20.1' } });
  assert.equal(invalid.status, 400);
  const added = await upload(index([shared, extra, old, hidden]));
  assert.equal(added.status, 200, added.text);
  const preview = await app.req('GET', endpoint, { cookie });
  assert.equal(preview.status, 200, preview.text);
  assert.deepEqual(preview.json.files.map((f) => f.name).sort(), ['hud.jar', 'map.jar', 'shared.jar']);
  assert.deepEqual(preview.json.manual, ['private.jar']);
  assert.ok(!preview.text.includes('secret='));
  const save = await app.req('POST', endpoint, { cookie, body: { disabled: [hash('map')] } });
  assert.equal(save.status, 200);
  const exported = await invites.generateMrpack(id, { host: 'play.example.org:25565' });
  const { texts } = await readZipIndex(exported.absPath, { textEntry: (n) => n === 'modrinth.index.json' });
  const pack = JSON.parse(texts.get('modrinth.index.json'));
  assert.deepEqual(pack.files.map((f) => f.path).sort(), ['mods/hud.jar', 'mods/shared.jar']);
  const hud = pack.files.find((f) => f.path === client.path);
  assert.deepEqual(hud.hashes, client.hashes);
  assert.deepEqual(hud.env, { server: 'unsupported', client: 'optional' });
  assert.deepEqual(pack.dependencies, deps);
  assert.ok(!JSON.stringify(pack).includes('private.example'));
  assert.deepEqual(fs.readdirSync(folder).sort(), ['server.jar', 'shared.jar']);
  assert.equal((await app.req('POST', endpoint, { cookie, body: { clearExtra: true } })).status, 200);
  assert.equal((await app.req('GET', endpoint, { cookie })).json.hasExtra, false);
});
