'use strict';

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const { pipeline } = require('node:stream/promises');
const { Readable, Transform } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { dataPath, safeJoin } = require('../../storage/pathGuard');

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
async function artifact({ url, mirrorPath, digest, limit, source = sources.policy(), onProgress = (_bytes) => {} }) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(digest)) throw httpError(502, 'Missing or invalid file digest');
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
    for (let attempt = 0; ; attempt++) {
      try {
        return await sources.request(
          url,
          { source, mirrorPath, guarded: true, timeout: limit > 32000000 ? 120000 : 25000 },
          async (res, mirror) => {
            const total = Number(res.headers.get('content-length'));
            const origin = new URL(mirror ? source.mirror : url).host;
            log?.('Downloading ' + name + ' (' + origin + ')');
            let last = Date.now();
            const tmp = safeJoin(dir, randomUUID() + '.part');
            let received = 0;
            const hash = createHash(digest.length === 40 ? 'sha1' : 'sha256');
            const meter = new Transform({
              transform(chunk, encoding, done) {
                received += chunk.length;
                if (received > limit) return done(httpError(413, 'Download exceeds size limit'));
                hash.update(chunk);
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
            try {
              await pipeline(
                Readable.fromWeb(res.body),
                meter,
                fs.createWriteStream(tmp, { flags: 'wx', mode: 0o644 })
              );
              if (hash.digest('hex') !== digest)
                throw Object.assign(httpError(502, 'Download checksum mismatch'), { code: 'CHECKSUM_MISMATCH' });
              await fsp.rename(tmp, file);
              log?.('Verified ' + name);
              return file;
            } finally {
              await fsp.rm(tmp, { force: true });
            }
          }
        );
      } catch (err) {
        if (attempt || !['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ERR_STREAM_PREMATURE_CLOSE'].includes(err.code))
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
    if (!entry.isFile() || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\.jar$/.test(entry.name)) continue;
    const stat = await fsp.stat(safeJoin(dir, entry.name)).catch(() => null);
    if (stat) {
      stats.files++;
      stats.bytes += stat.size;
    }
  }
  return stats;
}

module.exports = { artifact, bind, valid, cacheDir, summary };
