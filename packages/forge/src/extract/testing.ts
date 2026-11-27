/**
 * Test helpers for unit 07 (not used by production code): an in-memory `Forge` built from synthetic
 * sub-files (real `ForgeIndex`, fake reader), and builders for the synthetic UI payloads
 * (image object, image descriptor, BC1 texture, minimal TrueType font).
 */
import fs from 'node:fs';
import { corpus, corpusRounds } from '@r6/shared/node';
import type { SubFile } from '../core/container';
import type { Forge } from '../core/forge';
import { ForgeIndex, type ForgeLocation } from '../core/forgeIndex';
import type { Resource } from '../core/reader';
import { decodeTextureRgba, parseTexturePayload } from '../core/texture';

export interface FakeSub {
  uid: bigint;
  kind: number;
  /** Payload; by convention it starts with the kind (as in real sub-files). */
  payload: Uint8Array;
}

/** forge name → assets → sub-files */
export type FakeForgeSpec = Record<string, FakeSub[][]>;

function toSubFile(s: FakeSub): SubFile {
  return {
    offset: 0,
    size: s.payload.length + 20,
    nameLen: 0,
    name: new Uint8Array(0),
    kind: s.kind,
    uid: s.uid,
    at: 8,
    payload: s.payload,
  };
}

export function createFakeForge(spec: FakeForgeSpec): Forge {
  const names = Object.keys(spec);
  const assetSubs: SubFile[][] = [];
  const assetForge: number[] = [];
  const assetPage: number[] = [];
  const rows: { uid: bigint; asset: number; sub: number; size: number }[] = [];
  names.forEach((name, fi) => {
    spec[name].forEach((subs, ai) => {
      const asset = assetSubs.length;
      assetSubs.push(subs.map(toSubFile));
      assetForge.push(fi);
      assetPage.push(ai);
      subs.forEach((s, k) => {
        rows.push({ uid: s.uid, asset, sub: k, size: s.payload.length + 20 });
      });
    });
  });
  rows.sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  const index = new ForgeIndex({
    gameDir: 'fake',
    builtAt: new Date(0).toISOString(),
    forges: names.map((name, i) => ({ name, path: name, size: 1, mtimeMs: i, version: 34 })),
    assetForge: Uint16Array.from(assetForge),
    assetPage: Uint32Array.from(assetPage),
    entryUid: BigUint64Array.from(rows.map((r) => r.uid)),
    entryAsset: Uint32Array.from(rows.map((r) => r.asset)),
    entrySub: Uint16Array.from(rows.map((r) => r.sub)),
    entrySize: Uint32Array.from(rows.map((r) => r.size)),
  });
  const readAsset = (a: number) => {
    const subs = assetSubs[a];
    if (!subs) throw new Error(`no asset ${a}`);
    return { data: new Uint8Array(0), subs };
  };
  const read = (uid: bigint, loc: ForgeLocation | undefined = index.locate(uid)): Resource | undefined => {
    if (!loc) return undefined;
    const a = readAsset(loc.asset);
    const sub = a.subs[loc.sub];
    return sub ? { ...sub, location: loc, assetData: a.data, siblings: a.subs } : undefined;
  };
  const reader = {
    index,
    readAsset,
    read,
    locate: (uid: bigint) => index.locate(uid),
    kindOf: (uid: bigint) => read(uid)?.kind,
    close: () => {},
  };
  const big = (u: bigint | string | number) => (typeof u === 'bigint' ? u : BigInt(u));
  const forge = {
    gameDir: 'fake',
    index,
    oodle: undefined,
    reader,
    read: (u: bigint | string | number) => read(big(u)),
    kindOf: (u: bigint | string | number) => read(big(u))?.kind,
    has: (u: bigint | string | number) => index.has(big(u)),
    texture: (u: bigint | string | number) => {
      const r = read(big(u));
      return r ? parseTexturePayload(r.payload) : undefined;
    },
    textureRgba: async (u: bigint | string | number, mip = 0) => {
      const r = read(big(u));
      const t = r ? parseTexturePayload(r.payload) : undefined;
      return t ? decodeTextureRgba(t, mip) : undefined;
    },
    close: () => {},
  };
  return forge as unknown as Forge;
}

