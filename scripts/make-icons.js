// Draws the app icon (a timer face) into PNG files without any image library.
// Run: node scripts/make-icons.js

import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'icons');
mkdirSync(out, { recursive: true });

const BLUE = [31, 95, 139];
const WHITE = [255, 255, 255];
const AMBER = [240, 165, 0];

function crc32(buf) {
  let c, crc = 0xffffffff;
  for (let n = 0; n < buf.length; n++) {
    c = (crc ^ buf[n]) & 0xff;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, pixel) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const [r, g, b, a] = pixel(x, y);
      const i = y * (size * 4 + 1) + 1 + x * 4;
      raw[i] = r; raw[i + 1] = g; raw[i + 2] = b; raw[i + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// Shapes in a 64-unit design space (matches public/icons/icon.svg).
const segDist = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};
function roundRect(px, py, r, inset) {
  const lo = inset, hi = 64 - inset;
  const qx = Math.max(lo + r - px, 0, px - (hi - r));
  const qy = Math.max(lo + r - py, 0, py - (hi - r));
  return Math.hypot(qx, qy) - r;
}
function draw(size, { maskable = false, mono = false } = {}) {
  const scale = 64 / size;
  const inner = maskable ? 0.78 : 1; // maskable: keep the face in the safe zone
  return png(size, (x, y) => {
    let acc = [0, 0, 0, 0];
    const S = 3; // supersample
    for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
      let px = (x + (sx + 0.5) / S) * scale, py = (y + (sy + 0.5) / S) * scale;
      let col = null;
      if (mono) {
        const fx = (px - 32) / inner + 32, fy = (py - 32) / inner + 32;
        const ring = Math.abs(Math.hypot(fx - 32, fy - 34) - 17) < 3.2;
        const hand = segDist(fx, fy, 32, 24, 32, 35) < 3 || segDist(fx, fy, 32, 35, 39, 40) < 3;
        const top = segDist(fx, fy, 24, 9, 40, 9) < 3;
        if (ring || hand || top) col = [255, 255, 255];
        acc = col ? [acc[0] + 255, acc[1] + 255, acc[2] + 255, acc[3] + 255] : acc;
        continue;
      }
      const bg = maskable ? -1 : roundRect(px, py, 16, 0);
      if (bg <= 0) col = BLUE;
      if (col) {
        const fx = (px - 32) / inner + 32, fy = (py - 32) / inner + 32;
        if (Math.abs(Math.hypot(fx - 32, fy - 34) - 17) < 2.6) col = WHITE;
        if (segDist(fx, fy, 32, 24, 32, 35) < 2.6 || segDist(fx, fy, 32, 35, 39, 40) < 2.6) col = WHITE;
        if (segDist(fx, fy, 24, 9, 40, 9) < 2.6) col = AMBER;
        acc = [acc[0] + col[0], acc[1] + col[1], acc[2] + col[2], acc[3] + 255];
      }
    }
    const n = S * S;
    const a = acc[3] / n;
    if (!a) return [0, 0, 0, 0];
    return [Math.round(acc[0] / (acc[3] / 255)), Math.round(acc[1] / (acc[3] / 255)), Math.round(acc[2] / (acc[3] / 255)), Math.round(a)];
  });
}

writeFileSync(join(out, 'icon-192.png'), draw(192));
writeFileSync(join(out, 'icon-512.png'), draw(512));
writeFileSync(join(out, 'icon-maskable-512.png'), draw(512, { maskable: true }));
writeFileSync(join(out, 'apple-touch-icon.png'), draw(180, { maskable: true }));
writeFileSync(join(out, 'badge-72.png'), draw(72, { mono: true }));
writeFileSync(join(out, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#1f5f8b"/><circle cx="32" cy="34" r="17" fill="none" stroke="#fff" stroke-width="5.2"/><path d="M32 24v11l7 5" fill="none" stroke="#fff" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M24 9h16" stroke="#f0a500" stroke-width="5.2" stroke-linecap="round"/></svg>\n`);
console.log('icons written to', out);
