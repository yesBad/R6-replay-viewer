// Usage: node scripts/release/make-icon.mjs [--out <dir>] [--check]
// Generates the app icon from a tiny vector description (original artwork: a dark tile, a ranging
// reticle and a play triangle in the app accent colour). Never use game art here.
//   <out>/icon.png  1024×1024 RGBA (electron-builder / docs)
//   <out>/icon.ico  16, 20, 24, 32, 40, 48, 64, 256 px (BMP/DIB entries < 256, PNG entry for 256)
// Default <out> is apps/desktop/build. --check renders in memory and verifies the committed files are
// byte-identical (exit 1 when they are stale).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pngjs from 'pngjs';

const { PNG } = pngjs;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

/** Theme colours (docs/research/ux-style.md §2). */
const BG_TOP = [0x15, 0x1d, 0x30];
const BG_BOTTOM = [0x0c, 0x0f, 0x16];
const ACCENT = [0xff, 0x3d, 0x2c];
const MUTED = [0xb0, 0xba, 0xc6];

const CX = 0.5;
const CY = 0.47;

/** Rounded-square tile mask. */
function inTile(x, y) {
  const r = 0.14;
  const m = 0.02;
  const dx = Math.max(m + r - x, 0, x - (1 - m - r));
  const dy = Math.max(m + r - y, 0, y - (1 - m - r));
  return dx * dx + dy * dy <= r * r;
}

/** Reticle: a ring broken at the four cardinal points plus four ticks through the gaps. */
function inReticle(x, y) {
  const dx = x - CX;
  const dy = y - CY;
  const d = Math.hypot(dx, dy);
  const a = Math.atan2(dy, dx);
  const quarter = Math.PI / 2;
  const off = Math.abs(((a % quarter) + quarter) % quarter);
  const gap = Math.min(off, quarter - off);
  if (d >= 0.29 && d <= 0.335 && gap > 0.2) return true;
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  const half = 0.021;
  if (ax <= half && ay >= 0.25 && ay <= 0.36) return true;
  if (ay <= half && ax >= 0.25 && ax <= 0.36) return true;
  return false;
}

/** Play triangle pointing right, centred on the reticle. */
function inPlay(x, y) {
  const ax = 0.425;
  const top = CY - 0.12;
  const bottom = CY + 0.12;
  const tip = 0.62;
  if (x < ax || x > tip) return false;
  const t = (x - ax) / (tip - ax);
  const halfH = ((bottom - top) / 2) * (1 - t);
  return Math.abs(y - CY) <= halfH;
}

/** Accent bar along the bottom edge (the Siege X "active" underline). */
function inBar(x, y) {
  return x >= 0.2 && x <= 0.8 && y >= 0.87 && y <= 0.91;
}

/** Colour of the topmost layer at (x, y) in unit coordinates, or null outside the tile. */
function shade(x, y) {
  if (!inTile(x, y)) return null;
  if (inPlay(x, y) || inBar(x, y)) return ACCENT;
  if (inReticle(x, y)) return MUTED;
  return BG_TOP.map((c, i) => c + (BG_BOTTOM[i] - c) * y);
}

/** Renders an RGBA image with s×s supersampling (premultiplied average, straight alpha out). */
export function renderIcon(size, ss = 4) {
  const out = new Uint8Array(size * size * 4);
  const n = ss * ss;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let cover = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const c = shade((px + (sx + 0.5) / ss) / size, (py + (sy + 0.5) / ss) / size);
          if (!c) continue;
          r += c[0];
          g += c[1];
          b += c[2];
          cover++;
        }
      }
      const o = (py * size + px) * 4;
      if (cover) {
        out[o] = Math.round(r / cover);
        out[o + 1] = Math.round(g / cover);
        out[o + 2] = Math.round(b / cover);
        out[o + 3] = Math.round((cover / n) * 255);
      }
    }
  }
  return out;
}

export function encodePng(rgba, size) {
  const png = new PNG({ width: size, height: size });
  png.data = Buffer.from(rgba);
  return PNG.sync.write(png, { colorType: 6 });
}

/** 32-bit BGRA DIB (bottom-up, height doubled) + 1-bit AND mask, as stored inside .ico files. */
function encodeDib(rgba, size) {
  const maskStride = Math.ceil(size / 32) * 4;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(size * size * 4 + maskStride * size, 20);
  const pixels = Buffer.alloc(size * size * 4);
  const mask = Buffer.alloc(maskStride * size);
  for (let y = 0; y < size; y++) {
    const row = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const o = (row * size + x) * 4;
      pixels[o] = rgba[i + 2];
      pixels[o + 1] = rgba[i + 1];
      pixels[o + 2] = rgba[i];
      pixels[o + 3] = rgba[i + 3];
      if (rgba[i + 3] === 0) mask[row * maskStride + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return Buffer.concat([header, pixels, mask]);
}

export function encodeIco(images) {
  const head = Buffer.alloc(6 + images.length * 16);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, k) => {
    const e = 6 + k * 16;
    head.writeUInt8(size >= 256 ? 0 : size, e);
    head.writeUInt8(size >= 256 ? 0 : size, e + 1);
    head.writeUInt8(0, e + 2);
    head.writeUInt8(0, e + 3);
    head.writeUInt16LE(1, e + 4);
    head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8);
    head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

export const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 256];

export function buildIconFiles() {
  const png = encodePng(renderIcon(1024, 3), 1024);
  const ico = encodeIco(
    ICO_SIZES.map((size) => {
      const rgba = renderIcon(size, size <= 64 ? 8 : 4);
      return { size, data: size >= 256 ? encodePng(rgba, size) : encodeDib(rgba, size) };
    }),
  );
  return { 'icon.png': png, 'icon.ico': ico };
}

function main() {
  const args = process.argv.slice(2);
  const oi = args.indexOf('--out');
  const outDir = oi >= 0 ? resolve(args[oi + 1]) : resolve(root, 'apps/desktop/build');
  const files = buildIconFiles();
  if (args.includes('--check')) {
    const stale = Object.entries(files).filter(([name, bytes]) => {
      const f = resolve(outDir, name);
      return !existsSync(f) || !readFileSync(f).equals(bytes);
    });
    for (const [name] of stale) console.error(`[make-icon] stale: ${resolve(outDir, name)}`);
    process.exit(stale.length ? 1 : 0);
  }
  mkdirSync(outDir, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    writeFileSync(resolve(outDir, name), bytes);
    console.log(`[make-icon] ${resolve(outDir, name)} (${bytes.length} B)`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
