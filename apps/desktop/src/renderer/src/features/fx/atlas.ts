/**
 * FALLBACK particle sprites (unit 42): value-noise smoke / dust puffs, flame tongues, a fireball, glow and
 * star flashes, a muzzle petal, debris chips, a shock ring, a wisp and an electric arc. 4 × 4 tiles of
 * 128 px in one RGBA atlas (straight alpha, RGB = detail / brightness). Pure data generation (no canvas),
 * deterministic, ~20 ms.
 *
 * Unit 44 found the game's own particle textures (particle-system resources, forge kind 94329D73) and
 * packs them into a 16 × 16 library atlas (fx/library.json + atlas.bin in the asset cache, library.ts).
 * These procedural tiles stay as the fallback when that library is missing (mock mode, no install, not
 * built yet) and are copied into the library atlas's reserved cells 0–15 (`mergeProcedural`), so a
 * logical tile index means the same sprite in both layouts.
 */
import { hash32 } from './rng';

export const ATLAS_GRID = 4;
export const TILE_PX = 128;
export const ATLAS_PX = ATLAS_GRID * TILE_PX;

// ── value noise ──

function lattice(x: number, y: number, seed: number): number {
  return (
    hash32((Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 2147483647)) >>> 0) /
    4294967296
  );
}

export function valueNoise(x: number, y: number, seed: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const a = lattice(xi, yi, seed);
  const b = lattice(xi + 1, yi, seed);
  const c = lattice(xi, yi + 1, seed);
  const d = lattice(xi + 1, yi + 1, seed);
  return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
}

export function fbm(x: number, y: number, seed: number, octaves = 5): number {
  let sum = 0;
  let amp = 0.5;
  let f = 1;
  let norm = 0;
  for (let o = 0; o < octaves; o++) {
    sum += amp * valueNoise(x * f, y * f, seed + o * 17);
    norm += amp;
    amp *= 0.5;
    f *= 2.03;
  }
  return sum / norm;
}

const sstep = (a: number, b: number, x: number) => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Tile painter: (u, v) in [-1, 1] (v up) → [rgb brightness 0..1, alpha 0..1]. */
type Painter = (u: number, v: number) => [number, number];

function smokePuff(seed: number, grain: number, hard: number): Painter {
  return (u, v) => {
    u *= 1.16;
    v *= 1.16;
    const r2 = u * u + v * v;
    if (r2 >= 1) return [1, 0];
    const n = fbm(u * 2.2 + 7, v * 2.2 + 3, seed, 4);
    const g = grain > 0 ? fbm(u * 7 + 1, v * 7 + 9, seed + 99, 2) : 0.5;
    const base = (1 - r2) * 1.25 - 0.45 + (n - 0.5) * 1.1 + (g - 0.5) * grain;
    const a = sstep(0, hard, base) * sstep(1, 0.7, Math.sqrt(r2));
    return [0.74 + 0.26 * n, a];
  };
}

function flame(seed: number): Painter {
  return (u, v) => {
    const y = (v + 1) / 2; // 0 bottom .. 1 top
    const n = fbm(u * 2.2 + seed, y * 2.6 - seed * 0.3, seed, 4);
    const x = u * 1.1 + (n - 0.5) * 1.1 * y ** 0.7;
    const width = 0.62 * Math.sin(Math.PI * Math.min(1, y * 0.95 + 0.04)) ** 0.75 * (1 - y) ** 0.2;
    const body = sstep(width, width * 0.2, Math.abs(x));
    const licks = sstep(0.28, 0.62, fbm(x * 4 + 3, y * 5 - seed, seed + 3, 3) + (1 - y) * 0.45);
    const tongue = body * licks * sstep(0.95, 0.5, y + (n - 0.5) * 0.6);
    const core = sstep(width * 0.6, 0, Math.abs(x)) * sstep(0.7, 0.05, y);
    return [0.6 + 0.4 * core, Math.min(1, tongue * 1.25)];
  };
}

const fireball: Painter = (u, v) => {
  const r = Math.hypot(u, v);
  const n = fbm(u * 2.4 + 3, v * 2.4 + 1, 31, 4);
  const edge = 0.72 + (n - 0.5) * 0.45;
  const a = sstep(edge, edge * 0.55, r);
  return [0.55 + 0.45 * sstep(0.8, 0, r) * (0.7 + 0.3 * n), a];
};

