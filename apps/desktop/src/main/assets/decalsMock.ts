/**
 * R6_MOCK decal library (unit 41): procedural stand-ins in the real library format so the renderer path
 * (r6asset:// fetch → textures → materials) is the same as with the install. Two rgba8 2×2 atlases: dark
 * bullet holes with a chipped rim, and greyscale blood speckles with an alpha mask (tinted by the renderer
 * like the real blood definitions). Definition uids are the real ones (concrete / wood impacts, blood, blood trail).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DecalLibrary, MapTexture, MapTextureMip } from '@r6/shared';
import { DECAL_LIBRARY_VERSION } from '../../../../../packages/forge/src/decal/library';

export const MOCK_DECAL_DEFS = {
  concrete: 0x024d7f5f4an.toString(),
  wood: 0x024d7f5f52n.toString(),
  blood: 0x03f51ceb4cn.toString(),
  trail: 0x060e39e93en.toString(),
} as const;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** RGBA8 image with a full box-filtered mip chain (mips back to back). */
function withMips(px: Uint8Array, size: number): { data: Uint8Array; mips: MapTextureMip[] } {
  const levels: Uint8Array[] = [px];
  let s = size;
  while (s > 1) {
    const prev = levels[levels.length - 1];
    const n = s >> 1;
    const out = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        for (let c = 0; c < 4; c++) {
          const at = (yy: number, xx: number) => prev[(yy * s + xx) * 4 + c];
          out[(y * n + x) * 4 + c] =
            (at(2 * y, 2 * x) + at(2 * y, 2 * x + 1) + at(2 * y + 1, 2 * x) + at(2 * y + 1, 2 * x + 1)) >> 2;
        }
    levels.push(out);
    s = n;
  }
  const total = levels.reduce((n, l) => n + l.length, 0);
  const data = new Uint8Array(total);
  const mips: MapTextureMip[] = [];
  let off = 0;
  let w = size;
  for (const l of levels) {
    data.set(l, off);
    mips.push({ byteOffset: off, byteLength: l.length, width: w, height: w });
    off += l.length;
    w = Math.max(1, w >> 1);
  }
  return { data, mips };
}

/** 2×2 atlas: cell (cx, cy) painted by `cell(u, v, variant)` with u, v ∈ [−1, 1]. */
function atlas(
  size: number,
  cell: (u: number, v: number, k: number, r: () => number) => number[],
): Uint8Array {
  const px = new Uint8Array(size * size * 4);
  const half = size / 2;
  for (let k = 0; k < 4; k++) {
    const r = rng(1234 + k);
    const ox = (k % 2) * half;
    const oy = Math.floor(k / 2) * half;
    for (let y = 0; y < half; y++)
      for (let x = 0; x < half; x++) {
        const c = cell(((x + 0.5) / half) * 2 - 1, ((y + 0.5) / half) * 2 - 1, k, r);
        px.set(c, ((oy + y) * size + ox + x) * 4);
      }
  }
  return px;
}

function holeTexel(u: number, v: number, k: number, r: () => number): number[] {
  const a = Math.atan2(v, u);
  const rim = 0.42 + 0.08 * Math.sin(a * (5 + k) + k) + 0.05 * (r() - 0.5);
  const d = Math.hypot(u, v);
  if (d < rim * 0.55) return [12, 11, 10, 255];
  if (d < rim) return [70, 66, 60, 235];
  if (d < rim * 1.6) {
    const f = (rim * 1.6 - d) / (rim * 0.6);
    return [150, 145, 138, Math.round(160 * f * (0.6 + 0.4 * r()))];
  }
  return [128, 128, 128, 0];
}

function bloodTexel(u: number, v: number, k: number, r: () => number): number[] {
  const d = Math.hypot(u * (1 + 0.2 * k), v);
  const p = Math.max(0, 0.9 - d) * (0.5 + r());
  // greyscale speckles like the game's blood textures, with the speckle shape in alpha (the real BC1 blood
  // atlas has no alpha: the renderer derives it from luminance; rgba8 carries it explicitly)
  return p > 0.55 ? [127, 127, 127, 255] : [0, 0, 0, 0];
}

/** Write the mock library into `<cacheDir>/decals/` (manifest last). */
export function writeMockDecalLibrary(cacheDir: string): DecalLibrary {
  const dir = path.join(cacheDir, 'decals');
  fs.mkdirSync(path.join(dir, 'textures'), { recursive: true });
  const size = 128;
  const sources = [atlas(size, holeTexel), atlas(size, bloodTexel)];
  const textures: MapTexture[] = sources.map((px, id) => {
    const { data, mips } = withMips(px, size);
    const uri = `textures/${id}.bin`;
    fs.writeFileSync(path.join(dir, uri), data);
    return { id, uri, format: 'rgba8', width: size, height: size, srgb: true, mips, role: 'albedo' };
  });
  const lib: DecalLibrary = {
    format: 'r6-decals',
    version: DECAL_LIBRARY_VERSION,
    builtAt: new Date().toISOString(),
    textureTier: 0,
    mock: true,
    defs: [
      {
        uid: MOCK_DECAL_DEFS.concrete,
        material: 0,
        size: 0.06,
        jitter: 0,
        depth: 0.1,
        atlas: [2, 2],
        tinted: false,
        flags: 0,
      },
      {
        uid: MOCK_DECAL_DEFS.wood,
        material: 0,
        size: 0.06,
        jitter: 0,
        depth: 0.1,
        atlas: [2, 2],
        tinted: false,
        flags: 0,
      },
      {
        uid: MOCK_DECAL_DEFS.blood,
        material: 1,
        size: 1,
        jitter: 0.15,
        depth: 1,
        atlas: [2, 2],
        tinted: true,
        flags: 0,
      },
      {
        uid: MOCK_DECAL_DEFS.trail,
        material: 1,
        size: 2,
        jitter: 0.001,
        depth: 1,
        atlas: [1, 1],
        tinted: true,
        flags: 0,
      },
    ],
    materials: [
      { id: 0, uid: '1', albedo: 0, color: [1, 1, 1, 1], alphaMode: 'blend', shaderClass: 5, hint: 'decal' },
      { id: 1, uid: '2', albedo: 1, color: [1, 1, 1, 1], alphaMode: 'blend', shaderClass: 5, hint: 'decal' },
    ],
    textures,
    stats: {
      defs: 4,
      textured: 4,
      materials: 2,
      textures: textures.length,
      textureBytes: textures.reduce((n, t) => n + t.mips.reduce((m, x) => m + x.byteLength, 0), 0),
      unresolvedMaterials: 0,
      unresolvedTextures: 0,
      ms: 0,
    },
  };
  fs.writeFileSync(path.join(dir, 'library.json'), JSON.stringify(lib));
  return lib;
}