// ─────────────── payload builders ───────────────

export const KIND_IMAGE = 0x87ce3d94;
export const KIND_DESCRIPTOR = 0x07ca0c90;
export const KIND_HERO = 0xd0ec9ccc;
export const KIND_FONT = 0x9770ec87;
export const KIND_GUI_LOW = 0x9468b9e2;
export const KIND_GUI_MEDIUM = 0x05a61fad;

/** 0x87CE3D94 image object: `kind, u32 3, 01 01 00, u64 descriptor @11`. */
export function imageObjectPayload(descriptorUid: bigint): Uint8Array {
  const p = new Uint8Array(19);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_IMAGE, true);
  dv.setUint32(4, 3, true);
  p[8] = 1;
  p[9] = 1;
  dv.setBigUint64(11, descriptorUid, true);
  return p;
}

/** 0x07CA0C90 descriptor with the measured layout (58-byte head, marker, cap 5, tiers twice). */
export function descriptorPayload(
  w: number,
  h: number,
  tiers: { uid: bigint; byteSize: number }[],
  formatCode = 16,
): Uint8Array {
  const cap = 5;
  const m = 57;
  const p = new Uint8Array(m + 28 + cap * 4 + cap * 8 * 2 + 16);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_DESCRIPTOR, true);
  dv.setUint32(4, 3, true);
  dv.setUint32(8, formatCode, true);
  p.set([0x77, 0x7d, 0x69, 0x6f], m);
  dv.setUint32(m + 4, 8, true);
  dv.setUint32(m + 8, w, true);
  dv.setUint32(m + 12, h, true);
  dv.setUint32(m + 16, 1, true);
  dv.setUint32(m + 20, tiers.length, true);
  dv.setUint32(m + 24, cap, true);
  tiers.forEach((t, i) => {
    dv.setUint32(m + 28 + i * 4, t.byteSize, true);
    dv.setBigUint64(m + 28 + cap * 4 + i * 8, t.uid, true);
    dv.setBigUint64(m + 28 + cap * 12 + i * 8, t.uid, true);
  });
  return p;
}

/**
 * Compiled GUI texture payload holding one BC1 mip (w, h multiples of 4). `pixel(x, y)` picks a block
 * colour: 'red' | 'green' | 'blue' | 'clear' (BC1 punch-through block; texture2ddecoder.js decodes it as
 * opaque black, so tests use colours as orientation markers).
 */
export function bc1TexturePayload(
  kind: number,
  w: number,
  h: number,
  pixel: (bx: number, by: number) => 'red' | 'green' | 'blue' | 'clear',
): Uint8Array {
  const bw = w / 4;
  const bh = h / 4;
  const blocks = new Uint8Array(bw * bh * 8);
  const dvb = new DataView(blocks.buffer);
  const c565 = { red: 0xf800, green: 0x07e0, blue: 0x001f };
  for (let by = 0; by < bh; by++)
    for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * 8;
      const c = pixel(bx, by);
      if (c === 'clear') {
        // c0 <= c1 → 3-colour mode; index 3 = transparent black
        dvb.setUint16(o, 0x0000, true);
        dvb.setUint16(o + 2, 0xffff, true);
        dvb.setUint32(o + 4, 0xffffffff, true);
      } else {
        dvb.setUint16(o, c565[c], true);
        dvb.setUint16(o + 2, 0, true);
        dvb.setUint32(o + 4, 0, true); // all texels = c0
      }
    }
  const head = 24;
  const p = new Uint8Array(head + 12 + blocks.length + 72);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, kind, true);
  p.set([0x3d, 0x4b, 0x0c, 0xc3], head);
  dv.setUint32(head + 4, blocks.length + 4, true);
  dv.setUint32(head + 8, 7, true);
  p.set(blocks, head + 12);
  const tr = head + 12 + blocks.length;
  dv.setUint32(tr, w, true);
  dv.setUint32(tr + 4, h, true);
  dv.setUint32(tr + 8, 1, true);
  dv.setUint32(tr + 32, 2, true); // BC1
  dv.setUint32(tr + 44, 3, true);
  return p;
}

