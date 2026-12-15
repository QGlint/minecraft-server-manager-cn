'use strict';

// Docker counts bytes since the container started. Never carry a rate over a
// counter reset, stalled stream or container replacement.
function network(previous, sample, now) {
  const ms = now - previous?.at;
  if (!(ms > 0 && ms <= 10000) || sample.netRx < previous.netRx || sample.netTx < previous.netTx) return null;
  return {
    rx: Math.round(((sample.netRx - previous.netRx) * 1000) / ms),
    tx: Math.round(((sample.netTx - previous.netTx) * 1000) / ms),
  };
}

// Panel downloads run outside the game's network namespace. Keep only five
// one-second buckets per instance, counting stream bytes, never cached copies
// or an existing prefix on resume. No per-chunk events or background sampler.
const windows = new Map();
function record(id, bytes, source = '', now = Date.now()) {
  if (!id || !bytes) return;
  const second = Math.floor(now / 1000);
  let buckets = windows.get(id);
  if (!buckets) {
    // Drop inactive instances even if nobody opened the resource page.
    for (const [key, old] of windows) {
      if (![...old.keys()].some((s) => s > second - 5)) windows.delete(key);
    }
    buckets = new Map();
    windows.set(id, buckets);
  }
  for (const key of buckets.keys()) if (key <= second - 5) buckets.delete(key);
  if (!buckets.has(second)) buckets.set(second, { bytes: 0, sources: new Set() });
  const bucket = buckets.get(second);
  bucket.bytes += bytes;
  if (source && bucket.sources.size < 4) bucket.sources.add(source);
}
function snapshot(id, stats, now = Date.now()) {
  let bytes = 0;
  const sources = new Set();
  const buckets = windows.get(id);
  if (buckets) {
    for (const [stamp, bucket] of buckets) {
      if (stamp <= Math.floor(now / 1000) - 5) buckets.delete(stamp);
      else {
        bytes += bucket.bytes;
        for (const host of bucket.sources) if (sources.size < 4) sources.add(host);
      }
    }
    if (!buckets.size) windows.delete(id);
  }
  return {
    download: Math.round(bytes / 5),
    sources: [...sources],
    network: stats && now - stats.at <= 10000 ? stats.network || null : null,
  };
}
module.exports = { network, record, snapshot };
