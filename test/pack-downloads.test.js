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
        files: [mod('shared'), mod('filtered'), mod('gui'), { ...mod('client'), env: { server: 'unsupported' } }],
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
      t.mock.method(require('../src/services/downloads/packRules'), 'imageRules', async () => ({
        globalExcludes: ['filtered'],
      }));
      await packs.prepare(
        'srv_' + loader,
        env,
        dir,
        async (manifest) => {
          assert.deepEqual(manifest.dependencies, deps);
          return ['mods/gui.jar'];
        },
        () => {}
      );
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

test('prefetch respects native image, pack and manual rules with force-includes first', async (t) => {
  const { selector, imageRules } = require('../src/services/downloads/packRules');
  const native = {
    globalExcludes: ['FancyMenu', '/(^|/)figura-/'],
    globalForceIncludes: ['/(^|/)s-lib-/'],
    modpacks: { example: { excludes: ['map'], forceIncludes: ['keep'] } },
  };
  const cmd = t.mock.method(require('../src/docker/containers'), 'execCaptureChecked', async (id, args) => {
    assert.equal(id, 'srv_rules');
    assert.deepEqual(args, ['head', '-c', '262145', '/image/modrinth-exclude-include.json']);
    return { exitCode: 0, stdout: JSON.stringify(native) };
  });
  const env = { MODRINTH_EXCLUDE_FILES: 'render # client only, old', MODRINTH_FORCE_INCLUDE_FILES: 'required' };
  const rules = await imageRules('srv_rules', env, () => {});
  assert.deepEqual(
    await imageRules('srv_rules', { MODRINTH_DEFAULT_EXCLUDE_INCLUDES: '/data/custom.json' }, () => {}),
    {}
  );
  assert.equal(cmd.mock.callCount(), 1);
  const include = selector(rules, 'example', env, ['mods/required.jar', 'mods/client.jar']);
  for (const path of [
    'mods/fancymenu.jar',
    'mods/figura-1.jar',
    'mods/xaerosMAP.jar',
    'mods/render.jar',
    'mods/client.jar',
  ])
    assert.equal(include({ path }), false, path);
  for (const path of ['mods/s-lib-1.jar', 'mods/keep-map.jar', 'mods/required.jar'])
    assert.equal(include({ path, env: { server: 'unsupported' } }), true, path);
  assert.equal(include({ path: 'mods/shared.jar' }), true);
  assert.ok(selector(rules, 'other', {}, [])({ path: 'mods/map.jar' }));
});

test('bare index resolves exact secondary artifacts through the MSM library without fetching a pack', async (t) => {
  const data = Buffer.from('exact secondary build');
  const hashes = { sha1: crypto.createHash('sha1').update(data).digest('hex'), sha512: sha512(data) };
  const env = { MODRINTH_LOADER: 'forge', VERSION: '1.20.1' };
  const entry = {
    path: 'mods/renamed.jar',
    hashes,
    fileSize: data.length,
    downloads: ['https://example.com/old-link.jar'],
  };
  const text = JSON.stringify({
    game: 'minecraft',
    dependencies: { minecraft: '1.20.1', forge: '47.4.10' },
    files: [entry, { ...entry, path: 'mods/client.jar', env: { server: 'unsupported' } }],
  });
  const dir = dataPath('stage', 'index');
  fs.mkdirSync(dir, { recursive: true });
  const lookup = t.mock.method(api, 'getVersionsByHashes', async (list) => {
    assert.deepEqual(list, [hashes.sha1]);
    return {
      [hashes.sha1]: {
        id: 'abcdefgh',
        project_id: '12345678',
        files: [
          { primary: true, url: cdn + 'wrong.jar', hashes: { ...hashes, sha512: 'f'.repeat(128) } },
          { url: cdn + 'secondary.jar', hashes, size: data.length },
        ],
      },
    };
  });
  t.mock.method(api, 'getProjectsBulk', async () => ({ 12345678: { title: 'Pinned' } }));
  t.mock.method(install, 'prepare', async () => []);
  const download = t.mock.method(require('../src/services/library'), 'downloadToLibrary', async (url, meta) => {
    assert.equal(url, cdn + 'secondary.jar');
    assert.equal(meta.fileId, 'abcdefgh');
    assert.deepEqual(meta.expectedHashes, hashes);
    assert.equal(meta.filename, 'renamed.jar');
    fs.writeFileSync(path.join(dir, 'library.jar'), data);
    return { rel_path: 'stage/index/library.jar' };
  });
  const result = await packs.prepareIndex('srv_index', {
    dir,
    text,
    slug: 'index',
    rules: {},
    env,
    exclusions: async () => [],
    log: () => {},
  });
  assert.equal(lookup.mock.callCount(), 1);
  assert.equal(download.mock.callCount(), 1);
  assert.deepEqual(result.ready, { 0: true });
  assert.equal(result.total, 1);
  assert.deepEqual(fs.readFileSync(path.join(result.stage, '0')), data);
});

