'use strict';

require('./helpers/env');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const boot = require('../src/services/downloads/boot');
const cache = require('../src/services/downloads/cache');
const auth = require('../src/services/gameAuth');
const install = require('../src/services/downloads/install');
const settings = require('../src/services/settings');
const { dataPath } = require('../src/storage/pathGuard');
const containers = require('../src/docker/containers');
require('../src/db/migrate').migrate();

test('a stopped container does no game downloads, startup streams progress and exposes only its verified files', async (t) => {
  const id = 'srv_cold';
  const env = { TYPE: 'VANILLA', VERSION: '26.4' };
  const dir = boot.stage(id);
  t.after(() => boot.clean(id));
  settings.set('downloadSource', { mode: 'bmclapi' });
  const events = [];
  const source = dataPath('verified.jar');
  fs.writeFileSync(source, 'verified');
  t.mock.method(auth, 'agentFile', async () => {
    events.push('agent');
    return cache.bind(source, '/msm/authlib-injector.jar');
  });
  t.mock.method(install, 'prepare', async (server, runtime, report) => {
    events.push('game');
    assert.equal(server.id, id);
    assert.deepEqual(runtime, env);
    report('Downloading server.jar');
    return [cache.bind(source, '/msm/server.jar')];
  });
  const plan = boot.plan({ id, env: { MSM_AUTH_MODE: 'littleskin' } }, env);
  assert.ok(plan.bind.endsWith(':/msm:ro'));
  assert.deepEqual(events, []);
  const Config = { Labels: { [boot.LABEL]: plan.label }, Env: Object.entries(env).map(([k, v]) => k + '=' + v) };
  const docker = require('../src/docker/connect').getDocker();
  t.mock.method(docker, 'getContainer', () => ({
    inspect: async () => ({ Config, State: { Running: false } }),
    start: async () => {
      events.push('start');
    },
  }));
  await containers.startContainer(id);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(events, ['start', 'agent', 'game']);
  assert.ok(fs.existsSync(path.join(dir, 'ready')));
  assert.equal(fs.readFileSync(path.join(dir, 'authlib-injector.jar'), 'utf8'), 'verified');
  assert.match(fs.readFileSync(path.join(dir, 'progress'), 'utf8'), /Downloading server.jar/);
  execFileSync('bash', ['-n', path.join(dir, 'start.sh')]);
  await boot.run(id, Config);
  assert.equal(events.length, 3);
  boot.reset(id);
  assert.equal(fs.existsSync(path.join(dir, 'server.jar')), false);
  assert.ok(fs.existsSync(source));
});
test('auth download failures cannot launch an unauthenticated fallback', async (t) => {
  const id = 'srv_noagent';
  t.after(() => boot.clean(id));
  settings.set('downloadSource', { mode: 'official' });
  assert.equal(boot.plan({ id, env: {} }, { TYPE: 'VANILLA' }), null);
  const plan = boot.plan({ id, env: { MSM_AUTH_MODE: 'littleskin' } }, { TYPE: 'VANILLA' });
  t.mock.method(auth, 'agentFile', async () => {
    throw new Error('offline');
  });
  await boot.run(id, { Labels: { [boot.LABEL]: plan.label }, Env: [] });
  assert.ok(fs.existsSync(path.join(boot.stage(id), 'failed')));
  assert.ok(!fs.existsSync(path.join(boot.stage(id), 'ready')));
});

test('pack startup merges native excludes without rewriting force-includes or retaining stale filters', async (t) => {
  const id = 'srv_pack_filter';
  const mr = require('../src/services/downloads/modrinth');
  const env = {
    TYPE: 'MODRINTH',
    MODRINTH_MODPACK: 'test-pack',
    MODRINTH_VERSION: 'build001',
    MODRINTH_EXCLUDE_FILES: 'manual',
    MODRINTH_FORCE_INCLUDE_FILES: 'keep.jar',
  };
  settings.set('downloadSource', { mode: 'official' });
  const plan = boot.plan({ id, env }, env);
  const dir = boot.stage(id);
  t.after(() => boot.clean(id));
  assert.equal(mr.pinnedPack({ ...env, MODRINTH_MODPACK: 'file:///data/pack.mrpack' }), false);
  assert.equal(mr.pinnedPack({ ...env, MODRINTH_API_BASE_URL: 'https://example.org' }), false);
  const config = { Labels: { [boot.LABEL]: plan.label }, Env: Object.entries(env).map(([k, v]) => k + '=' + v) };
  t.mock.method(mr, 'clientFiles', async (e) => {
    if (e.MODRINTH_VERSION === 'build002') throw Error('offline');
    return ['mods/gui.jar', 'mods/keep.jar'];
  });
  await boot.run(id, config);
  const script = fs
    .readFileSync(path.join(dir, 'start.sh'), 'utf8')
    .replaceAll('/msm/', dir + '/')
    .replace('exec /image/scripts/start "$@"', 'printenv MODRINTH_EXCLUDE_FILES MODRINTH_FORCE_INCLUDE_FILES');
  const output = execFileSync('bash', ['-c', script], { env: { ...process.env, ...env }, encoding: 'utf8' });
  assert.match(output, /manual,mods\/gui.jar,mods\/keep.jar\nkeep.jar/);
  fs.writeFileSync(path.join(dir, 'start.sh'), 'old launcher');
  boot.reset(id);
  assert.match(fs.readFileSync(path.join(dir, 'start.sh'), 'utf8'), /MODRINTH_EXCLUDE_FILES/);
  config.Env.push('MODRINTH_VERSION=build002');
  await boot.run(id, config);
  assert.ok(fs.existsSync(path.join(dir, 'ready')));
  assert.ok(!fs.existsSync(path.join(dir, 'client-files')));
});

