'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const app = require('./helpers/app');
const auth = require('../src/services/auth');
const db = require('../src/db');
const usage = require('../src/services/hostUsage');

test('host CPU uses deltas and handles an empty interval or CPU hotplug', () => {
  const prev = { cores: 4, total: 100, idle: 30 };
  assert.equal(usage.utilization(prev, { cores: 4, total: 200, idle: 50 }), 80);
  assert.equal(usage.utilization(prev, prev), null);
  assert.equal(usage.utilization(prev, { cores: 8, total: 200, idle: 50 }), null);
});

test('resource view respects visibility and edits limits without restarting servers', async (t) => {
  await app.start();
  t.after(() => app.stop());
  const admin = await app.adminCookie();
  const a = app.seedServer();
  db.run('UPDATE servers SET port_game=25565,port_rcon=26565 WHERE id=?', a);
  const b = app.seedServer('srv_two');
  const cn = { cookie: admin + '; msm-language=zh-CN' };
  const page = await app.req('GET', '/resources', cn);
  assert.equal(page.status, 200);
  assert.match(page.text, /宿主机内存/);
  assert.match(page.text, /data-resource="srv_two"/);
  assert.match(page.text, /data-save-all/);
  const settings = await app.req('GET', '/settings', cn);
  assert.equal(settings.text.match(/data-language/g).length, 2);
  assert.match(page.text, /面板下载速度/);
  assert.match(page.text, /游戏服带宽/);
  const traffic = require('../src/services/traffic');
  traffic.record(b, 10000, 'mirror.example');
  const live = await app.req('GET', '/api/servers/live?host=1', cn);
  assert.equal(live.json.servers[b].traffic.download, 2000);
  assert.equal(live.json.servers[a].traffic.download, 0);
  assert.ok(live.json.host.memTotalMb > 0 && live.json.host.cores > 0);
  assert.equal((await app.req('GET', '/api/servers/live', cn)).json.host, undefined);
  const user = await auth.createUser({ username: 'reader', password: 'viewer-password', role: 'viewer' });
  const login = await app.req('POST', '/login', { body: { username: user.username, password: 'viewer-password' } });
  const cookie = login.setCookie.map((c) => c.split(';')[0]).join('; ');
  require('../src/services/permissions').setGrant(user.id, b, []);
  const viewer = await app.req('GET', '/resources', { cookie });
  assert.equal(viewer.status, 200);
  assert.doesNotMatch(viewer.text, /data-resource="srv_two"|data-summary="hostCpu"|data-rebuild/);
  assert.match(viewer.text, /fieldset[^>]+disabled/);
  const filtered = await app.req('GET', '/api/servers/live?host=1', { cookie });
  assert.doesNotMatch(JSON.stringify(filtered.json), /mirror\.example/);
  assert.equal(filtered.json.host, undefined);
  assert.equal(filtered.json.servers[b], undefined);
  const path = '/api/servers/' + a;
  const body = {
    cpus: 1.5,
    heapMb: 1536,
    containerMemoryMb: 3072,
    previousResources: { heapMb: 1024, containerMemoryMb: 1536, cpus: 0 },
  };
  assert.equal((await app.req('PATCH', path, { cookie, body })).status, 403);
  assert.equal((await app.req('PATCH', path, { ...cn, body: { heapMb: 1536 } })).status, 400);
  const saved = await app.req('PATCH', path, { ...cn, body });
  assert.equal(saved.status, 200);
  assert.equal(saved.json.needsRecreate, true);
  assert.equal((await app.req('PATCH', path, { ...cn, body })).status, 409);
  const result = db.get('SELECT * FROM servers WHERE id=?', a);
  assert.equal(result.cpus, 1.5);
  assert.equal(result.status, 'stopped');
  assert.equal(result.pending_recreate, 1);
  assert.equal(db.get('SELECT cpus FROM servers WHERE id=?', b).cpus, 0);
});

test('per-instance throughput respects sample time, restarts and stale counters', () => {
  const traffic = require('../src/services/traffic');
  const previous = { at: 1000, netRx: 1000, netTx: 200 };
  const next = { netRx: 9200, netTx: 600 };
  const network = traffic.network(previous, next, 3000);
  assert.deepEqual(network, { rx: 4100, tx: 200 });
  assert.equal(traffic.network(null, next, 3000), null);
  assert.equal(traffic.network(previous, { netRx: 0, netTx: 0 }, 3000), null);
  assert.equal(traffic.network(previous, next, 1000), null);
  const stats = { at: 3000, network };
  traffic.record('srv_rate', 6000, 'mirror.example', 1500);
  traffic.record('srv_rate', 4000, 'mirror.example', 3000);
  assert.deepEqual(traffic.snapshot('srv_rate', stats, 5000), { download: 2000, sources: ['mirror.example'], network });
  assert.equal(traffic.snapshot('srv_other', stats, 5000).download, 0);
  assert.deepEqual(traffic.snapshot('srv_rate', stats, 16000), { download: 0, sources: [], network: null });
});
