/**
 * Unit 38 renderer-side lighting: GI atlas packing / resampling, CPU probe summaries, the light pool,
 * the sun estimate and the shader hook (no GL: textures are only constructed, programs not compiled).
 */
import type { MapGiVolume, MapLight } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { sunFromSky } from './lighting';
import { CLUSTER_LAYOUT } from './lightingClusters';
import { buildGiGpu, cpuVolumes, octResampler, packTiles, sampleSummary } from './lightingData';
import { LightPool } from './lightingPool';
import { applyLightingHook, lightingUniforms, patchLightingShader } from './lightingShader';

const toHalf = THREE.DataUtils.toHalfFloat;
const fromHalf = THREE.DataUtils.fromHalfFloat;

/** 2×2×1 volume, spacing 1, identity frame; bin = irr (256) | dist 16² RG16F (4096) | probes (32) | summary (96). */
function volume(): { v: MapGiVolume; bin: Uint8Array } {
  const bin = new Uint8Array(4480);
  const u16 = new Uint16Array(bin.buffer);
  for (let i = 256 / 2; i < 4352 / 2; i++) u16[i] = toHalf(2); // distance: constant
  // probes: zero offset, active (w = 0) — already zero
  // summary: probe i → up = i + 1, down = 0.5, side = 0.25
  for (let p = 0; p < 4; p++) {
    const o = 4384 / 2 + p * 12;
    for (let c = 0; c < 3; c++) {
      u16[o + c] = toHalf(p + 1);
      u16[o + 4 + c] = toHalf(0.5);
      u16[o + 8 + c] = toHalf(0.25);
    }
  }
  const v: MapGiVolume = {
    uid: '1',
    blob: '2',
    counts: [2, 2, 1],
    spacing: [1, 1, 1],
    origin: [0, 0, 0],
    rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    irradiance: {
      buffer: 0,
      byteOffset: 0,
      byteLength: 256,
      format: 'bc6h-uf16',
      width: 16,
      height: 16,
      probeTexels: 8,
    },
    distance: {
      buffer: 0,
      byteOffset: 256,
      byteLength: 4096,
      format: 'rg16f',
      width: 32,
      height: 32,
      probeTexels: 16,
    },
    probes: { buffer: 0, byteOffset: 4352, byteLength: 32, format: 'rgba16f', width: 2, height: 2 },
    params: { irradianceGamma: 5, normalBias: 0.025, viewBias: 0.1 },
    summary: { buffer: 0, byteOffset: 4384, byteLength: 96, format: 'rgba16f', texelsPerProbe: 3 },
  };
  return { v, bin };
}