const glow: Painter = (u, v) => {
  const r2 = u * u + v * v;
  return [1, Math.exp(-r2 * 7) * sstep(1, 0.85, Math.sqrt(r2))];
};

const star: Painter = (u, v) => {
  const r = Math.hypot(u, v);
  const ang = Math.atan2(v, u);
  let rays = 0;
  for (let k = 0; k < 6; k++) {
    const a = ang - (k * Math.PI) / 3 - 0.2;
    const d = Math.abs(Math.atan2(Math.sin(a), Math.cos(a)));
    const len = k % 2 ? 0.75 : 1;
    rays = Math.max(rays, Math.exp(-((d * 9) ** 2)) * (1 - r / len) ** 2 * (r < len ? 1 : 0));
  }
  const core = Math.exp(-r * r * 26);
  const halo = Math.exp(-r * r * 5) * 0.35;
  return [1, Math.min(1, core + rays * 0.85 + halo) * sstep(1, 0.9, r)];
};

const petal: Painter = (u, v) => {
  const y = (v + 1) / 2; // 0 = base at the muzzle, 1 = tip
  const w = 0.95 * Math.sin(Math.PI * Math.min(1, y * 1.25)) ** 0.6 * (1 - y) ** 0.35;
  const n = valueNoise(u * 3 + 2, y * 6, 5);
  const a = w > 0.005 ? sstep(w, w * 0.3, Math.abs(u)) * sstep(1, 0.8, y) * (0.75 + 0.25 * n) : 0;
  return [0.75 + 0.25 * sstep(w * 0.5, 0, Math.abs(u)), a];
};

const debris: Painter = (u, v) => {
  const r = Math.hypot(u, v);
  const ang = Math.atan2(v, u);
  const edge = 0.5 + 0.28 * valueNoise(Math.cos(ang) * 1.6 + 2, Math.sin(ang) * 1.6 + 2, 77);
  const a = sstep(edge + 0.04, edge - 0.04, r);
  return [0.65 + 0.35 * valueNoise(u * 5 + 1, v * 5 + 1, 78), a];
};

const ring: Painter = (u, v) => {
  const r = Math.hypot(u, v);
  const n = fbm(u * 3 + 5, v * 3 + 2, 41, 3);
  return [1, Math.exp(-(((r - 0.78) / 0.08) ** 2)) * (0.6 + 0.4 * n)];
};

const wisp: Painter = (u, v) => {
  const r2 = u * u * 1.3 + v * v * 0.8;
  if (r2 >= 1) return [1, 0];
  const n = fbm(u * 1.6 + 4, v * 3.2 + 1, 57, 4);
  const a = sstep(0, 0.6, 1 - r2 - 0.35 + (n - 0.5) * 1.2);
  return [0.9, a * 0.9];
};

/** Jagged polyline arcs (midpoint displacement), painted by distance. */
function arcPainter(): Painter {
  const pts: [number, number][][] = [];
  let s = 911;
  const rnd = () => {
    s = hash32(s + 0x9e3779b9);
    return s / 4294967296;
  };
  for (let a = 0; a < 3; a++) {
    let line: [number, number][] = [
      [-0.85 + rnd() * 0.2, (rnd() - 0.5) * 1.2],
      [0.85 - rnd() * 0.2, (rnd() - 0.5) * 1.2],
    ];
    for (let it = 0; it < 5; it++) {
      const next: [number, number][] = [line[0]];
      for (let i = 1; i < line.length; i++) {
        const [x0, y0] = line[i - 1];
        const [x1, y1] = line[i];
        const d = Math.hypot(x1 - x0, y1 - y0);
        next.push(
          [(x0 + x1) / 2 + (rnd() - 0.5) * d * 0.35, (y0 + y1) / 2 + (rnd() - 0.5) * d * 0.5],
          line[i],
        );
      }
      line = next;
    }
    pts.push(line);
  }
  return (u, v) => {
    let best = 9;
    for (const line of pts)
      for (let i = 1; i < line.length; i++) {
        const [x0, y0] = line[i - 1];
        const [x1, y1] = line[i];
        const dx = x1 - x0;
        const dy = y1 - y0;
        const t = Math.max(0, Math.min(1, ((u - x0) * dx + (v - y0) * dy) / (dx * dx + dy * dy)));
        best = Math.min(best, Math.hypot(u - x0 - dx * t, v - y0 - dy * t));
      }
    const a = Math.exp(-((best / 0.018) ** 2)) + 0.35 * Math.exp(-((best / 0.08) ** 2));
    return [1, Math.min(1, a) * sstep(1, 0.85, Math.hypot(u, v))];
  };
}

