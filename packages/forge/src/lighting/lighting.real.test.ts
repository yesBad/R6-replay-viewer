/**
 * Real-install lighting extraction (R6_REAL=1): lights and GI volumes per map, GI decode statistics and
 * a probe-placement check (floor heights seen by the coarse exterior volume and by the fine interior
 * volumes agree only when the grid frame is right). Writes a summary to %TEMP%\r6-e2e\38-test.
 * Unit 47: the map environment (sun, tone curve, grading LUT) per corpus map.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MapGiVolume, MapLighting } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { halfToFloat } from './bc6h';
import { readMapLighting } from './extract';
import { IrradianceReader } from './sky';

const env = testEnv();

const MAPS: [string, string][] = [
  ['outback', '441825219764'],
  ['villa', '409325881472'],
  ['clubhouse', '407193663917'],
  ['border', '407987100456'],
  ['oregon', '434715462383'],
  ['chalet', '407558616688'],
  ['kafe', '413845419788'],
];

interface Probe {
  w: [number, number, number];
  /** Distance (m) to the nearest surface straight down (−Z), from the distance atlas. */
  down: number;
}

/** Active probes of a volume with world positions and their downward mean ray distance. */
function probes(bin: Uint8Array, v: MapGiVolume): Probe[] {
  const d = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const [nx, ny, nz] = v.counts;
  const D = v.distance.probeTexels;
  const out: Probe[] = [];
  for (let k = 0; k < nz; k++)
    for (let j = 0; j < ny; j++)
      for (let i = 0; i < nx; i++) {
        const idx = (k * ny + j) * nx + i;
        const po = v.probes.byteOffset + idx * 8;
        if (halfToFloat(d.getUint16(po + 6, true)) !== 0) continue;
        const off = [0, 1, 2].map((c) => halfToFloat(d.getUint16(po + c * 2, true)));
        const l = [i, j, k].map((q, a) => (q - (v.counts[a] - 1) / 2 + off[a]) * v.spacing[a]);
        const R = v.rotation;
        const w = [0, 1, 2].map(
          (r) => v.origin[r] + R[r * 3] * l[0] + R[r * 3 + 1] * l[1] + R[r * 3 + 2] * l[2],
        );
        // −Z is the tile corner (texel D−2, D−2 inside the border); stored value is half the distance
        const tx = i * D + D - 2;
        const ty = (k * ny + j) * D + D - 2;
        const down =
          2 * halfToFloat(d.getUint16(v.distance.byteOffset + (ty * v.distance.width + tx) * 4, true));
        out.push({ w: w as [number, number, number], down });
      }
  return out;
}

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real map lighting', () => {
  let forge: Forge;
  const summary: Record<string, unknown> = {};
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => {
    forge?.close();
    const dir = scratchDir('38-test');
    fs.writeFileSync(path.join(dir, 'lighting-summary.json'), JSON.stringify(summary, null, 1));
  });

  it.each(MAPS)(
    '%s: lights, GI volumes and decoded irradiance',
    async (name, worldId) => {
      if (forge.index.forgeIndexOf(`${name}.forge`) < -1) return; // keeps the signature uniform
      const t0 = performance.now();
      const b = await readMapLighting(forge, worldId);
      const ms = Math.round(performance.now() - t0);
      const L: MapLighting = b.lighting;
      const bin = b.files[0]?.chunks[0] ?? new Uint8Array(0);
      const realtime = L.lights.filter((l) => !l.bakeOnly);
      const byType = { point: 0, spot: 0 };
      for (const l of realtime) byType[l.type]++;
      const probesTotal = L.gi.reduce((s, v) => s + v.counts[0] * v.counts[1] * v.counts[2], 0);
      const active = L.gi.reduce((s, v) => s + (v.stats?.active ?? 0), 0);
      // decode a sample of irradiance texels per volume: finite, non-negative HDR values
      let texels = 0;
      let maxE = 0;
      let sumE = 0;
      for (const v of L.gi) {
        const r = new IrradianceReader(bin, v);
        const n = v.counts[0] * v.counts[1] * v.counts[2];
        for (let p = 0; p < n; p += Math.max(1, Math.floor(n / 64)))
          for (const dir of [
            [0, 0, 1],
            [0, 0, -1],
            [1, 0, 0],
          ]) {
            const e = r.irradiance(p, dir);
            for (const x of e) {
              expect(Number.isFinite(x) && x >= 0).toBe(true);
              maxE = Math.max(maxE, x);
              sumE += x;
            }
            texels++;
          }
      }
      const row = {
        worldId,
        ms,
        lights: L.lights.length,
        realtime: realtime.length,
        bakeOnly: L.lights.length - realtime.length,
        ...byType,
        withClip: realtime.filter((l) => l.clip).length,
        lumens: quantiles(realtime.map((l) => l.lumens)),
        range: quantiles(realtime.map((l) => l.range)),
        giVolumes: L.gi.length,
        spacings: [...new Set(L.gi.map((v) => v.spacing[0]))].sort((a, c) => a - c),
        probes: probesTotal,
        activeProbes: active,
        binMB: Math.round(bin.length / 1e5) / 10,
        irradiance: { texels, mean: sumE / Math.max(1, texels * 3), max: maxE },
        sky: L.sky && {
          sunAzimuthDeg: Math.round((L.sky.sunAzimuth * 180) / Math.PI),
          asymmetry: Math.round(L.sky.asymmetry * 100) / 100,
          up: L.sky.up,
          down: L.sky.down,
        },
        notes: L.notes,
      };
      summary[name] = row;
      console.log(`[38] ${name}`, JSON.stringify(row));
      expect(realtime.length).toBeGreaterThan(20);
      expect(L.gi.length).toBeGreaterThan(0);
      expect(active / probesTotal).toBeGreaterThan(0.5);
      expect(maxE).toBeGreaterThan(0);
      for (const l of realtime) {
        expect(l.range).toBeGreaterThan(0);
        if (l.type === 'spot') expect(Math.hypot(...(l.dir ?? [0, 0, 0]))).toBeCloseTo(1, 3);
      }
    },
    300_000,
  );

  it('places probes where coarse and fine volumes agree on floor heights (Outback)', async () => {
    const b = await readMapLighting(forge, '441825219764');
    const bin = b.files[0].chunks[0];
    const coarse = b.lighting.gi
      .filter((v) => v.spacing[0] >= 3.9)
      .sort((a, c) => c.counts[2] - a.counts[2])[0];
    const fine = b.lighting.gi.filter((v) => v.spacing[0] <= 1.01).flatMap((v) => probes(bin, v));
    let pairs = 0;
    let close = 0;
    for (const p of probes(bin, coarse)) {
      if (p.down > 3.5) continue;
      for (const q of fine) {
        if (Math.abs(q.w[0] - p.w[0]) > 0.35 || Math.abs(q.w[1] - p.w[1]) > 0.35 || q.down > 1) continue;
        if (Math.abs(q.w[2] - p.w[2]) > 1.2) continue;
        pairs++;
        if (Math.abs(p.w[2] - p.down - (q.w[2] - q.down)) < 0.3) close++;
      }
    }
    summary.floorCheck = { pairs, within30cm: close };
    console.log(`[38] floor check: ${close}/${pairs} coarse/fine floor heights within 0.3 m`);
    expect(pairs).toBeGreaterThan(100);
    expect(close / pairs).toBeGreaterThan(0.6);
  }, 300_000);
});

