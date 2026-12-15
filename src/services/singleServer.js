'use strict';

// The per-instance port reservations and memory settings always describe multi-server
// mode. Override only the Docker launch spec, so switching back is lossless.
const os = require('node:os');
const db = require('../db');
const settings = require('./settings');
const containers = require('../docker/containers');
const httpError = require('../utils/httpError');
const { recordEvent } = require('../events');
const { parseMemMb } = require('./jvm');
const PORT = 25565;
let operations = 0;
let changing = false;

function enabled() {
  return settings.get('singleServerMode') === true;
}

function limits(total = Math.floor(os.totalmem() / 1048576)) {
  const memoryMb = total - Math.max(1024, Math.ceil(total / 8));
  const heapMb = Math.floor(memoryMb * 0.8);
  return { memoryMb, heapMb };
}

function gamePort(port) {
  return enabled() ? PORT : port;
}

function runtime(server) {
  if (!enabled()) return server;
  const { memoryMb, heapMb } = limits();
  if (heapMb < 512) throw httpError(409, 'Insufficient host memory for single-server mode.');
  const env = { ...server.env };
  const initial = Math.min(parseMemMb(env.INIT_MEMORY) || 1024, heapMb);
  env.INIT_MEMORY = initial + 'M';
  env.MAX_MEMORY = heapMb + 'M';
  return { ...server, port_game: PORT, heap_mb: heapMb, container_memory_mb: memoryMb, env };
}

function busy() {
  return Object.assign(httpError(409, 'Another server operation is in progress. Please try again shortly.'), {
    code: 'BUSY',
  });
}

// Per-server locks cannot prevent concurrent starts on two different servers.
// Reject overlaps instead of queuing a delayed switch that disconnects players.
function protect(fn) {
  return async (...args) => {
    if (changing || (operations && enabled())) throw busy();
    operations++;
    try {
      return await fn(...args);
    } finally {
      operations--;
    }
  };
}

async function active(exceptId = '') {
  const running = [];
  for (const row of db.all(
    'SELECT id,display_name FROM servers WHERE deleted_at IS NULL AND id != ? ORDER BY id',
    exceptId
  )) {
    const info = await containers.inspectStatus(row.id);
    if (info.exists && ['starting', 'running', 'unhealthy'].includes(info.status))
      running.push({ id: row.id, name: row.display_name, status: info.status });
  }
  return running;
}

async function takePort(id, actor, allowSwitch, confirmed = null) {
  const stale = () => httpError(409, 'The running server list changed. Review it and try again.');
  if (!enabled()) {
    if (confirmed) throw stale();
    return;
  }
  const others = await active(id);
  // A rebuild can outlive the initial prompt. Never stop a newly started third server.
  if (confirmed && JSON.stringify(others.map((s) => s.id)) !== JSON.stringify(confirmed)) throw stale();
  if (others.length && !allowSwitch)
    throw httpError(409, 'Single-server mode is active. Stop the running server first.');
  for (const other of others)
    await require('./servers').stopServer(other.id, { actor, flush: other.status === 'running' });
}

async function change(value, confirmed, keep, actor, step = (_label) => {}) {
  if (changing || operations) throw busy();
  changing = true;
  try {
    if (enabled() === value) return;
    if (value && limits().heapMb < 512) throw httpError(409, 'Insufficient host memory for single-server mode.');
    const running = await active();
    if (JSON.stringify(running.map((s) => s.id)) !== JSON.stringify(confirmed))
      throw httpError(409, 'The running server list changed. Review it and try again.');
    if (running.length === 1) keep = running[0].id;
    if (running.length && !running.some((s) => s.id === keep)) throw httpError(400, 'Choose a server to keep running.');
    const servers = require('./servers');
    step('Saving worlds and stopping servers…');
    for (const row of running.sort((a, b) => Number(a.id === keep) - Number(b.id === keep))) {
      await servers.stopServer(row.id, { actor, flush: row.status === 'running' });
    }
    db.transaction(() => {
      settings.set('singleServerMode', value);
      db.run('UPDATE servers SET pending_recreate=1 WHERE deleted_at IS NULL');
    });
    recordEvent({
      actor,
      type: 'server-mode-changed',
      summary: value ? 'Single-server mode enabled.' : 'Multi-server mode enabled.',
    });
  } finally {
    changing = false;
  }
  if (confirmed.length && keep) {
    step('Starting the selected server…');
    await require('./servers').startServer(keep, { actor });
  }
}

module.exports = { enabled, limits, runtime, gamePort, protect, active, takePort, change };
