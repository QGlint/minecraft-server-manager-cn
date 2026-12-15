'use strict';

const { createHash } = require('node:crypto');
const settings = require('../settings');
const guard = require('../../utils/urlGuard');
const httpError = require('../../utils/httpError');
const logger = require('../../logger')('downloads');

const tracking = new (require('node:async_hooks').AsyncLocalStorage)();
const BMCL = 'https://bmclapi2.bangbang93.com';
const pending = new Map();
const cooldown = new Map();
const missing = new Map();
let lastFallback = null;

function diagnostics() {
  const throttled = [];
  for (const [host, until] of cooldown) {
    if (until <= Date.now()) cooldown.delete(host);
    else throttled.push({ host, until });
  }
  return { lastFallback, throttled };
}

function validateSource(mode, base = '') {
  if (!['auto', 'official', 'bmclapi', 'custom'].includes(mode)) throw httpError(400, 'Unknown download source');
  if (mode !== 'custom') return { mode, base: '' };
  const url = URL.parse(base);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw httpError(400, 'Enter an HTTPS mirror URL without credentials, query or fragment.');
  return { mode, base: url.href.replace(/\/+$/, '') };
}

function policy() {
  const saved = settings.get('downloadSource');
  const { mode, base } = saved || validateSource(process.env.MSM_DOWNLOAD_SOURCE || 'auto', process.env.MSM_MIRROR_URL);
  const domestic = mode === 'bmclapi' || (mode === 'auto' && settings.getCountry() === 'CN');
  const mirror = domestic ? BMCL : mode === 'custom' ? base : '';
  const suffix = mirror ? ':' + createHash('sha256').update(mirror).digest('hex').slice(0, 16) : '';
  return { mode, base, mirror, suffix, domestic, modMirror: saved?.modMirror || '' };
}

function singleFlight(key, fn) {
  if (!pending.has(key))
    pending.set(
      key,
      Promise.resolve()
        .then(fn)
        .finally(() => pending.delete(key))
    );
  return pending.get(key);
}

function retryDelay(value) {
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(1000, delay) : 60000;
}

// Only mapped public resources can reach a mirror. Never forward platform credentials.
async function request(
  url,
  {
    mirrorPath = '',
    fileMirror = '',
    backupUrl = '',
    source = policy(),
    headers = {},
    timeout = 10000,
    guarded = false,
    preferV6 = false,
    rangeFor = () => null,
    rangeStart = () => Number(0),
  } = {},
  consume
) {
  const candidates = [
    ...new Set(
      [fileMirror, mirrorPath && source.mirror ? source.mirror + mirrorPath : '', backupUrl, url].filter(Boolean)
    ),
  ];
  let failure;
  for (const [i, target] of candidates.entries()) {
    if (target !== url && missing.get(target) > Date.now()) continue;
    const mirror = target !== url;
    const host = new URL(target).host;
    if (cooldown.get(host) > Date.now()) {
      failure = httpError(503, 'Download source is cooling down: ' + host);
      continue;
    }
    const offset = rangeStart();
    const opts = {
      headers: {
        'User-Agent': 'MinecraftServerManager/0.15 (self-hosted)',
        ...(mirror ? {} : headers),
        ...(offset ? { Range: 'bytes=' + offset + '-' } : {}),
      },
      signal: AbortSignal.timeout(timeout),
    };
    const beforeHop = (next) => {
      if (cooldown.get(next) > Date.now()) throw httpError(503, 'Download source is cooling down: ' + next);
    };
    try {
      const res =
        mirror || guarded
          ? await guard.safeFetch(target, {
              ...opts,
              httpsOnly: true,
              idleTimeout: 15000,
              preferV6,
              rangeFor: rangeFor(),
              beforeHop,
            })
          : await fetch(target, opts);
      if (!res.ok) {
        const retry = res.headers.get('retry-after');
        if (res.status === 429 || (res.status === 503 && retry)) {
          const until = Date.now() + retryDelay(retry);
          cooldown.set(host, until);
          if (res.hostname) cooldown.set(res.hostname, until);
        }
        await res.body?.cancel();
        throw Object.assign(httpError(502, 'HTTP ' + res.status + ' from ' + host), { code: 'HTTP ' + res.status });
      }
      if (mirror) res.entryUrl = target;
      return await consume(res, mirror);
    } catch (err) {
      failure = opts.signal.aborted ? Object.assign(httpError(504, 'Download timed out'), { code: 'ETIMEDOUT' }) : err;
      if (failure.code === 'CANCELLED') throw failure;
      if (mirror) {
        if (failure.code === 'HTTP 404') {
          if (missing.size >= 2048) missing.delete(missing.keys().next().value);
          missing.set(target, Date.now() + 10 * 60 * 1000);
        }
        const reason = failure.code || (failure instanceof SyntaxError ? 'INVALID_METADATA' : failure.name);
        lastFallback = { host, reason, at: Date.now() };
        tracking
          .getStore()
          ?.log('Mirror ' + host + ' failed (' + reason + '), retrying ' + new URL(candidates[i + 1]).host);
        logger.warn('Mirror request failed, trying upstream.', {
          host,
          reason,
          status: failure.status,
        });
      }
    }
  }
  throw failure;
}

async function readText(res, limit = 4 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) throw httpError(502, 'Metadata exceeds size limit');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

module.exports = { tracking, diagnostics, policy, validateSource, singleFlight, request, readText, retryDelay };