test('large public files use bounded ranges on the canonical CDN and verify the reassembled bytes', async (t) => {
  const { CHUNK } = require('../src/services/downloads/segments');
  const { tracking } = require('../src/services/downloads/sources');
  const data = Buffer.concat([1, 2, 3, 4, 5].map((n) => Buffer.alloc(n === 5 ? 239 : CHUNK, n)));
  const url = cdn + 'big.jar';
  const log = [];
  let pending = 0,
    peak = 0;
  const stub = t.mock.method(guard, 'safeFetch', async (target, opts) => {
    const range = opts.rangeFor?.value || opts.headers.Range;
    if (target !== url) {
      assert.equal(opts.headers.Range, undefined);
      assert.equal(opts.rangeFor.url, url);
    }
    const [start, end] = range.slice(6).split('-').map(Number);
    peak = Math.max(peak, ++pending);
    await new Promise((r) => setImmediate(r));
    pending--;
    return Object.assign(
      new Response(data.subarray(start, end + 1), {
        status: 206,
        headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + data.length },
      }),
      { hostname: 'cdn.modrinth.com', family: 4 }
    );
  });
  const spec = { ...mapped(url), digest: sha512(data), size: data.length, limit: data.length };
  const file = await tracking.run({ record: (row) => log.push(row), log: () => {} }, () => cache.artifact(spec));
  assert.equal(stub.mock.callCount(), 5);
  assert.equal(peak, 3);
  assert.deepEqual(fs.readFileSync(file), data);
  assert.equal(log.at(-1).status, 'verified');
  assert.equal(log.at(-1).bytes, data.length);
  assert.deepEqual(log.at(-1).routes, ['cdn.modrinth.com/IPv4']);
});

test('failed ranges resume sequentially from the last verified-length prefix', async (t) => {
  const { CHUNK, MIN } = require('../src/services/downloads/segments');
  const data = Buffer.alloc(MIN + CHUNK, 55);
  const url = cdn + 'retry.jar';
  let resumed = false;
  t.mock.method(guard, 'safeFetch', async (target, opts) => {
    if (opts.rangeFor)
      return Object.assign(
        new Response(data.subarray(0, CHUNK), {
          status: 206,
          headers: { 'content-range': 'bytes 0-' + (CHUNK - 1) + '/' + data.length },
        }),
        { hostname: 'cdn.modrinth.com' }
      );
    assert.equal(target, url);
    if (!opts.headers.Range.endsWith('-')) return new Response('invalid range');
    assert.equal(opts.headers.Range, 'bytes=' + CHUNK + '-');
    resumed = true;
    return new Response(data.subarray(CHUNK), {
      status: 206,
      headers: { 'content-range': 'bytes ' + CHUNK + '-' + (data.length - 1) + '/' + data.length },
    });
  });
  const file = await cache.artifact({ ...mapped(url), digest: sha512(data), size: data.length, limit: data.length });
  assert.deepEqual(fs.readFileSync(file), data);
  assert.equal(resumed, true);
});

