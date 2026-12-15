'use strict';

// A partial ZIP supplies only a manifest. Never extract overrides or execute
// installers from it. All actual mod downloads require their own checksums.
const { crc32, inflateRawSync } = require('node:zlib');
const guard = require('../../utils/urlGuard');
const MAX = 2 * 1024 * 1024;

function partialIndex(bytes, offset, filename = 'modrinth.index.json', directory = bytes) {
  const name = Buffer.from(filename);
  try {
    // Support data descriptors by taking lengths from the central directory.
    const central = directory.lastIndexOf(name) - 46;
    const hasCentral =
      central >= 0 &&
      directory.readUInt32LE(central) === 0x02014b50 &&
      directory.readUInt16LE(central + 28) === name.length;
    const p = hasCentral ? directory.readUInt32LE(central + 42) - offset : 0;
    if (p < 0 || bytes.readUInt32LE(p) !== 0x04034b50 || bytes.readUInt16LE(p + 6) & 1) return null;
    if (!hasCentral && (offset || bytes.readUInt16LE(p + 6) & 8)) return null;
    if (bytes.readUInt16LE(p + 26) !== name.length || !bytes.subarray(p + 30, p + 30 + name.length).equals(name))
      return null;
    const start = p + 30 + name.length + bytes.readUInt16LE(p + 28);
    const metadata = hasCentral ? directory : bytes;
    const crcPos = hasCentral ? central + 16 : p + 14;
    const end = start + metadata.readUInt32LE(crcPos + 4);
    const length = metadata.readUInt32LE(crcPos + 8);
    const method = bytes.readUInt16LE(p + 8);
    if (end > bytes.length || length > MAX || ![0, 8].includes(method)) return null;
    const compressed = bytes.subarray(start, end);
    const data = method === 8 ? inflateRawSync(compressed, { maxOutputLength: MAX }) : compressed;
    if (data.length !== length || crc32(data) !== metadata.readUInt32LE(crcPos)) return null;
    return data.toString('utf8');
  } catch {
    return null;
  }
}

// A complete, single-disk central directory is needed to prove that there
// are no server overrides. Unknown layouts conservatively use the full pack.
function directoryNames(tail, offset) {
  const end = tail.length - 22;
  if (
    end < 0 ||
    tail.readUInt32LE(end) !== 0x06054b50 ||
    tail.readUInt32LE(end + 4) !== 0 ||
    tail.readUInt16LE(end + 20)
  )
    return null;
  const count = tail.readUInt16LE(end + 10);
  let pos = tail.readUInt32LE(end + 16) - offset;
  if (pos < 0 || pos + tail.readUInt32LE(end + 12) !== end || tail.readUInt16LE(end + 8) !== count) return null;
  const names = [];
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || tail.readUInt32LE(pos) !== 0x02014b50) return null;
    const length = tail.readUInt16LE(pos + 28);
    const name = tail.toString('utf8', pos + 46, pos + 46 + length);
    if (name.includes('\\') || name.includes('\0') || name.includes('../')) return null;
    names.push(name);
    pos += 46 + length + tail.readUInt16LE(pos + 30) + tail.readUInt16LE(pos + 32);
  }
  return pos === end ? names : null;
}

// Interactive manifest-only imports use the platform URL over validated
// HTTPS. A full response to a partial request is cancelled, never silently
// converted to a full archive download.
async function remoteIndex(file, name) {
  const { size, url } = file;
  if (!Number.isSafeInteger(size) || size < 30) return null;
  const window = 128 * 1024;
  async function read(start, end) {
    const res = await guard.safeFetch(url, {
      httpsOnly: true,
      headers: { Range: 'bytes=' + start + '-' + end, 'User-Agent': 'MinecraftServerManager/0.15 (self-hosted)' },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status !== 206 || res.headers.get('content-range') !== 'bytes ' + start + '-' + end + '/' + size) {
      await res.body?.cancel();
      return null;
    }
    let count = 0;
    const chunks = [];
    for await (const chunk of res.body) {
      count += chunk.length;
      if (count > end - start + 1) return null;
      chunks.push(chunk);
    }
    return count === end - start + 1 ? Buffer.concat(chunks) : null;
  }
  const offset = Math.max(0, size - window);
  const tail = await read(offset, size - 1);
  if (!tail) return null;
  const text = partialIndex(tail, offset, name);
  const names = directoryNames(tail, offset);
  if (names && names.filter((n) => n === name).length !== 1) return null;
  if (text || !offset) return text ? { text, names } : null;
  const central = tail.lastIndexOf(Buffer.from(name)) - 46;
  let start = 0,
    length = window;
  if (central >= 0 && tail.readUInt32LE(central) === 0x02014b50) {
    start = tail.readUInt32LE(central + 42);
    length = tail.readUInt32LE(central + 20) + 30 + name.length + 65535;
    if (start >= offset || length > MAX + 65536 + 128) return null;
  }
  const block = await read(start, Math.min(size, start + length) - 1);
  const result = block && partialIndex(block, start, name, tail);
  return result ? { text: result, names } : null;
}
module.exports = { partialIndex, remoteIndex };
