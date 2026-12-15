'use strict';

// A range can only be used as a prefetch hint. Never extract overrides,
// execute installers or update a server from an unverified partial ZIP.
const { crc32, inflateRawSync } = require('node:zlib');
const name = Buffer.from('modrinth.index.json');
const MAX = 2 * 1024 * 1024;

function partialIndex(bytes, offset) {
  try {
    // Support data descriptors by taking lengths from the central directory.
    const central = bytes.lastIndexOf(name) - 46;
    const hasCentral =
      central >= 0 && bytes.readUInt32LE(central) === 0x02014b50 && bytes.readUInt16LE(central + 28) === name.length;
    const p = hasCentral ? bytes.readUInt32LE(central + 42) - offset : 0;
    if (p < 0 || bytes.readUInt32LE(p) !== 0x04034b50 || bytes.readUInt16LE(p + 6) & 1) return null;
    if (!hasCentral && (offset || bytes.readUInt16LE(p + 6) & 8)) return null;
    if (bytes.readUInt16LE(p + 26) !== name.length || !bytes.subarray(p + 30, p + 30 + name.length).equals(name))
      return null;
    const start = p + 30 + name.length + bytes.readUInt16LE(p + 28);
    const crcPos = hasCentral ? central + 16 : p + 14;
    const end = start + bytes.readUInt32LE(crcPos + 4);
    const length = bytes.readUInt32LE(crcPos + 8);
    const method = bytes.readUInt16LE(p + 8);
    if (end > bytes.length || length > MAX || ![0, 8].includes(method)) return null;
    const compressed = bytes.subarray(start, end);
    const data = method === 8 ? inflateRawSync(compressed, { maxOutputLength: MAX }) : compressed;
    if (data.length !== length || crc32(data) !== bytes.readUInt32LE(crcPos)) return null;
    return data.toString('utf8');
  } catch {
    return null;
  }
}

module.exports = { partialIndex };