test('recover a failed hash POST by project ID, version ID and matching digests only', async (t) => {
  const { resolveMrpackEntries } = require('../src/services/contentZip');
  const f = { path: 'mods/local.jar', sha1: '1'.repeat(40), sha512: '2'.repeat(128), url: cdn + 'old.jar' };
  const version = {
    project_id: '12345678',
    id: 'abcdefgh',
    files: [{ url: cdn + 'actual.jar', hashes: { sha1: f.sha1, sha512: f.sha512 } }],
  };
  let status = 502;
  t.mock.method(api, 'getVersionsByHashes', async () => {
    throw Object.assign(new Error('POST failed'), { status });
  });
  const get = t.mock.method(api, 'getVersionsBulk', async (ids) => {
    assert.deepEqual(ids, ['abcdefgh']);
    return [version];
  });
  t.mock.method(api, 'getProjectsBulk', async () => ({}));
  const resolve = async () => (await resolveMrpackEntries([f])).items[0];
  assert.equal((await resolve()).downloadUrl, cdn + 'actual.jar');
  version.project_id = 'wrong123';
  assert.equal((await resolve()).projectId, null);
  version.project_id = '12345678';
  version.files[0].hashes.sha512 = '3'.repeat(128);
  assert.equal((await resolve()).downloadUrl, f.url);
  status = 429;
  assert.equal((await resolve()).projectId, null);
  assert.equal(get.mock.callCount(), 3);
});

test('backup metadata requests use only public pinned IDs and discard unrelated releases', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('network down');
  });
  const mirror = t.mock.method(guard, 'safeFetch', async (url) => {
    const target = new URL(url);
    assert.equal(target.origin + target.pathname, 'https://mod.mcimirror.top/modrinth/v2/versions');
    assert.deepEqual(JSON.parse(target.searchParams.get('ids')), ['public01']);
    return Response.json([{ id: 'public01' }, { id: 'injected' }]);
  });
  assert.deepEqual(await api.getVersionsBulk(['public01']), [{ id: 'public01' }]);
  await assert.rejects(api.getVersionsBulk(['private/value']), /network down/);
  assert.equal(mirror.mock.callCount(), 1);
});

test('a trailing pack index with a data descriptor resolves early without trusting corrupt bytes', async () => {
  const { partialIndex } = require('../src/services/downloads/earlyIndex');
  const text = JSON.stringify({ game: 'minecraft', files: [] });
  const zip = await jarBuffer({ 'overrides/options.txt': crypto.randomBytes(2000), 'modrinth.index.json': text });
  const offset = zip.indexOf('modrinth.index.json') - 30;
  assert.equal(partialIndex(zip.subarray(offset), offset), text);
  zip[offset + 30 + 19] ^= 1;
  assert.equal(partialIndex(zip.subarray(offset), offset), null);
});

test('rename-safe local reuse checks the digest before making an independent copy', async (t) => {
  const { tracking } = require('../src/services/downloads/sources');
  const bytes = Buffer.from('verified local copy');
  const digest = sha512(bytes);
  const local = dataPath('library', 'renamed.jar');
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, bytes);
  const db = require('../src/db');
  const all = db.all;
  t.mock.method(db, 'all', (sql, ...args) =>
    sql.startsWith('SELECT rel_path FROM library_files') ? [{ rel_path: 'library/renamed.jar' }] : all(sql, ...args)
  );
  const net = t.mock.method(guard, 'safeFetch', async () => {
    throw new Error('unexpected network');
  });
  const dest = await tracking.run({ serverId: 'srv_local' }, () =>
    cache.artifact({ ...mapped(cdn + 'local.jar'), size: bytes.length, limit: bytes.length, digest })
  );
  fs.writeFileSync(local, 'replacement');
  assert.deepEqual(fs.readFileSync(dest), bytes);
  assert.equal(net.mock.callCount(), 0);
});

