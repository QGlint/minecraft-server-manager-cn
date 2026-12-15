'use strict';

const os = require('node:os');
const sources = require('./sources');

// Only the exact public Modrinth CDN URL can receive parallel ranges. The
// mirror, signed URLs and server-provided redirect targets remain single-stream.
const CHUNK = 2 * 1024 * 1024;
const WIDTH = 3;
const MIN = 3 * CHUNK;

function canUseV6() {
  return Object.values(os.networkInterfaces()).some((nics) =>
    nics?.some((nic) => !nic.internal && nic.family === 'IPv6' && !/^fe[89ab]/i.test(nic.address))
  );
}

function checkRange(res, start, end, size) {
  return res.status === 206 && res.headers.get('content-range') === 'bytes ' + start + '-' + end + '/' + size;
}

async function block(res, start, end, size, count) {
  if (!checkRange(res, start, end, size)) {
    await res.body?.cancel();
    throw Object.assign(new Error('Unexpected range response'), { code: 'INVALID_RANGE' });
  }
  let bytes = 0;
  const chunks = [];
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > end - start + 1) throw Object.assign(new Error('Oversized range'), { code: 'INVALID_RANGE' });
    count(chunk.length, res);
    chunks.push(chunk);
  }
  if (bytes !== end - start + 1)
    throw Object.assign(new Error('Incomplete range'), { code: 'ERR_STREAM_PREMATURE_CLOSE' });
  return Buffer.concat(chunks);
}

// Fetch the end of a large archive early: pack exporters often put the
// manifest last. The tail is also the final output block, never downloaded
// twice. Keep a bounded sliding window and commit only contiguous bytes.
async function* stream(first, url, offset, size, count, onBlock = null) {
  const ctx = sources.tracking.getStore();
  const dual = canUseV6();
  const width = size >= 16 * CHUNK ? 4 : WIDTH;
  const tail = onBlock ? size - CHUNK : size;
  const pending = new Map();
  let next = offset + CHUNK;
  function enqueue(start, end, firstResponse = null) {
    const read = (res) => block(res, start, end, size, count);
    const task = firstResponse
      ? read(firstResponse)
      : sources.request(
          url,
          {
            guarded: true,
            preferV6: dual && pending.size === 1,
            headers: { Range: 'bytes=' + start + '-' + end },
            timeout: 180000,
          },
          read
        );
    pending.set(
      start,
      task
        .then((data) => {
          if (onBlock && (start === 0 || start === tail)) onBlock(data, start);
          return data;
        })
        .catch((error) => ({ error }))
    );
  }
  enqueue(offset, next - 1, first);
  if (onBlock) enqueue(tail, size - 1);
  try {
    for (let pos = offset; pos < size;) {
      if (ctx?.current?.() === false) throw Object.assign(new Error('Startup cancelled'), { code: 'CANCELLED' });
      while ((onBlock || width > WIDTH || pos !== offset) && pending.size < width && next < tail) {
        const end = Math.min(next + CHUNK, tail) - 1;
        enqueue(next, end);
        next = end + 1;
      }
      const result = await pending.get(pos);
      pending.delete(pos);
      if (!Buffer.isBuffer(result)) throw result.error;
      pos += result.length;
      yield result;
    }
  } finally {
    await Promise.all(pending.values());
  }
}
module.exports = { stream, CHUNK, MIN };