/** Unit 47: what each corpus map's environment settings hold (docs/research/lighting.md § Environment). */
const ENV: Record<string, { elevationDeg: number; lut: boolean; hableA: number; azimuthDeg?: number }> = {
  outback: { elevationDeg: 50, lut: true, hableA: 0.002, azimuthDeg: 37.1145 },
  villa: { elevationDeg: 4, lut: true, hableA: 0.002 },
  clubhouse: { elevationDeg: 45, lut: false, hableA: 0.22 },
  border: { elevationDeg: 4, lut: false, hableA: 0.002 },
  oregon: { elevationDeg: Number.NaN, lut: true, hableA: 0.002 },
  chalet: { elevationDeg: 15, lut: true, hableA: 0.22 },
  kafe: { elevationDeg: 1.2, lut: true, hableA: 0.22 },
};

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real map environment (unit 47)', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it.each(MAPS)(
    '%s: sun, tone curve and LUT from the map settings',
    async (name, worldId) => {
      const want = ENV[name];
      const b = await readMapLighting(forge, worldId);
      const e = b.lighting.environment;
      expect(e).toBeDefined();
      if (!e) return;
      const s = e.sun;
      expect(s).toBeDefined();
      if (!s) return;
      expect(Math.hypot(...s.direction)).toBeCloseTo(1, 5);
      if (Number.isFinite(want.elevationDeg)) expect(s.elevationDeg).toBeCloseTo(want.elevationDeg, 3);
      if (want.azimuthDeg !== undefined) expect(s.azimuthDeg).toBeCloseTo(want.azimuthDeg, 3);
      // the data sun and unit 38's GI estimate point the same way (Outback is the worst: 29°)
      const sky = b.lighting.sky;
      const replayAz = Math.atan2(s.direction[1], s.direction[0]);
      const off = sky ? Math.abs(((replayAz - sky.sunAzimuth + 3 * Math.PI) % (2 * Math.PI)) - Math.PI) : 0;
      expect((off * 180) / Math.PI).toBeLessThan(35);
      expect(e.tone?.type).toBe(6);
      expect(e.tone?.hable.a).toBeCloseTo(want.hableA, 6);
      expect(e.tone?.hable.w).toBe(100);
      expect(!!e.lut).toBe(want.lut);
      if (e.lut) {
        const bin = b.files[0].chunks[0];
        const v = e.lut.data;
        expect(v.byteLength).toBe(256 * 16 * 4);
        const lut = bin.subarray(v.byteOffset, v.byteOffset + v.byteLength);
        // the grey diagonal rises (a grade, not a remap)
        let prev = -1;
        for (let i = 0; i < 16; i++) {
          const o = (i * 256 + i * 16 + i) * 4;
          const y = 0.2126 * lut[o] + 0.7152 * lut[o + 1] + 0.0722 * lut[o + 2];
          expect(y).toBeGreaterThan(prev);
          prev = y;
        }
      }
      console.log(
        `[47] ${name} sun az ${s.azimuthDeg} el ${s.elevationDeg} colour ${s.color.map((c) => c.toFixed(3))}` +
          ` (GI estimate off by ${((off * 180) / Math.PI).toFixed(1)}°) tone ${Object.values(e.tone?.hable ?? {})}` +
          ` lut ${e.lut?.uid ?? '-'}`,
      );
    },
    300_000,
  );
});

function quantiles(xs: number[]): [number, number, number] | undefined {
  if (!xs.length) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const q = (f: number) => Math.round(s[Math.floor(f * (s.length - 1))] * 100) / 100;
  return [q(0), q(0.5), q(1)];
}