test('a configured digest mirror works without MCIM or upstream and always verifies', async (t) => {
  const bytes = 'verified by digest',
    digest = sha512(bytes);
  const spec = mapped(cdn + 'test.jar', { domestic: true, modMirror: 'https://mirror.example/downloads' });
  const fetch = t.mock.method(guard, 'safeFetch', async (url) => {
    assert.equal(url, 'https://mirror.example/downloads/' + digest + '.jar');
    return new Response(bytes);
  });
  const dest = await cache.artifact({ ...spec, size: bytes.length, limit: bytes.length, digest });
  assert.equal(fs.readFileSync(dest, 'utf8'), bytes);
  assert.equal(fetch.mock.callCount(), 1);
});

test('pack overrides use environment, matching crash evidence and force-includes, never names', async (t) => {
  const { inspectOverrides } = require('../src/services/downloads/overrides');
  const id = 'srv_clients';
  const jar = await jarBuffer({ 'fabric.mod.json': JSON.stringify({ id: 'sample', environment: 'client' }) });
  const root = dataPath('servers', id);
  fs.mkdirSync(path.join(root, 'mods'), { recursive: true });
  fs.mkdirSync(path.join(root, 'crash-reports'), { recursive: true });
  const zip = path.join(root, 'fixture.mrpack');
  fs.writeFileSync(
    zip,
    await jarBuffer({
      'overrides/mods/client.jar': jar,
      'overrides/mods/other.jar': 'same',
      'overrides/mods/user.jar': 'user',
    })
  );
  fs.writeFileSync(path.join(root, 'mods/other.jar'), 'same');
  fs.writeFileSync(
    path.join(root, 'crash-reports/crash-2026-12-15_10.00.00-fml.txt'),
    '-- MOD sample --\nMod File: /data/mods/other.jar\nException message: java.lang.ClassNotFoundException: net.minecraft.client.renderer.Sprite\n'
  );
  t.mock.method(api, 'getVersionsByHashes', async () => ({}));
  const skipped = async (env = {}) => (await inspectOverrides(id, zip, ['overrides/'], env)).map((m) => m.path).sort();
  assert.deepEqual(await skipped(), ['mods/client.jar', 'mods/other.jar']);
  fs.writeFileSync(path.join(root, 'mods/other.jar'), 'edit');
  assert.deepEqual(await skipped({ MODRINTH_FORCE_INCLUDE_FILES: 'client.jar' }), []);
});