describe('GI atlas', () => {
  it('shelf-packs tiles without overlap inside the strip', () => {
    const rects = [
      { w: 3, h: 2 },
      { w: 2, h: 5 },
      { w: 4, h: 1 },
      { w: 1, h: 1 },
    ];
    const { at, height } = packTiles(rects, 6);
    const cells = new Set<string>();
    rects.forEach((r, i) => {
      const [x0, y0] = at[i];
      expect(x0 + r.w).toBeLessThanOrEqual(6);
      expect(y0 + r.h).toBeLessThanOrEqual(height);
      for (let y = y0; y < y0 + r.h; y++)
        for (let x = x0; x < x0 + r.w; x++) {
          expect(cells.has(`${x},${y}`)).toBe(false);
          cells.add(`${x},${y}`);
        }
    });
    expect(() => packTiles([{ w: 7, h: 1 }], 6)).toThrow(/wider/);
  });

  it('resamples a 16² distance tile to 8² with RTXGI borders', () => {
    const src = new Uint16Array(16 * 16 * 2);
    // interior value = x + 100 y (channel 0), constant 3 in channel 1
    for (let y = 1; y < 15; y++)
      for (let x = 1; x < 15; x++) {
        src[(y * 16 + x) * 2] = toHalf(x + 100 * y);
        src[(y * 16 + x) * 2 + 1] = toHalf(3);
      }
    const dst = new Uint16Array(8 * 8 * 2);
    octResampler(16, 8)(src, 0, 16, dst, 0, 8);
    const at = (x: number, y: number, c = 0) => fromHalf(dst[(y * 8 + x) * 2 + c]);
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) expect(at(x, y, 1)).toBeCloseTo(3, 3);
    // interior samples stay inside the source interior range, monotonic along x / y near the centre
    expect(at(3, 3)).toBeGreaterThan(at(2, 3));
    expect(at(3, 4)).toBeGreaterThan(at(3, 3));
    // borders mirror the opposite interior edge; corners copy the diagonal interior corner
    for (let i = 1; i < 7; i++) {
      expect(at(i, 0)).toBe(at(7 - i, 1));
      expect(at(0, i)).toBe(at(1, 7 - i));
    }
    expect(at(0, 0)).toBe(at(6, 6));
    expect(at(7, 7)).toBe(at(1, 1));
  });

  it('builds atlases: block copy, resampled distance, inactive empty tiles, volume table', () => {
    const { v, bin } = volume();
    const g = buildGiGpu([v], bin, { distTexels: 8, maxTextureSize: 4096, bptc: true });
    expect(g.count).toBe(1);
    expect(g.distTexels).toBe(8);
    const [w, h] = g.irrSize;
    expect(w % 8).toBe(0);
    expect(g.distSize).toEqual([(w / 8) * 8, (h / 8) * 8]);
    const dist = g.dist?.image.data as Uint16Array;
    // the volume's two tile rows × two tile columns are all 2.0
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) expect(fromHalf(dist[(y * g.distSize[0] + x) * 2])).toBe(2);
    const probe = g.probe.image.data as Uint16Array;
    const tilesW = w / 8;
    expect(fromHalf(probe[3])).toBe(0); // probe (0,0) active
    if (tilesW > 2) expect(fromHalf(probe[2 * 4 + 3])).toBe(1); // empty tile → inactive
    const vol = g.vol.image.data as Float32Array;
    expect([...vol.slice(0, 4)]).toEqual([0, 0, 0, 5]); // origin + gamma
    expect([...vol.slice(16, 19)]).toEqual([2, 2, 1]); // counts
    expect(vol[19]).toBeCloseTo(0.025, 6); // + the volume's normal bias (unit 70)
    expect(vol[23]).toBeCloseTo(0.1, 6); // row 5 w: the volume's view bias
    g.dispose();
  });

  it('samples probe summaries trilinearly in the volume and nothing outside it', () => {
    const { v, bin } = volume();
    const cpu = cpuVolumes([v], bin);
    expect(sampleSummary(cpu, [-0.5, -0.5, 0])?.up[0]).toBeCloseTo(1, 3);
    expect(sampleSummary(cpu, [0.5, 0.5, 0])?.up[0]).toBeCloseTo(4, 3);
    const mid = sampleSummary(cpu, [0, 0, 0]);
    expect(mid?.up[1]).toBeCloseTo(2.5, 3);
    expect(mid?.down[2]).toBeCloseTo(0.5, 3);
    expect(mid?.side[0]).toBeCloseTo(0.25, 3);
    expect(sampleSummary(cpu, [5, 0, 0])).toBeNull();
  });
});