test('the Modrinth index uses literal pack paths, validates CRC and limits reads', async (t) => {
  const { crc32, deflateRawSync } = require('node:zlib');
  const api = require('../src/services/modrinthApi');
  const guard = require('../src/utils/urlGuard');
  const mr = require('../src/services/downloads/modrinth');
  const name = Buffer.from('modrinth.index.json');
  const entry = (id, path) => ({
    path,
    env: { server: 'required' },
    downloads: ['https://cdn.modrinth.com/data/' + id + '/versions/12345678/pub.jar'],
  });
  const payload = Buffer.from(
    JSON.stringify({
      game: 'minecraft',
      files: [
        entry('client01', 'mods/renamed.jar'),
        entry('server01', 'mods/server.jar'),
        entry('unknown1', 'mods/other.jar'),
        entry('client01', 'mods/../wrong.jar'),
        entry('client01', 'mods/comma,foo.jar'),
      ],
    })
  );
  const data = deflateRawSync(payload);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50);
  header.writeUInt16LE(8, 8);
  header.writeUInt32LE(crc32(payload), 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(payload.length, 22);
  header.writeUInt16LE(name.length, 26);
  const body = Buffer.concat([header, name, data]);
  assert.equal(mr.indexPaths(body.subarray(0, -1)), null);
  const corrupt = Buffer.from(body);
  corrupt[14] ^= 1;
  assert.equal(mr.indexPaths(corrupt), null);
  const url = 'https://cdn.modrinth.com/data/pack0001/versions/build001/test.mrpack';
  t.mock.method(api, 'getVersion', async (id) => ({
    id,
    files: [{ url, filename: 'test.mrpack', size: 1e6, hashes: { sha1: 'a'.repeat(40) } }],
  }));
  t.mock.method(api, 'getProjectsBulk', async () => ({
    client01: { server_side: 'unsupported' },
    server01: { server_side: 'optional' },
  }));
  const fetch = t.mock.method(guard, 'safeFetch', async (u, opts) => {
    assert.equal(opts.headers.Range, 'bytes=0-131071');
    return new Response(Buffer.concat([body, Buffer.alloc(131072 - body.length)]), {
      status: 206,
      headers: { 'content-range': 'bytes 0-131071/1000000' },
    });
  });
  const env = { MODRINTH_VERSION: 'build001' };
  assert.deepEqual(await mr.clientFiles(env), ['mods/renamed.jar']);
  assert.deepEqual(await mr.clientFiles(env), ['mods/renamed.jar']);
  assert.equal(fetch.mock.callCount(), 1);
});

test('release fallback uses pinned filenames and rejects unsafe or mismatched entries', async (t) => {
  const api = require('../src/services/modrinthApi');
  const mr = require('../src/services/downloads/modrinth');
  t.mock.method(api, 'getVersion', async (id) => ({
    id,
    files: [],
    dependencies: ['client01', 'client02', 'server01'].map((project_id) => ({ project_id, version_id: project_id })),
  }));
  t.mock.method(api, 'getProjectsBulk', async () => ({
    client01: { project_type: 'mod', server_side: 'unsupported' },
    client02: { project_type: 'mod', server_side: 'unsupported' },
    server01: { server_side: 'required' },
  }));
  t.mock.method(api, 'getVersionsBulk', async (ids) => {
    assert.deepEqual(ids, ['client01', 'client02']);
    return [
      { id: 'client01', project_id: 'client01', files: [{ filename: 'client.jar' }] },
      { id: 'client02', project_id: 'client02', files: [{ filename: 'malformed,extra.jar' }] },
      { id: 'client02', project_id: 'another1', files: [{ filename: 'wrong.jar' }] },
    ];
  });
  assert.deepEqual(await mr.clientFiles({ MODRINTH_VERSION: 'build001' }), ['mods/client.jar']);
});