test('native CurseForge boot serves the verified archive and allowed required mods through the itzg repo', async (t) => {
  const cf = require('../src/services/curseforgeApi');
  const manifest = {
    manifestType: 'minecraftModpack',
    minecraft: { version: '1.21.1', modLoaders: [{ id: 'neoforge-21.1.248', primary: true }] },
    files: [
      { projectID: 11, fileID: 1234, required: true },
      { projectID: 22, fileID: 5678, required: false },
      { projectID: 33, fileID: 6789, required: true },
    ],
  };
  const root = dataPath('stage', 'cf-native');
  fs.mkdirSync(dataPath('tmp'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  const archive = await jarBuffer({ 'manifest.json': JSON.stringify(manifest) });
  const bytes = Buffer.from('pinned curseforge file');
  const hashes = (b) => [{ algo: 1, value: crypto.createHash('sha1').update(b).digest('hex') }];
  const project = { slug: 'fixture', classId: 4471, modId: 900 };
  const env = { TYPE: 'AUTO_CURSEFORGE', CF_SLUG: project.slug, CF_FILE_ID: '321' };
  assert.equal(packs.pinnedCurseforge(env), true);
  assert.equal(packs.pinnedCurseforge({ ...env, CF_DOWNLOADS_REPO: '/manual' }), false);
  t.mock.method(cf, 'getModBySlug', async () => project);
  t.mock.method(cf, 'getMod', async () => project);
  t.mock.method(cf, 'getFile', async () => ({
    modId: 900,
    fileId: 321,
    fileLength: archive.length,
    hashes: hashes(archive),
    downloadUrl: 'https://edge.forgecdn.net/files/123/4/fixture.zip',
  }));
  const hud = hashes(Buffer.from('client HUD'))[0].value;
  t.mock.method(api, 'getVersionsByHashes', async (keys) =>
    keys.includes(hud)
      ? {
          [hud]: { project_id: 'hud', files: [{ hashes: { sha1: hud } }] },
        }
      : {}
  );
  t.mock.method(api, 'getProjectsBulk', async () => ({ hud: { server_side: 'unsupported' } }));
  t.mock.method(cf, 'getFilesBulk', async () => [
    {
      fileId: 6789,
      modId: 33,
      fileName: 'hud.jar',
      hashes: [{ algo: 1, value: hud }],
      fileLength: 10,
      downloadUrl: 'https://edge.forgecdn.net/files/678/9/hud.jar',
    },
    {
      fileId: 1234,
      modId: 11,
      fileLength: bytes.length,
      hashes: hashes(bytes),
      fileName: 'allowed.jar',
      name: 'allowed',
      downloadUrl: 'https://edge.forgecdn.net/files/123/5/allowed.jar',
    },
  ]);
  t.mock.method(cf, 'getModsBulk', async () => []);
  t.mock.method(install, 'prepare', async () => []);
  const net = t.mock.method(guard, 'safeFetch', async (url) => new Response(url.endsWith('.zip') ? archive : bytes));
  await packs.prepareNativeCurseforge('srv_cfnative', env, root, () => {});
  assert.deepEqual(fs.readFileSync(path.join(root, 'pack/curseforge.zip')), archive);
  assert.deepEqual(fs.readFileSync(path.join(root, 'pack/downloads/mods/allowed.jar')), bytes);
  assert.equal(fs.readFileSync(path.join(root, 'pack/cf-client-mods'), 'utf8'), '33');
  assert.equal(fs.existsSync(path.join(root, 'pack/downloads/mods/hud.jar')), false);
  const players = require('../src/services/playerMods');
  assert.equal(players.read('srv_cfnative').automatic.files[0].sha1, hud);
  const upload = dataPath('tmp', 'test-cf-players.zip');
  fs.writeFileSync(upload, archive);
  const preview = await require('../src/services/contentZip').previewStandalone(upload);
  assert.deepEqual(preview.skipped.clientOnly, ['mods/hud.jar']);
  assert.equal(net.mock.callCount(), 2);
});

test('a resumed pack requests its trailing manifest early and commits each range once in order', async (t) => {
  const { CHUNK } = require('../src/services/downloads/segments');
  const zip = await jarBuffer({
    'overrides/assets.bin': crypto.randomBytes(5 * CHUNK),
    'modrinth.index.json': '{"game":"minecraft","files":[]}',
  });
  const digest = sha512(zip);
  const url = cdn + 'pack.mrpack';
  fs.writeFileSync(path.join(cache.cacheDir(), digest + '.part'), zip.subarray(0, CHUNK));
  const requests = [];
  t.mock.method(guard, 'safeFetch', async (_, opts) => {
    const [start, end] = (opts.rangeFor?.value || opts.headers.Range).slice(6).split('-').map(Number);
    requests.push([start, end]);
    return Object.assign(
      new Response(zip.subarray(start, end + 1), {
        status: 206,
        headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + zip.length },
      }),
      { hostname: 'cdn.modrinth.com' }
    );
  });
  let index;
  const file = await cache.artifact({
    ...mapped(url),
    size: zip.length,
    limit: zip.length,
    digest,
    onBlock: (data, offset) => {
      index = require('../src/services/downloads/earlyIndex').partialIndex(data, offset);
    },
  });
  assert.equal(requests[1][1], zip.length - 1);
  assert.equal(
    requests.reduce((sum, [a, b]) => sum + b - a + 1, 0),
    zip.length - CHUNK
  );
  assert.equal(JSON.parse(index).game, 'minecraft');
  assert.deepEqual(fs.readFileSync(file), zip);
});

test('native catalog omits client archives but preserves required server overrides for both formats', async (t) => {
  const cf = require('../src/services/curseforgeApi');
  let zip, file, hash, manifest;
  const project = { id: 'project1', slug: 'fixture', modId: 33, classId: 4471, project_type: 'modpack' };
  t.mock.method(api, 'getProject', async () => project);
  t.mock.method(api, 'getVersion', async () => ({ id: 'version1', project_id: project.id, files: [file] }));
  t.mock.method(cf, 'getMod', async () => project);
  t.mock.method(cf, 'getFile', async () => ({
    modId: 33,
    fileId: 100,
    fileLength: zip.length,
    hashes: [{ algo: 1, value: hash }],
    downloadUrl: 'https://edge.forgecdn.net/files/1/2/pack.zip',
  }));
  const fetched = t.mock.method(cache, 'artifact', async () => '/full/archive');
  const ranges = t.mock.method(guard, 'safeFetch', async (_, opts) => {
    const [start, end] = opts.headers.Range.slice(6).split('-').map(Number);
    assert.ok(end - start + 1 < zip.length);
    return new Response(zip.subarray(start, end + 1), {
      status: 206,
      headers: { 'content-range': 'bytes ' + start + '-' + end + '/' + zip.length },
    });
  });
  for (const mr of [true, false]) {
    const name = mr ? 'modrinth.index.json' : 'manifest.json';
    const args = mr ? ['modrinth', 'project1', 'version1'] : ['curseforge', '33', '100'];
    manifest = JSON.stringify(
      mr
        ? { game: 'minecraft', files: [], dependencies: { minecraft: '1.21.1', neoforge: '21.1.248' } }
        : {
            manifestType: 'minecraftModpack',
            minecraft: { version: '1.20.1', modLoaders: [{ id: 'forge-47.4.10' }] },
            files: [],
          }
    );
    for (const bundled of [false, true]) {
      const rest = {
        [bundled ? 'overrides/mods/custom.jar' : 'client-overrides/assets.bin']: crypto.randomBytes(400000),
      };
      zip = await jarBuffer(mr ? { ...rest, [name]: manifest } : { [name]: manifest, ...rest });
      hash = crypto.createHash('sha1').update(zip).digest('hex');
      file = { size: zip.length, url: cdn + 'pack.mrpack', filename: 'pack.mrpack', hashes: { sha512: sha512(zip) } };
      const dir = dataPath('stage', args[0]);
      fs.mkdirSync(dir, { recursive: true });
      const result = await packs.catalogArchive(...args, () => {}, null, dir);
      if (bundled) assert.equal(result.archive, '/full/archive');
      else assert.ok(fs.statSync(result.archive).size < 4096);
      const count = ranges.mock.callCount();
      assert.equal((await packs.catalogIndex(...args)).text, manifest);
      assert.equal(ranges.mock.callCount(), count);
    }
  }
  assert.equal(fetched.mock.callCount(), 2);
});

test('manifest-only mode refuses full responses and never falls back to archive downloads', async (t) => {
  const file = {
    size: 1048576,
    url: cdn + 'limited.mrpack',
    filename: 'limited.mrpack',
    hashes: { sha512: '9'.repeat(128) },
  };
  t.mock.method(api, 'getProject', async () => ({ id: 'project1', project_type: 'modpack' }));
  t.mock.method(api, 'getVersion', async () => ({ id: 'version1', project_id: 'project1', files: [file] }));
  t.mock.method(guard, 'safeFetch', async () => new Response('full download'));
  const fetch = t.mock.method(cache, 'artifact', async () => {
    throw Error('unexpected full pack');
  });
  await assert.rejects(packs.catalogIndex('modrinth', 'project1', 'version1'), /manifest separately/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('multiple trusted manifest URLs retain a working alternative and ignore duplicate or private candidates', async (t) => {
  const digest = sha512('alt');
  const one = cdn + 'first.jar',
    two = cdn + 'last.jar';
  const spec = packs.publicArtifact(
    { hashes: { sha512: digest }, fileSize: 3, downloads: [one, one, 'https://127.0.0.1/blocked', two] },
    one,
    3
  );
  const urls = [];
  t.mock.method(guard, 'safeFetch', async (url) => {
    urls.push(url);
    return url.endsWith('last.jar') ? new Response('alt') : new Response('', { status: 404 });
  });
  assert.equal(fs.readFileSync(await cache.artifact(spec), 'utf8'), 'alt');
  assert.equal(urls.length, 3);
  assert.equal(
    urls.some((u) => u.includes('127.0.0.1')),
    false
  );
});

test('verified pack scheduling does not wait for a slow large prefetch and keeps ranges enabled', async (t) => {
  const { MIN } = require('../src/services/downloads/segments');
  const sha1 = '1'.repeat(40);
  const data = Buffer.from('warm test');
  const hashes = { sha1, sha512: sha512(data) };
  const item = { path: 'mods/large.jar', hashes, fileSize: MIN + 10, downloads: [cdn + 'large.jar'] };
  const text = JSON.stringify({
    game: 'minecraft',
    dependencies: { minecraft: '1.21.1', neoforge: '21.1.248' },
    files: [item],
  });
  const dir = dataPath('stage', 'overlap');
  fs.mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, 'test.zip');
  fs.writeFileSync(archive, await jarBuffer({ 'modrinth.index.json': text }));
  const file = { filename: 'sample.mrpack', url: cdn + 'sample.mrpack', hashes: { sha512: 'f'.repeat(128) } };
  t.mock.method(api, 'getVersion', async () => ({
    id: 'version1',
    project_id: 'project1',
    files: [file],
    dependencies: [{ dependency_type: 'embedded', project_id: '12345678', version_id: 'abcdefgh' }],
  }));
  t.mock.method(api, 'getProject', async () => ({ id: 'project1', slug: 'sample', project_type: 'modpack' }));
  t.mock.method(api, 'getVersionsByHashes', async () => ({
    [sha1]: {
      project_id: '12345678',
      id: 'abcdefgh',
      files: [{ hashes, url: cdn + 'large.jar', size: item.fileSize }],
    },
  }));
  t.mock.method(api, 'getProjectsBulk', async () => ({}));
  t.mock.method(require('../src/services/downloads/packRules'), 'imageRules', async () => ({}));
  t.mock.method(install, 'prepare', async () => []);
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  let ranges = false,
    waiting = false,
    overlap = false;
  t.mock.method(cache, 'artifact', async (spec) => {
    if (spec.url.endsWith('.mrpack')) {
      spec.onBlock(fs.readFileSync(archive), 0);
      await started.promise;
      return archive;
    }
    ranges = spec.allowSegments;
    waiting = true;
    started.resolve();
    await pending.promise;
    waiting = false;
    return archive;
  });
  const timer = setTimeout(() => pending.resolve(), 1500);
  t.after(() => {
    clearTimeout(timer);
    pending.resolve();
  });
  t.mock.method(require('../src/services/library'), 'downloadToLibrary', async () => {
    fs.writeFileSync(path.join(dir, 'large.jar'), data);
    return { rel_path: 'stage/overlap/large.jar' };
  });
  await packs.prepare(
    'srv_overlap',
    { MODRINTH_MODPACK: 'sample', MODRINTH_VERSION: 'version1' },
    dir,
    async () => {
      overlap = waiting;
      pending.resolve();
      return [];
    },
    () => {}
  );
  assert.equal(ranges, true);
  assert.equal(overlap, true);
});
