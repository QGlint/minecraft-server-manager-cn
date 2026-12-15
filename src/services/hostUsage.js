'use strict';

const os = require('node:os');
const fs = require('node:fs');

// Docker's normal Linux /proc view covers the host. MemAvailable includes
// reclaimable cache, which would otherwise look like a large RAM allocation.
function sample() {
  const cpus = os.cpus();
  let idle = 0,
    total = 0;
  for (const { times } of cpus) {
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.irq + times.idle;
  }
  return { cores: cpus.length, idle, total };
}

function utilization(before, after) {
  const total = after.total - before.total;
  const idle = after.idle - before.idle;
  if (before.cores !== after.cores || total <= 0 || idle < 0 || idle > total) return null;
  return Math.round((1 - idle / total) * 1000) / 10;
}

let previous = sample();
let last = Date.now();
let cpuPct = null;

function snapshot() {
  const now = Date.now();
  // All browsers share one sample window, including on the first page load.
  if (now - last >= 1000) {
    const next = sample();
    cpuPct = now - last > 30000 ? null : utilization(previous, next);
    previous = next;
    last = now;
  }
  const total = os.totalmem();
  let available = os.freemem();
  if (process.platform === 'linux') {
    try {
      const match = /^MemAvailable:\s+(\d+) kB/m.exec(fs.readFileSync('/proc/meminfo', 'utf8'));
      if (match) available = Number(match[1]) * 1024;
    } catch {
      /* Restricted procfs: keep the portable free-memory estimate. */
    }
  }
  return {
    cores: previous.cores,
    cpuPct,
    memTotalMb: Math.round(total / 1048576),
    memUsedMb: Math.round(Math.max(0, total - available) / 1048576),
  };
}

module.exports = { snapshot, utilization };