/** Tile order matches recipes.ts TILE. */
export function tilePainters(): Painter[] {
  return [
    smokePuff(1, 0, 0.55),
    smokePuff(2, 0, 0.6),
    smokePuff(3, 0, 0.5),
    smokePuff(4, 0, 0.65),
    flame(5),
    flame(6),
    fireball,
    glow,
    star,
    petal,
    debris,
    ring,
    smokePuff(12, 0.9, 0.3),
    smokePuff(13, 1.1, 0.25),
    wisp,
    arcPainter(),
  ];
}

/** Paint tile k into an RGBA8 atlas (row 0 = bottom, tile k at column k % 4, row ⌊k / 4⌋ from the bottom). */
export function paintTile(data: Uint8Array, k: number, p: Painter): void {
  {
    const tx = (k % ATLAS_GRID) * TILE_PX;
    const ty = Math.floor(k / ATLAS_GRID) * TILE_PX;
    for (let y = 0; y < TILE_PX; y++) {
      const v = ((y + 0.5) / TILE_PX) * 2 - 1;
      for (let x = 0; x < TILE_PX; x++) {
        const u = ((x + 0.5) / TILE_PX) * 2 - 1;
        // keep a 2 px transparent border so mip levels do not bleed between tiles
        const border = x < 2 || y < 2 || x >= TILE_PX - 2 || y >= TILE_PX - 2;
        const [b, a] = border ? [1, 0] : p(u, v);
        const o = ((ty + y) * ATLAS_PX + tx + x) * 4;
        const c = Math.round(Math.min(1, Math.max(0, b)) * 255);
        data[o] = c;
        data[o + 1] = c;
        data[o + 2] = c;
        data[o + 3] = Math.round(Math.min(1, Math.max(0, a)) * 255);
      }
    }
  }
}

/** The whole atlas at once (tests, previews). */
export function buildAtlas(): Uint8Array {
  const data = new Uint8Array(ATLAS_PX * ATLAS_PX * 4);
  for (const [k, p] of tilePainters().entries()) paintTile(data, k, p);
  return data;
}

/**
 * Copy the 16 procedural tiles of a finished 4 × 4 atlas into cells 0–15 of a larger atlas of `grid` ×
 * `grid` cells of TILE_PX (rows bottom-up in both): cell k of the large atlas sits at column k % grid, row
 * ⌊k / grid⌋, so tile k keeps its index.
 */
export function mergeProcedural(src: Uint8Array, dst: Uint8Array, grid: number): void {
  const W = grid * TILE_PX;
  const n = ATLAS_GRID * ATLAS_GRID;
  for (let k = 0; k < n; k++) {
    const sx = (k % ATLAS_GRID) * TILE_PX;
    const sy = Math.floor(k / ATLAS_GRID) * TILE_PX;
    const dx = (k % grid) * TILE_PX;
    const dy = Math.floor(k / grid) * TILE_PX;
    for (let y = 0; y < TILE_PX; y++) {
      const s = ((sy + y) * ATLAS_PX + sx) * 4;
      dst.set(src.subarray(s, s + TILE_PX * 4), ((dy + y) * W + dx) * 4);
    }
  }
}

/** Builds the atlas a few tiles per frame (≈ 6 ms per tile) so loading a round never stalls a frame. */
export class AtlasBuilder {
  readonly data = new Uint8Array(ATLAS_PX * ATLAS_PX * 4);
  private readonly painters = tilePainters();
  private next = 0;
  ms = 0;

  get done(): boolean {
    return this.next >= this.painters.length;
  }

  /** Paint tiles until `budgetMs` is spent; returns true when something was painted. */
  step(budgetMs = 8): boolean {
    if (this.done) return false;
    const t0 = performance.now();
    do {
      paintTile(this.data, this.next, this.painters[this.next]);
      this.next++;
    } while (!this.done && performance.now() - t0 < budgetMs);
    this.ms += performance.now() - t0;
    return true;
  }
}
