'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const crypto = require('node:crypto');
const app = require('./helpers/app');
const auth = require('../src/services/gameAuth');
const servers = require('../src/services/servers');
const cache = require('../src/services/downloads/cache');
const guard = require('../src/utils/urlGuard');
test.before(() => app.start());
test.after(() => app.stop());

test('authentication is derived on rebuild and switching back does not retain an injected argument', () => {
  const id = app.seedServer('srv_auth');
  const env = {
    MSM_AUTH_MODE: 'littleskin',
    ONLINE_MODE: 'false',
    JVM_OPTS: '-Dfoo=bar',
    ENFORCE_SECURE_PROFILE: 'true',
  };
  servers.updateServer(id, { env });
  const actual = servers.assembleEnv(servers.getServer(id));
  assert.equal(actual.ONLINE_MODE, 'true');
  assert.equal(actual.ENFORCE_SECURE_PROFILE, 'true');
  assert.equal(actual.JVM_OPTS, '-Dfoo=bar -javaagent:/msm/authlib-injector.jar=https://littleskin.cn/api/yggdrasil');
  assert.equal(actual.MSM_AUTH_MODE, undefined);
  assert.deepEqual(servers.getServer(id).env, env);
  assert.throws(() => servers.updateServer(id, { previousEnv: {}, env: {} }), /Reload/);
  assert.throws(() => servers.writeServerProperties(id, 'online-mode=false\n'), /authentication/);
  for (const mode of ['official', 'offline']) {
    servers.updateServer(id, { env: { ...env, MSM_AUTH_MODE: mode } });
    const reset = servers.assembleEnv(servers.getServer(id));
    assert.equal(reset.JVM_OPTS, env.JVM_OPTS);
    assert.equal(reset.ONLINE_MODE, String(mode === 'official'));
  }
});

test('custom authentication rejects unsafe arguments and conflicting manual agents', () => {
  const env = { MSM_AUTH_MODE: 'custom', MSM_YGGDRASIL_URL: 'https://auth.example/api/' };
  assert.equal(auth.endpoint(env), 'https://auth.example/api');
  for (const value of [
    'http://example.org',
    'https://localhost',
    'https://127.0.0.1',
    'https://auth.example/ -Dfoo=1',
    'https://a:b@host',
  ]) {
    assert.throws(() => auth.endpoint({ ...env, MSM_YGGDRASIL_URL: value }));
  }
  assert.throws(() => auth.endpoint({ ...env, JAVA_AGENTS: 'authlib-injector.jar' }));
  assert.throws(() => auth.validateEnv({ 'A=B': 'oops' }));
  assert.deepEqual(auth.apply({ JVM_OPTS: 'manual' }), { JVM_OPTS: 'manual' });
});

test('verified disk cache coalesces writes, rejects damaged bytes and repairs a bad hit', async (t) => {
  const digest = crypto.createHash('sha256').update('real').digest('hex');
  const spec = {
    digest,
    url: 'https://example.net/test.jar',
    mirrorPath: '/test.jar',
    limit: 8,
    source: { mirror: 'https://example.org' },
  };
  const stub = t.mock.method(guard, 'safeFetch', async (url) => new Response(url === spec.url ? 'real' : 'bad'));
  const [a, b] = await Promise.all([cache.artifact(spec), cache.artifact(spec)]);
  assert.equal(a, b);
  assert.equal(fs.readFileSync(a, 'utf8'), 'real');
  assert.equal(require('../src/services/downloads/sources').diagnostics().lastFallback.reason, 'CHECKSUM_MISMATCH');
  await cache.artifact(spec);
  assert.equal(stub.mock.callCount(), 2);
  fs.writeFileSync(a, 'corrupt');
  await cache.artifact(spec);
  assert.equal(stub.mock.callCount(), 4);
  await assert.rejects(cache.artifact({ ...spec, digest: 'f'.repeat(64) }), /checksum/);
  assert.deepEqual(await cache.summary(), { files: 1, bytes: 4 });
  assert.deepEqual(fs.readdirSync(cache.cacheDir()), [digest + '.jar']);
});

test('extra env preserves empty strings, equals signs and unedited multiline settings', async () => {
  const src = fs.readFileSync('public/js/lib/extraEnv.js', 'utf8');
  const { parseExtra, initExtraEnv } = await import('data:text/javascript,' + encodeURIComponent(src));
  assert.deepEqual(parseExtra('A=\nB=one=two'), { A: '', B: 'one=two' });
  assert.throws(() => parseExtra('A=one\nA=two'));
  assert.throws(() => parseExtra('EULA=false'));
  const env = { USER_VAR: 'abc', JVM_OPTS: '-Da=b', MULTI: '1\n2' };
  const el = { value: '' };
  const save = initExtraEnv(el, env, ['JVM_OPTS']);
  assert.equal(el.value, 'USER_VAR=abc');
  el.value = 'NEW=42';
  save(env);
  assert.deepEqual(env, { NEW: '42', JVM_OPTS: '-Da=b', MULTI: '1\n2' });
});

test('only admins set non-secret defaults, explicit instance settings override them', async () => {
  const cookie = await app.adminCookie();
  const post = (env) => app.req('POST', '/api/settings/instance-env', { cookie, body: { env } });
  assert.equal((await post({ CF_API_KEY: 'never-store' })).status, 400);
  assert.equal((await post({ SOME_SETTING: 'abc', TZ: 'UTC' })).status, 200);
  const spec = servers.previewCreateSpec({ env: { TZ: 'Asia/Shanghai' } });
  assert.equal(spec.env.TZ, 'Asia/Shanghai');
  assert.equal(spec.env.SOME_SETTING, 'abc');
  await post({});
});
