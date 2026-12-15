'use strict';
require('./helpers/env');
const test = require('node:test');
const assert = require('node:assert/strict');
const settings = require('../src/services/settings');
const images = require('../src/docker/images');
const { getDocker } = require('../src/docker/connect');
require('../src/db/migrate').migrate();

const hub = 'itzg/minecraft-server:java21';
const ghcr = 'ghcr.io/' + hub;
const dao = 'docker.m.daocloud.io/' + hub;

function select(mode, registry) {
  settings.set('downloadSource', { mode: 'auto', image: { mode, registry } });
}

test.beforeEach(() => {
  settings.setCountry('cn');
  select('auto');
});

test('automatic follows the region and environment overrides are preserved', (t) => {
  t.after(() => {
    delete process.env.MC_IMAGE_REPO_CN;
    delete process.env.MC_IMAGE_REPO;
  });
  assert.equal(images.imageRef('java21'), dao);
  assert.equal(images.imageRef(), 'docker.m.daocloud.io/itzg/minecraft-server:latest');
  settings.setCountry('us');
  assert.equal(images.imageRef('java21'), hub);
  select('ghcr');
  assert.equal(images.imageRef('java21'), ghcr);
  select('daocloud');
  assert.equal(images.imageRef('java21'), dao);
  settings.setCountry('cn');
  select('hub');
  assert.equal(images.imageRef('java21'), hub);
  process.env.MC_IMAGE_REPO_CN = 'registry.example/itzg/minecraft-server';
  select('auto');
  assert.equal(images.imageRef('java21'), 'registry.example/' + hub);
  select('custom', 'mirror.example/docker.io');
  assert.equal(images.imageRef('java21'), 'mirror.example/docker.io/' + hub);
  process.env.MC_IMAGE_REPO = 'fixed.example/itzg/minecraft-server';
  assert.equal(images.imageSource().fixed, true);
  assert.equal(images.imageRef('java21'), 'fixed.example/' + hub);
});

test('only automatic mode retries the same tag on Hub and uses the actual image ref', async (t) => {
  const docker = getDocker();
  const pulls = [];
  const present = new Set();
  t.mock.method(docker, 'getImage', (ref) => ({
    async inspect() {
      if (!present.has(ref)) throw Object.assign(new Error('missing'), { statusCode: 404 });
      return { Id: 'local-hub-id' };
    },
  }));
  t.mock.method(docker, 'pull', (ref, done) => {
    pulls.push(ref);
    if (ref !== hub) return done(new Error('denied'));
    present.add(ref);
    done(null, {});
  });
  t.mock.method(docker.modem, 'followProgress', (_, done) => done(null));
  assert.equal(await images.ensureImage(dao), hub);
  assert.deepEqual(pulls, [dao, ghcr, hub]);
  assert.equal(await images.localRef(dao), hub);
  assert.equal(await images.imageId(dao), 'local-hub-id');
  assert.equal(await images.ensureImage(dao), hub);
  assert.deepEqual(pulls, [dao, ghcr, hub], 'do not download an already cached Hub image again');
  pulls.length = 0;
  present.add(ghcr);
  assert.equal(await images.ensureImage(dao), ghcr);
  assert.equal(pulls.length, 0);
  select('daocloud');
  await assert.rejects(images.pullImage(dao), /denied/);
  select('custom', 'mirror.example');
  await assert.rejects(images.pullImage(images.imageRef('java21')), /denied/);
  assert.deepEqual(pulls, [dao, 'mirror.example/' + hub]);
});
