'use strict';

// applyPack keeps the user's pack tuning (disabled pack mods, force-includes,
// install knobs) when only the version of the same pack changes, and starts
// clean when the pack itself changes.

require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app'); // migrates the DB + gives us seedServer()
const db = require('../src/db');
const packs = require('../src/services/packs');

const envOf = (id) => JSON.parse(db.get('SELECT env_json FROM servers WHERE id = ?', id).env_json);
const setEnv = (id, env) => db.run('UPDATE servers SET env_json = ? WHERE id = ?', JSON.stringify(env), id);

const modrinth = (projectRef, versionId) => ({
  platform: 'modrinth',
  projectRef,
  projectName: projectRef,
  versionId,
  versionName: versionId,
  mcVersion: '1.20.1',
  loaders: ['fabric'],
});

test('a Modrinth version change keeps disabled pack mods and the other tuning', async () => {
  const id = app.seedServer('srv_tunemr');
  await packs.applyPack(id, modrinth('adrenaserver', 'v1'), { actor: 'test', force: true });
  setEnv(id, {
    ...envOf(id),
    MODRINTH_EXCLUDE_FILES: 'sodium\nlithium',
    MODRINTH_FORCE_INCLUDE_FILES: 'iris',
    MODRINTH_OVERRIDES_EXCLUSIONS: 'mods/gui-*,options.txt',
    MODRINTH_IGNORE_MISSING_FILES: 'config/*.json',
    MODRINTH_FORCE_SYNCHRONIZE: 'true',
    MODRINTH_PROJECTS: 'chunky',
    VIEW_DISTANCE: '10',
  });

  await packs.applyPack(id, modrinth('Adrenaserver', 'v2'), { actor: 'test', force: true });
  const env = envOf(id);
  assert.equal(env.MODRINTH_VERSION, 'v2');
  assert.equal(env.MODRINTH_EXCLUDE_FILES, 'sodium\nlithium');
  assert.equal(env.MODRINTH_FORCE_INCLUDE_FILES, 'iris');
  assert.equal(env.MODRINTH_OVERRIDES_EXCLUSIONS, 'mods/gui-*,options.txt');
  assert.equal(env.MODRINTH_IGNORE_MISSING_FILES, 'config/*.json');
  assert.equal(env.MODRINTH_FORCE_SYNCHRONIZE, 'true');
  assert.equal(env.MODRINTH_PROJECTS, 'chunky');
  assert.equal(env.VIEW_DISTANCE, '10');
});

test('switching to a different Modrinth pack drops the old pack tuning', async () => {
  const id = app.seedServer('srv_tunemr2');
  await packs.applyPack(id, modrinth('adrenaserver', 'v1'), { actor: 'test', force: true });
  setEnv(id, {
    ...envOf(id),
    MODRINTH_EXCLUDE_FILES: 'sodium',
    MODRINTH_OVERRIDES_EXCLUSIONS: 'mods/gui-*',
    VIEW_DISTANCE: '10',
  });

  await packs.applyPack(id, modrinth('fabulously-optimized', 'f1'), { actor: 'test', force: true });
  const env = envOf(id);
  assert.equal(env.MODRINTH_MODPACK, 'fabulously-optimized');
  assert.equal(env.MODRINTH_EXCLUDE_FILES, undefined);
  assert.equal(env.MODRINTH_OVERRIDES_EXCLUSIONS, undefined);
  assert.equal(env.VIEW_DISTANCE, '10');
});

test('a CurseForge version change on a server with no pack record keeps exclusions, drops the loader override', async () => {
  const id = app.seedServer('srv_tunecf');
  setEnv(id, {
    CF_SLUG: 'all-the-mods-10',
    CF_FILE_ID: '111',
    CF_MOD_LOADER_VERSION: '47.4.0',
    CF_EXCLUDE_MODS: 'jei',
    CF_IGNORE_MISSING_FILES: 'mods/x.jar',
  });

  await packs.applyPack(
    id,
    {
      platform: 'curseforge',
      projectRef: 'all-the-mods-10',
      projectName: 'All the Mods 10',
      versionId: '222',
      versionName: '2.0',
    },
    { actor: 'test', force: true }
  );
  const env = envOf(id);
  assert.equal(env.CF_FILE_ID, '222');
  assert.equal(env.CF_EXCLUDE_MODS, 'jei');
  assert.equal(env.CF_IGNORE_MISSING_FILES, 'mods/x.jar');
  assert.equal(env.CF_MOD_LOADER_VERSION, undefined);
});

test('a GTNH version change keeps GTNH_DELETE_BACKUPS but never SKIP_GTNH_UPDATE_CHECK', async () => {
  const id = app.seedServer('srv_tunegt');
  const gtnh = (v) => ({
    platform: 'gtnh',
    projectRef: 'gtnh',
    projectName: 'GT New Horizons',
    versionId: v,
    versionName: v,
  });
  await packs.applyPack(id, gtnh('2.7.4'), { actor: 'test', force: true });
  setEnv(id, { ...envOf(id), GTNH_DELETE_BACKUPS: 'true', SKIP_GTNH_UPDATE_CHECK: 'true' });

  await packs.applyPack(id, gtnh('2.8.4'), { actor: 'test', force: true });
  const env = envOf(id);
  assert.equal(env.GTNH_PACK_VERSION, '2.8.4');
  assert.equal(env.GTNH_DELETE_BACKUPS, 'true');
  assert.equal(env.SKIP_GTNH_UPDATE_CHECK, undefined);
});

test('Modrinth version URLs stay pinned and mismatched projects cannot supply a different pack', async (t) => {
  const api = require('../src/services/modrinthApi');
  const project = { projectId: 'abc', slug: 'test', projectType: 'modpack', versionId: 'pin' };
  const file = { id: 'pin', project_id: 'abc', game_versions: ['1.20.1'], loaders: ['forge'] };
  t.mock.method(api, 'resolveUrl', async () => project);
  t.mock.method(api, 'getVersions', async () => [{ ...file, id: 'newer', version_type: 'release' }]);
  t.mock.method(api, 'getVersion', async () => file);
  const resolve = () => packs.resolvePack('modrinth', 'https://modrinth.com/modpack/test/version/pin');
  assert.equal((await resolve()).versionId, 'pin');
  file.project_id = 'other';
  await assert.rejects(resolve, /does not belong/);
  project.versionId = null;
  await assert.rejects(resolve, /not found/);
});

test('a selected full Modrinth version is reused at boot without a single-version request', async (t) => {
  const api = require('../src/services/modrinthApi');
  const file = {
    id: 'pack1234',
    project_id: 'pack5678',
    game_versions: ['1.20.1'],
    loaders: ['forge'],
    files: [{ filename: 'test.mrpack' }],
  };
  t.mock.method(api, 'resolveUrl', async () => ({
    projectId: file.project_id,
    slug: 'sample',
    projectType: 'modpack',
  }));
  t.mock.method(api, 'getVersions', async () => [file]);
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected network request');
  });
  const result = await packs.resolvePack('modrinth', 'sample', { versionId: file.id });
  assert.deepEqual(await api.getVersion(result.versionId), file);
});