describe('light pool', () => {
  const light = (uid: string, pos: [number, number, number], extra: Partial<MapLight> = {}): MapLight => ({
    uid,
    type: 'point',
    pos,
    color: [1, 0.5, 0.25],
    lumens: 800,
    range: 6,
    sourceRadius: 0.1,
    ...extra,
  });

  it('lists the lights in view, strongest first, in view space, with clip boxes and cones', () => {
    const world = new THREE.Group();
    world.updateMatrixWorld();
    const cam = new THREE.PerspectiveCamera(70, 1, 0.1, 500); // at the origin looking down −Z
    cam.updateMatrixWorld();
    const pool = new LightPool();
    pool.setLights([
      light('near', [0, 0, -5], { clip: { min: [-1, -1, -6], max: [1, 1, -4] } }),
      light('far', [0, 0, -60]),
      light('behind', [0, 0, 10], { range: 2 }),
      light('spot', [2, 0, -8], { type: 'spot', dir: [0, 0, -1], innerCone: 0.3, outerCone: 0.6 }),
    ]);
    pool.update(cam, world, [0, 0, 0], 2, 1);
    const u = lightingUniforms;
    // unit 65: every light in view is listed (the per-cluster cap is 2), strongest first
    expect(pool.stats).toMatchObject({ total: 4, candidates: 3, active: 3, perCluster: 2 });
    expect(u.r6LightCount.value).toBe(3);
    expect(pool.inspect().map((l) => l.uid)).toEqual(['near', 'spot', 'far']);
    const tex = u.r6LightTex.value;
    if (!tex) throw new Error('no light texture');
    const d = tex.image.data as Float32Array;
    const rec = (i: number, k: number) => {
      const o = (CLUSTER_LAYOUT.lightBase + i * CLUSTER_LAYOUT.lightTexels + k) * 4;
      return Array.from(d.slice(o, o + 4));
    };
    expect(rec(0, 0)).toEqual([0, 0, -5, 6]);
    expect(rec(0, 2)[3]).toBe(-2); // point light
    expect(rec(0, 3).slice(0, 3)).toEqual([-1, -1, -6]);
    // unit-luminance colour × Φ/4π × first-frame fade; source radius clamped to the near-field minimum
    const c0 = rec(0, 1);
    expect(c0[3]).toBeCloseTo(0.3, 5);
    expect(0.2126 * c0[0] + 0.7152 * c0[1] + 0.0722 * c0[2]).toBeGreaterThan(0);
    const s = rec(1, 2);
    expect(s[3]).toBeCloseTo(Math.cos(0.6), 5);
    expect(s[2]).toBeCloseTo(-1, 5);
    expect(rec(1, 3)[0]).toBeLessThan(-1e5); // no clip box → unbounded
    pool.update(cam, world, [0, 0, 0], 0, 1);
    expect(u.r6LightCount.value).toBe(0);
  });

  it('estimates lamp illuminance from lights whose range and clip box hold the camera', () => {
    const pool = new LightPool();
    pool.setLights([
      light('room', [0, 0, 2], { clip: { min: [-3, -3, -1], max: [3, 3, 3] } }),
      light('next room', [5, 0, 2], { clip: { min: [4, -3, -1], max: [10, 3, 3] } }),
      light('out of range', [0, 0, 20], { range: 4 }),
    ]);
    // only 'room': I = 800 · lum(colour) / 4π (stored colour, unit 47) at ≥ 2 m (d = 2 here), range
    // window (1 − (2/6)⁴)²
    const w = 1 - (2 / 6) ** 4;
    const L = 0.2126 + 0.7152 * 0.5 + 0.0722 * 0.25;
    expect(pool.lampIlluminance([0, 0, 0])).toBeCloseTo((((800 * L) / (4 * Math.PI)) * w * w) / 4, 5);
    expect(pool.lampIlluminance([0, 0, -20])).toBe(0);
  });
});

describe('sun estimate', () => {
  it('reads azimuth from the sky and lowers the sun for red skies', () => {
    const clear = sunFromSky({
      sunAzimuth: 1.2,
      asymmetry: 4,
      up: [0.04, 0.05, 0.065],
      down: [0.01, 0.01, 0.01],
      volume: 'x',
    });
    expect(clear.azimuth).toBe(1.2);
    expect((clear.elevation * 180) / Math.PI).toBeCloseTo(50, 5);
    expect(clear.sunE).toBeGreaterThan(0.05 * 4);
    const dusk = sunFromSky({
      sunAzimuth: 0,
      asymmetry: 3,
      up: [0.09, 0.03, 0.02],
      down: [0.01, 0.01, 0.01],
      volume: 'x',
    });
    expect((dusk.elevation * 180) / Math.PI).toBeLessThan(25);
    expect(dusk.sunColor.r).toBeGreaterThan(dusk.sunColor.b);
    const overcast = sunFromSky({
      sunAzimuth: 0,
      asymmetry: 1.05,
      up: [0.05, 0.05, 0.05],
      down: [0.01, 0.01, 0.01],
      volume: 'x',
    });
    expect(overcast.sunE).toBeLessThan(clear.sunE);
  });
});

describe('shader hook', () => {
  it('patches standard programs once and leaves other materials alone', () => {
    const shader = {
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    expect(patchLightingShader(shader)).toBe(true);
    const fs1 = shader.fragmentShader;
    expect(fs1).toContain('#define R6_LIGHTING');
    expect(fs1).toContain('r6SampleGI(');
    expect(fs1.indexOf('r6SampleGI( r6Pos')).toBeGreaterThan(fs1.indexOf('#include <lights_fragment_maps>'));
    expect(shader.uniforms.r6GiIrr).toBe(lightingUniforms.r6GiIrr);
    expect(patchLightingShader(shader)).toBe(true);
    expect(shader.fragmentShader).toBe(fs1);
    expect(applyLightingHook(new THREE.MeshBasicMaterial())).toBe(false);
    const m = new THREE.MeshStandardMaterial();
    const key0 = m.customProgramCacheKey();
    expect(applyLightingHook(m)).toBe(true);
    expect(applyLightingHook(m)).toBe(true);
    expect(m.customProgramCacheKey()).not.toBe(key0);
    expect(m.customProgramCacheKey()).toContain('r6lit');
  });
});
