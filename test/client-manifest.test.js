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
