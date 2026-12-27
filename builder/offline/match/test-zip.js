'use strict';
// ZIP writer for tests. `change` makes damaged or unusual files on purpose.
const zlib = require('node:zlib');
function zip(files, change = {}) {
  const parts = [], central = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content), data = change.store ? raw : zlib.deflateRawSync(raw), id = Buffer.from(name);
    const head = Buffer.alloc(30), dir = Buffer.alloc(46), size = change.size ?? raw.length, crc = change.crc ?? zlib.crc32(raw);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(change.store ? 0 : 8, 8); head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(size, 22); head.writeUInt16LE(id.length, 26);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(change.flags ?? 0, 8); dir.writeUInt16LE(change.method ?? (change.store ? 0 : 8), 10); dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(size, 24); dir.writeUInt16LE(id.length, 28); dir.writeUInt32LE(at, 42);
    parts.push(head, id, data); central.push(dir, id); at += 30 + id.length + data.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(change.count ?? Object.keys(files).length, 8); end.writeUInt16LE(change.count ?? Object.keys(files).length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(change.start ?? at, 16);
  return new Blob([...parts, dir, end]);
}
module.exports = { zip };