// ─────────────── minimal TrueType font ───────────────

function be16(n: number): number[] {
  return [(n >> 8) & 0xff, n & 0xff];
}
function be32(n: number): number[] {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}
function utf16be(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) out.push(...be16(ch.charCodeAt(0)));
  return out;
}

export interface SyntheticFontOptions {
  family: string;
  subfamily: string;
  typographicFamily?: string;
  typographicSubfamily?: string;
  postScriptName?: string;
  weightClass?: number;
  italic?: boolean;
  cff?: boolean;
}

/**
 * A structurally valid sfnt (directory + checksums + checkSumAdjustment) with head, hhea, maxp, OS/2,
 * name, cmap, post and glyf/loca (or a stub `CFF ` table). Glyph data is empty: the file is for header
 * parsing, not rendering.
 */
export function syntheticFont(o: SyntheticFontOptions): Uint8Array {
  const names: [number, string][] = [
    [1, o.family],
    [2, o.subfamily],
    [4, `${o.family} ${o.subfamily}`],
    [6, o.postScriptName ?? `${o.family.replace(/\s/g, '')}-${o.subfamily.replace(/\s/g, '')}`],
  ];
  if (o.typographicFamily) names.push([16, o.typographicFamily]);
  if (o.typographicSubfamily) names.push([17, o.typographicSubfamily]);
  const strings: number[] = [];
  const recs: number[] = [];
  for (const [id, s] of names) {
    const b = utf16be(s);
    recs.push(
      ...be16(3),
      ...be16(1),
      ...be16(0x409),
      ...be16(id),
      ...be16(b.length),
      ...be16(strings.length),
    );
    strings.push(...b);
  }
  const name = [...be16(0), ...be16(names.length), ...be16(6 + recs.length), ...recs, ...strings];
  const head = new Array(54).fill(0);
  head.splice(0, 4, ...be32(0x00010000));
  head.splice(12, 4, ...be32(0x5f0f3cf5));
  head.splice(18, 2, ...be16(1000));
  head.splice(44, 2, ...be16(o.italic ? 2 : 0));
  const os2 = new Array(78).fill(0);
  os2.splice(0, 2, ...be16(4));
  os2.splice(4, 2, ...be16(o.weightClass ?? 400));
  os2.splice(62, 2, ...be16(o.italic ? 1 : 0x40));
  const maxp = [...be32(0x00005000), ...be16(1)];
  const hhea = new Array(36).fill(0);
  hhea.splice(0, 4, ...be32(0x00010000));
  const cmap = [...be16(0), ...be16(0)];
  const post = [...be32(0x00030000), ...new Array(28).fill(0)];
  const tables: [string, number[]][] = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['head', head],
    ['hhea', hhea],
    ['maxp', maxp],
    ['name', name],
    ['post', post],
  ];
  if (o.cff) tables.push(['CFF ', [1, 0, 4, 1]]);
  else tables.push(['glyf', [0, 0, 0, 0]], ['loca', [0, 0, 0, 0]]);
  tables.sort((a, b) => (a[0] < b[0] ? -1 : 1));
  const n = tables.length;
  let off = 12 + n * 16;
  const layout = tables.map(([tag, data]) => {
    const t = { tag, data, offset: off };
    off += (data.length + 3) & ~3;
    return t;
  });
  const out = new Uint8Array(off);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, o.cff ? 0x4f54544f : 0x00010000);
  dv.setUint16(4, n);
  const es = Math.floor(Math.log2(n));
  dv.setUint16(6, 16 * 2 ** es);
  dv.setUint16(8, es);
  dv.setUint16(10, n * 16 - 16 * 2 ** es);
  const sum = (from: number, len: number) => {
    let s = 0;
    for (let i = from; i < from + ((len + 3) & ~3); i += 4) s = (s + dv.getUint32(i)) >>> 0;
    return s;
  };
  layout.forEach((t, i) => {
    out.set(t.data, t.offset);
    const r = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[r + k] = t.tag.charCodeAt(k);
    dv.setUint32(r + 4, sum(t.offset, t.data.length));
    dv.setUint32(r + 8, t.offset);
    dv.setUint32(r + 12, t.data.length);
  });
  const headT = layout.find((t) => t.tag === 'head');
  if (headT) dv.setUint32(headT.offset + 8, (0xb1b0afba - sum(0, out.length)) >>> 0);
  return out;
}

