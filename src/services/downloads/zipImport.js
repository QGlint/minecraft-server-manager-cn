'use strict';

// Keep queued uploads outside the writable server and /msm mounts. Recreating
// the container clears its boot files, but must not discard an unfinished pack.
const fs = require('node:fs');
const { dataPath } = require('../../storage/pathGuard');

function save(id, state) {
  const file = dataPath('imports', id, 'state.json');
  fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
}

function read(id) {
  try {
    return JSON.parse(fs.readFileSync(dataPath('imports', id, 'state.json'), 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

function stage(id, { zipPath, selections, applyOverrides, actor }) {
  fs.mkdirSync(dataPath('imports', id), { recursive: true, mode: 0o700 });
  fs.renameSync(zipPath, dataPath('imports', id, 'archive.zip'));
  save(id, { pending: true, selections, applyOverrides, actor });
}

function clean(id) {
  fs.rmSync(dataPath('imports', id), { force: true, recursive: true });
}

async function run(id, log, current) {
  const state = read(id);
  if (!state?.pending) return;
  const zip = dataPath('imports', id, 'archive.zip');
  log('Preparing uploaded pack…');
  const report = await require('../contentZip').importForServer(id, zip, {
    selections: state.selections,
    applyOverrides: state.applyOverrides,
    actor: state.actor,
    onStep: log,
    firstBoot: true,
    current,
  });
  if (!current()) return;
  log(
    `Pack import: ${report.installed.length} installed, ${report.skipped.length} skipped, ${report.failed.length} failed, ${report.blocked.length} manual.`
  );
  if (report.failed.length) {
    save(id, { ...state, report });
    for (const entry of report.failed.slice(0, 10)) log('Failed to install ' + entry.name);
    log('See the import report under Mods. Start again to retry.');
    throw Object.assign(new Error('Pack import incomplete'), { code: 'PACK_IMPORT_FAILED' });
  }
  if (report.blocked.length) log('See Mods → Import report for files requiring manual download.');
  // Commit completion before cleanup so a restart cannot reapply overrides.
  save(id, { pending: false, report });
  fs.rmSync(zip, { force: true });
}

module.exports = { stage, read, run, clean };
