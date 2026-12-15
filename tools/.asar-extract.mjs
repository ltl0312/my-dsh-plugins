// Minimal ASAR extractor: 0..3=4, 4..7=headerPayload, 12..15=jsonSize, 16..=JSON, data=8+headerPayload.
import fs from 'node:fs';
import path from 'node:path';

const ASAR = 'D:/Compiler/DSH/resources/app.asar';
const ONLY = process.argv[2] || 'node_modules';
const OUT = process.argv[3] || 'D:/tmp/dsh-full';

const fd = fs.openSync(ASAR, 'r');
const pre = Buffer.alloc(16);
fs.readSync(fd, pre, 0, 16, 0);
const headerPayload = pre.readUInt32LE(4);
const jsonSize = pre.readUInt32LE(12);
const headerJson = Buffer.alloc(jsonSize);
fs.readSync(fd, headerJson, 0, jsonSize, 16);
const header = JSON.parse(headerJson.toString('utf8'));
const dataStart = 8 + headerPayload;
const fileSize = fs.statSync(ASAR).size;
console.log(`asar=${fileSize}B headerPayload=${headerPayload} json=${jsonSize} dataStart=${dataStart}`);

let files = 0, bytes = 0;
const skipped = [];
const walk = (node, prefix) => {
  for (const [name, entry] of Object.entries(node.files || {})) {
    const rel = prefix ? `${prefix}/${name}` : name;
    if (entry.files) { walk(entry, rel); continue; }
    if (entry.unpacked) { skipped.push(rel + ' (unpacked)'); continue; }
    if (ONLY && !(rel === ONLY || rel.startsWith(ONLY + '/'))) continue;
    const start = dataStart + Number(entry.offset);
    if (start + entry.size > fileSize) { skipped.push(rel + ' (beyond EOF)'); continue; }
    const dest = path.posix.join(OUT, rel);
    fs.mkdirSync(path.posix.dirname(dest), { recursive: true });
    const buf = Buffer.alloc(entry.size);
    fs.readSync(fd, buf, 0, entry.size, start);
    fs.writeFileSync(dest, buf);
    files++; bytes += entry.size;
  }
};
walk(header, '');
console.log(`extracted=${files} bytes=${bytes} skipped=${skipped.length} -> ${OUT}`);
if (skipped.length) console.log('skipped sample:', skipped.slice(0, 3).join(', '));