/** Wrap a font as a 0x9770EC87 resource payload: `kind, u32 length, font`. */
export function fontResourcePayload(font: Uint8Array): Uint8Array {
  const p = new Uint8Array(8 + font.length);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_FONT, true);
  dv.setUint32(4, font.length, true);
  p.set(font, 8);
  return p;
}

// ─────────────── real-data helpers ───────────────

/**
 * Throwaway test probe: the KV header of a `.rec` (rec-format.md §1: `dissect\0`, u32 version,
 * u64 n + n bytes, u32, u32 lastFrame, u32 kvCount, u32, kvCount × (u64 len + key, u64 len + value)).
 * Production code uses @r6/rec-parser; @r6/forge does not depend on it.
 */
export function recHeaderKV(file: string): [string, string][] {
  for (let size = 1 << 16; size <= 1 << 26; size *= 4) {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(size);
    const n = fs.readSync(fd, b, 0, size, 0);
    fs.closeSync(fd);
    try {
      let o = 12;
      o += 8 + Number(b.readBigUInt64LE(o));
      o += 8;
      const count = b.readUInt32LE(o);
      o += 8;
      const kv: [string, string][] = [];
      const str = () => {
        const len = Number(b.readBigUInt64LE(o));
        o += 8;
        if (o + len > n) throw new RangeError('short');
        const s = b.toString('utf8', o, o + len);
        o += len;
        return s;
      };
      for (let i = 0; i < count; i++) kv.push([str(), str()]);
      return kv;
    } catch (e) {
      if (!(e instanceof RangeError) || n < size) throw e;
    }
  }
  throw new Error(`header too large: ${file}`);
}

/** roleimage / roleportrait uids of every player in every corpus round (incl. edge cases). */
export function corpusOperatorUids(): {
  roleImages: Set<string>;
  rolePortraits: Set<string>;
  rounds: number;
} {
  const roleImages = new Set<string>();
  const rolePortraits = new Set<string>();
  let rounds = 0;
  for (const m of corpus(true))
    for (const f of corpusRounds(m)) {
      rounds++;
      for (const [k, v] of recHeaderKV(f)) {
        if (k === 'roleimage' && v && v !== '0') roleImages.add(v);
        if (k === 'roleportrait' && v && v !== '0') rolePortraits.add(v);
      }
    }
  return { roleImages, rolePortraits, rounds };
}

/** A 0xD0EC9CCC hero record referencing `images` (u64 list after a label). */
export function heroRecordPayload(label: string, images: bigint[]): Uint8Array {
  const lab = new TextEncoder().encode(`!!${label}\0`);
  const p = new Uint8Array(32 + lab.length + 8 + images.length * 8 + 16);
  const dv = new DataView(p.buffer);
  dv.setUint32(0, KIND_HERO, true);
  p.set(lab, 32);
  let o = 32 + lab.length + 8;
  for (const u of images) {
    dv.setBigUint64(o, u, true);
    o += 8;
  }
  return p;
}
