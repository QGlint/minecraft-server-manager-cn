'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { dataPath, safeJoin } = require('../../storage/pathGuard');

const traffic = require('../traffic');
const sources = require('./sources');
const httpError = require('../../utils/httpError');

function cacheDir() {
  const name = process.env.MSM_CACHE_DIR || 'downloads';
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw httpError(400, 'Choose a cache directory name under DATA_DIR.');
  return dataPath('cache', name);
}

async function valid(file, digest) {
  const algorithm = { 40: 'sha1', 64: 'sha256', 128: 'sha512' }[digest.length];
  if (!algorithm) return false;
  try {
    const hash = createHash(algorithm);
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    return hash.digest('hex') === digest;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

// Callers supply the published digest. Only a complete, verified file becomes visible.
async function artifact({
  url,
  mirrorPath,
  digest,
  limit,
  partial = null,
  serverId = sources.tracking.getStore()?.serverId,
  source = sources.policy(),
  onProgress = (_bytes) => {},
}) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})$/.test(digest))
    throw httpError(502, 'Missing or invalid file digest');
  const dir = cacheDir();
  await fsp.mkdir(dir, { recursive: true });
  const file = safeJoin(dir, digest + '.jar');
  const log = sources.tracking.getStore()?.log;
  const name = new URL(url).pathname.split('/').pop();
  log?.('Checking ' + name);
  return sources.singleFlight(file, async () => {
    if (await valid(file, digest)) {
      log?.('Cache verified: ' + name);
      return file;
    }
    const tmp = safeJoin(dir, digest + '.part');
    const rangeStart = () => (fs.existsSync(tmp) ? fs.statSync(tmp).size : 0);
    // Import an interrupted helper transfer only as an untrusted prefix.
    // Publication still requires verification of the entire result.
    if (partial && !rangeStart()) {
      const stat = await fsp.lstat(partial).catch(() => null);
      if (stat?.isFile() && stat.size > 0 && stat.size < limit)
        await fsp.copyFile(partial, tmp, fs.constants.COPYFILE_EXCL);
    }
    if (rangeStart() >= limit) await fsp.rm(tmp, { force: true });
    for (let attempt = 0; ; attempt++) {
      try {
        return await sources.request(
          url,
          {
            source,
            mirrorPath,
            guarded: true,
            rangeStart,
            timeout: Math.max(120000, Math.min(1800000, Math.ceil(limit / 8192) * 1000)),
          },
          async (res, mirror) => {
            let received = 0;
            let total = Number(res.headers.get('content-length')) || 0;
            if (res.status === 206) {
              const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') || '');
              if (!match || Number(match[1]) !== rangeStart() || Number(match[2]) + 1 !== Number(match[3])) {
                await res.body.cancel();
                await fsp.rm(tmp, { force: true });
                throw Object.assign(new Error('Invalid byte range'), { code: 'INVALID_RANGE' });
              }
              received = Number(match[1]);
              total = Number(match[3]);
            }
            if (total > limit) {
              await res.body.cancel();
              throw httpError(413, 'Download exceeds size limit');
            }
            const entry = new URL(mirror ? source.mirror : url).hostname;
            const host = res.hostname || entry;
            const origin = entry === host ? host : entry + ' → ' + host;
            log?.(
              'Downloading ' + name + ' (' + origin + ')' + (received ? ' resuming at ' + received + ' bytes' : '')
            );
            let last = Date.now();
            const meter = new Transform({
              transform(chunk, encoding, done) {
                received += chunk.length;
                if (received > limit) return done(httpError(413, 'Download exceeds size limit'));
                traffic.record(serverId, chunk.length, origin);
                onProgress(received);
                if (log && Date.now() - last > 5000) {
                  last = Date.now();
                  log(
                    name +
                      ' ' +
                      (received / 1048576).toFixed(1) +
                      ' MiB' +
                      (total ? ' / ' + (total / 1048576).toFixed(1) + ' MiB' : '')
                  );
                }
                done(null, chunk);
              },
            });
            await pipeline(res.body, meter, fs.createWriteStream(tmp, { flags: received ? 'a' : 'w', mode: 0o644 }));
            if (total && received !== total)
              throw Object.assign(new Error('Incomplete download'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
            if (!(await valid(tmp, digest))) {
              await fsp.rm(tmp, { force: true });
              throw Object.assign(new Error('Download checksum mismatch'), { code: 'CHECKSUM_MISMATCH' });
            }
            await fsp.rename(tmp, file);
            log?.('Verified ' + name);
            return file;
          }
        );
      } catch (err) {
        if (err.code === 'HTTP 416') await fsp.rm(tmp, { force: true });
        if (
          attempt ||
          ![
            'HTTP 416',
            'INVALID_RANGE',
            'CHECKSUM_MISMATCH',
            'ECONNRESET',
            'ETIMEDOUT',
            'EAI_AGAIN',
            'ERR_STREAM_PREMATURE_CLOSE',
          ].includes(err.code)
        )
          throw err;
        await delay(1000 + Math.random() * 1000);
      }
    }
  });
}

function bind(file, containerPath) {
  return { file, containerPath };
}

async function summary() {
  const dir = cacheDir();
  const stats = { files: 0, bytes: 0 };
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return stats;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isFile() || !/^(?:[a-f0-9]{40}|[a-f0-9]{64}|[a-f0-9]{128})\.jar$/.test(entry.name)) continue;
    const stat = await fsp.stat(safeJoin(dir, entry.name)).catch(() => null);
    if (stat) {
      stats.files++;
      stats.bytes += stat.size;
    }
  }
  return stats;
}

module.exports = { artifact, bind, valid, cacheDir, summary };