test('domestic NeoForge without a pin prepares a verified installer at startup even without an agent', async (t) => {
  const id = 'srv_auto_neo';
  const env = { TYPE: 'NEOFORGE', VERSION: '26.4' };
  t.after(() => boot.clean(id));
  settings.set('downloadSource', { mode: 'official' });
  assert.equal(boot.plan({ id, env }, { ...env }), null);
  settings.set('downloadSource', { mode: 'bmclapi' });
  t.after(() => settings.set('downloadSource', { mode: 'official' }));
  for (const override of [
    { NEOFORGE_INSTALLER: '/data/my.jar' },
    { NEOFORGE_INSTALLER_URL: 'https://example.org/my.jar' },
    { VERSION: 'LATEST' },
  ])
    assert.equal(boot.plan({ id, env }, { ...env, ...override }), null);
  const jar = await require('./helpers/zipfix').buildZip(dataPath('neo-installer.jar'), {
    'install_profile.json': JSON.stringify({ minecraft: '26.4' }),
    'version.json': JSON.stringify({ inheritsFrom: '26.4' }),
  });
  const hash = require('node:crypto').createHash('sha256').update(fs.readFileSync(jar)).digest('hex');
  const requests = [];
  t.mock.method(require('../src/services/downloads/sources'), 'request', async (url, opts, consume) => {
    requests.push(opts.mirrorPath || url);
    if (opts.mirrorPath)
      return consume(
        new Response(
          '<metadata><version>26.4.0.9-beta</version><version>26.4.0.32-beta</version><version>26.4.0.33+pre-1</version><version>26.4.1.50</version></metadata>'
        ),
        true
      );
    if (url.endsWith('.sha1')) throw Error('official Maven offline');
    return consume(new Response(hash));
  });
  const files = [];
  t.mock.method(cache, 'artifact', async (input) => {
    files.push(input);
    return jar;
  });
  const plan = boot.plan({ id, env }, env);
  assert.equal(plan.label, 'game');
  assert.deepEqual(requests, []);
  await boot.run(id, { Labels: { [boot.LABEL]: plan.label }, Env: ['TYPE=NEOFORGE', 'VERSION=26.4'] });
  assert.equal(requests[0], '/maven/net/neoforged/neoforge/maven-metadata.xml');
  assert.match(requests[2], /^https:\/\/maven\.creeperhost\.net\/.*\.sha256$/);
  assert.equal(files[0].digest, hash);
  assert.equal(
    files[0].mirrorPath,
    '/maven/net/neoforged/neoforge/26.4.0.32-beta/neoforge-26.4.0.32-beta-installer.jar'
  );
  assert.equal(env.NEOFORGE_VERSION, undefined);
  assert.ok(fs.existsSync(path.join(boot.stage(id), 'installer.jar')));
  assert.ok(fs.existsSync(path.join(boot.stage(id), 'ready')));
});

test('queued zip survives cancel, recreation and failed import, then completes once in official mode', async (t) => {
  const queue = require('../src/services/downloads/zipImport');
  const importer = require('../src/services/contentZip');
  const id = 'srv_queue_retry';
  const env = { TYPE: 'FABRIC', VERSION: '26.3' };
  const archive = dataPath('queued-test.zip');
  fs.writeFileSync(archive, 'bytes');
  queue.stage(id, { zipPath: archive, selections: ['mods/a.jar'], actor: 'test', applyOverrides: true });
  settings.set('downloadSource', { mode: 'official' });
  t.after(() => {
    boot.clean(id);
    queue.clean(id);
  });
  const config = () => ({
    Labels: { [boot.LABEL]: boot.plan({ id, env }, env).label },
    Env: ['TYPE=FABRIC', 'VERSION=26.3'],
  });
  let attempt = 0;
  t.mock.method(importer, 'importForServer', async (server, file, opts) => {
    assert.equal(server, id);
    assert.equal(fs.readFileSync(file, 'utf8'), 'bytes');
    assert.deepEqual(opts.selections, ['mods/a.jar']);
    assert.equal(opts.applyOverrides, true);
    attempt++;
    if (attempt === 1) boot.cancel(id);
    return {
      failed: attempt === 2 ? [{ name: 'a.jar', reason: 'timeout' }] : [],
      blocked: [],
      skipped: [],
      installed: [],
    };
  });
  await boot.run(id, config());
  assert.equal(queue.read(id).pending, true);
  boot.clean(id);
  await boot.run(id, config());
  assert.ok(fs.existsSync(path.join(boot.stage(id), 'failed')));
  assert.ok(!fs.existsSync(path.join(boot.stage(id), 'ready')));
  assert.equal(queue.read(id).report.failed[0].name, 'a.jar');
  await boot.run(id, config());
  assert.ok(fs.existsSync(path.join(boot.stage(id), 'ready')));
  assert.equal(queue.read(id).pending, false);
  assert.equal(boot.plan({ id, env }, env), null);
  assert.equal(attempt, 3);
});
