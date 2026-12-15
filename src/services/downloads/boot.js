'use strict';

// No panel HTTP endpoint or Docker socket in the game. Each managed container
// sees only its own read-only staging directory and the standard /data mount.
const fs = require('node:fs');
const path = require('node:path');
const { dataPath, safeJoin } = require('../../storage/pathGuard');
const { toHostPath } = require('../../docker/hostPath');
const sources = require('./sources');
const install = require('./install');
const modrinth = require('./modrinth');
const packs = require('./packs');
const zipImport = require('./zipImport');
const auth = require('../gameAuth');
const logger = require('../../logger')('download-boot');
const LABEL = 'msm.downloads';
const jobs = new Map();

function plan(server, env) {
  const agent = Boolean(auth.endpoint(server.env));
  const policy = sources.policy();
  const regional = Boolean(policy.mirror);
  if (regional) {
    env.FETCH_RESPONSE_TIMEOUT ??= 'PT120S';
    env.FETCH_TLS_HANDSHAKE_TIMEOUT ??= 'PT45S';
  }
  if (
    !agent &&
    !zipImport.read(server.id)?.pending &&
    !modrinth.pinnedPack(env) &&
    !(
      regional &&
      (packs.pinnedCurseforge(env) ||
        ['VANILLA', 'FABRIC', 'MODRINTH'].includes(env.TYPE) ||
        install.installerSpec(env) ||
        (policy.domestic && install.automaticNeoForge(env)))
    )
  )
    return null;
  const dir = stage(server.id);
  fs.mkdirSync(dir, { recursive: true });
  reset(server.id);
  return { bind: toHostPath(dir) + ':/msm:ro', label: agent ? 'agent' : 'game' };
}

function stage(id) {
  return dataPath('cache', '_boot', id);
}
function cancel(id) {
  jobs.delete(id);
}
function clean(id) {
  cancel(id);
  fs.rmSync(stage(id), { force: true, recursive: true });
}

function reset(id) {
  cancel(id);
  const dir = stage(id);
  // Existing managed containers keep their bind across panel upgrades.
  // Refresh the launcher only while stopped so their next boot uses new rules.
  fs.rmSync(safeJoin(dir, 'pack'), { recursive: true, force: true });
  fs.copyFileSync(path.join(__dirname, 'start.sh'), safeJoin(dir, 'start.sh'));
  for (const name of [
    'ready',
    'failed',
    'manifest.zip',
    'client-files',
    'installer.jar',
    'server.jar',
    'authlib-injector.jar',
  ])
    fs.rmSync(safeJoin(dir, name), { force: true });
  fs.writeFileSync(safeJoin(dir, 'progress'), '');
  fs.writeFileSync(safeJoin(dir, 'downloads.jsonl'), '');
}

// Start only AFTER Docker reports the container started. The launcher is PID 1
// until it execs the original image entrypoint. Restarting the panel can resume
// an interrupted wait without touching an already launched JVM.
async function run(id, config) {
  const label = config?.Labels?.[LABEL];
  if (!label || jobs.has(id)) return;
  const dir = stage(id);
  if (fs.existsSync(safeJoin(dir, 'ready')) || fs.existsSync(safeJoin(dir, 'failed'))) return;
  const job = Symbol();
  jobs.set(id, job);
  const current = () => jobs.get(id) === job;
  const log = (msg) => {
    if (current())
      fs.appendFileSync(
        safeJoin(dir, 'progress'),
        String(msg)
          .replace(/[\r\n\x1b]/g, ' ')
          .slice(0, 300) + '\n'
      );
  };
  try {
    const env = Object.fromEntries(
      config.Env.map((pair) => {
        const i = pair.indexOf('=');
        return [pair.slice(0, i), pair.slice(i + 1)];
      })
    );
    const record = (row) => {
      if (current())
        fs.appendFileSync(
          safeJoin(dir, 'downloads.jsonl'),
          JSON.stringify({ at: new Date().toISOString(), ...row }) + '\n'
        );
    };
    await sources.tracking.run({ log, current, serverId: id, record }, async () => {
      const files = label === 'agent' ? [await auth.agentFile()] : [];
      if (!current()) return;
      await zipImport.run(id, log, current);
      if (!current()) return;
      if (sources.policy().domestic && packs.pinnedCurseforge(env)) {
        fs.rmSync(safeJoin(dir, 'pack'), { recursive: true, force: true });
        try {
          files.push(...(await packs.prepareNativeCurseforge(id, env, dir, log)));
        } catch (err) {
          log('Using original CurseForge installer (' + (err.code || err.name) + ')');
        }
      }
      if (modrinth.pinnedPack(env)) {
        log('Checking Modrinth server compatibility');
        // Regional installs already have a verified index. Only probe the
        // original CDN for installs without one.
        let clientFiles;
        const exclusions = (index = null) =>
          (clientFiles ??= modrinth.clientFiles(env, index).catch(() => {
            log('Modrinth metadata unavailable. Using pack rules.');
            return [];
          }));
        if (sources.policy().domestic) {
          fs.rmSync(safeJoin(dir, 'pack'), { recursive: true, force: true });
          fs.mkdirSync(safeJoin(dir, 'bin'), { recursive: true });
          const wrapper = safeJoin(dir, 'bin', 'mc-image-helper');
          fs.copyFileSync(path.join(__dirname, 'helper.sh'), wrapper);
          fs.chmodSync(wrapper, 0o755);
          fs.copyFileSync(path.join(__dirname, 'pack.py'), safeJoin(dir, 'pack.py'));
          try {
            files.push(...(await packs.prepare(id, env, dir, exclusions, log)));
          } catch (err) {
            log('Using original pack installer (' + (err.code || err.name) + ')');
          }
        }
        if (!current()) return;
        const excluded = await exclusions();
        if (!current()) return;
        const dest = safeJoin(dir, 'client-files');
        fs.rmSync(dest, { force: true });
        if (excluded.length) {
          fs.writeFileSync(dest, excluded.join(','));
          log('Client-only files identified: ' + excluded.length + '. Force-includes take precedence.');
        }
      }
      files.push(...(await install.prepare({ id }, env, log)));
      if (!current()) return;
      for (const { file, containerPath } of files) {
        const dest = safeJoin(dir, path.basename(containerPath));
        fs.rmSync(dest, { force: true });
        fs.linkSync(file, dest);
      }
      fs.writeFileSync(safeJoin(dir, 'ready'), '');
    });
  } catch (err) {
    if (current()) {
      logger.warn('Download preparation failed.', { serverId: id, reason: err.code || err.name });
      log('ERROR: ' + (err.code || 'Failed to prepare verified files'));
      fs.writeFileSync(safeJoin(dir, 'failed'), '');
    }
  } finally {
    if (current()) cancel(id);
  }
}

function launch(id, config) {
  run(id, config).catch((err) =>
    logger.warn('Could not deliver boot files.', { serverId: id, reason: err.code || err.name })
  );
}

module.exports = { waiting: (id) => jobs.has(id), plan, stage, clean, reset, launch, run, cancel, LABEL };
