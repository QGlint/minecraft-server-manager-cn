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
