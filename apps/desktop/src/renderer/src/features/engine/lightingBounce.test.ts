/**
 * Unit 60: the sun bounce's CPU side (atlas rectangles, slices, the relit volume table), the probe ray
 * length read from the distance atlas, and the RSM / GI template hooks in the material shader (no GL).
 * Unit 62: the room fills' irradiance and their data-texture rows.
 */
import type { MapGiVolume } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  BOUNCE_GAMMA,
  fillTable,
  MAX_FILLS,
  roomFills,
  sliceRects,
  tableWithGamma,
  volumeRects,
} from './lightingBounce';
import { buildGiGpu, maxRayDistance } from './lightingData';
import {
  GI_COMMON,
  giFunctions,
  lightingUniforms,
  MAX_GI_VOLUMES,
  patchLightingShader,
} from './lightingShader';

const toHalf = THREE.DataUtils.toHalfFloat;

/** counts nx × ny × nz, spacing s; irradiance 8² BC6H tiles, distance 16² RG16F tiles holding `dist(texel)`. */
function volume(
  counts: [number, number, number],
  s: number,
  dist: (i: number) => number,
): { v: MapGiVolume; bin: Uint8Array } {
  const [nx, ny, nz] = counts;
  const irrW = nx * 8;
  const irrH = ny * nz * 8;
  const irrBytes = (irrW / 4) * (irrH / 4) * 16;
  const distW = nx * 16;
  const distH = ny * nz * 16;
  const distBytes = distW * distH * 4;
  const probeBytes = nx * ny * nz * 8;
  const bin = new Uint8Array(irrBytes + distBytes + probeBytes);
  const u16 = new Uint16Array(bin.buffer);
  for (let i = 0; i < distW * distH; i++) u16[irrBytes / 2 + i * 2] = dist(i);
  const v: MapGiVolume = {
    uid: '1',
    blob: '2',
    counts,
    spacing: [s, s, s],
    origin: [0, 0, 0],
    rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    irradiance: {
      buffer: 0,
      byteOffset: 0,
      byteLength: irrBytes,
      format: 'bc6h-uf16',
      width: irrW,
      height: irrH,
      probeTexels: 8,
    },
    distance: {
      buffer: 0,
      byteOffset: irrBytes,
      byteLength: distBytes,
      format: 'rg16f',
      width: distW,
      height: distH,
      probeTexels: 16,
    },
    probes: {
      buffer: 0,
      byteOffset: irrBytes + distBytes,
      byteLength: probeBytes,
      format: 'rgba16f',
      width: nx,
      height: ny * nz,
    },
    params: { irradianceGamma: 5, normalBias: 0.025, viewBias: 0.1 },
  };
  return { v, bin };
}

describe('probe ray length', () => {
  it('is twice the largest stored half distance, skipping Inf / NaN', () => {
    const cap = (1.5 * Math.sqrt(3) * 4) / 2;
    const { v, bin } = volume([2, 2, 2], 4, (i) =>
      i === 7 ? 0x7c00 : i === 9 ? 0x7e00 : i % 3 === 0 ? toHalf(cap) : toHalf(1.25),
    );
    const dv = new DataView(bin.buffer);
    // half precision of 5.196 / 2
    expect(maxRayDistance(v, dv)).toBeCloseTo(10.39, 1);
  });

  it('falls back to 1.5 · √3 · spacing without distances', () => {
    const { v, bin } = volume([2, 2, 1], 1, () => 0);
    expect(maxRayDistance(v, new DataView(bin.buffer))).toBeCloseTo(1.5 * Math.sqrt(3), 6);
  });

  it('lands in the GPU volume table (row 5 z)', () => {
    const { v, bin } = volume([2, 2, 1], 1, () => toHalf(1.299));
    const g = buildGiGpu([v], bin, { distTexels: 8, maxTextureSize: 4096, bptc: true });
    const t = g.vol.image.data as Float32Array;
    expect(t[22]).toBeCloseTo(2.598, 2);
    g.dispose();
  });
});

describe('sun bounce tables', () => {
  /** The table rows the bounce reads: counts (row 4) and tile origin (row 5). */
  function table(vols: { counts: [number, number, number]; at: [number, number]; gamma: number }[]) {
    const t = new Float32Array(6 * MAX_GI_VOLUMES * 4);
    vols.forEach((v, i) => {
      const r = i * 24;
      t[r + 3] = v.gamma;
      t.set([...v.counts, 0.25], r + 16);
      t.set([...v.at, 2.598, 0], r + 20);
    });
    return t;
  }

  it('reads each volume rectangle in tiles', () => {
    const t = table([
      { counts: [3, 2, 2], at: [0, 0], gamma: 5 },
      { counts: [4, 1, 3], at: [3, 1], gamma: 5 },
    ]);
    expect(volumeRects(t, 2)).toEqual([
      { vol: 0, x: 0, y: 0, w: 3, h: 4 },
      { vol: 1, x: 3, y: 1, w: 4, h: 3 },
    ]);
  });

  it('cuts tile rows into slices and clips the rectangles to them', () => {
    const rects = [
      { vol: 0, x: 0, y: 0, w: 3, h: 4 },
      { vol: 1, x: 3, y: 1, w: 4, h: 3 },
    ];
    const s = sliceRects(rects, 5, 2);
    expect(s.map((x) => [x.y0, x.y1])).toEqual([
      [0, 2],
      [2, 4],
    ]); // row 4 is empty: no slice
    expect(s[0].rects).toEqual([
      { vol: 0, x: 0, y: 0, w: 3, h: 2 },
      { vol: 1, x: 3, y: 1, w: 4, h: 1 },
    ]);
    expect(s[1].rects).toEqual([
      { vol: 0, x: 0, y: 2, w: 3, h: 2 },
      { vol: 1, x: 3, y: 2, w: 4, h: 2 },
    ]);
    // every tile of every volume lands in exactly one slice
    const covered = s.flatMap((x) => x.rects).reduce((n, r) => n + r.w * r.h, 0);
    expect(covered).toBe(3 * 4 + 4 * 3);
  });

  it('copies the table with the relit gamma and leaves the bake table alone', () => {
    const t = table([
      { counts: [1, 1, 1], at: [0, 0], gamma: 5 },
      { counts: [1, 1, 1], at: [1, 0], gamma: 5 },
    ]);
    const b = tableWithGamma(t, 2, BOUNCE_GAMMA);
    expect([b[3], b[27]]).toEqual([BOUNCE_GAMMA, BOUNCE_GAMMA]);
    expect([t[3], t[27]]).toEqual([5, 5]);
    expect([...b.slice(16, 24)]).toEqual([...t.slice(16, 24)]);
  });
});

describe('shader templates', () => {
  it('instantiates the GI sampling for another atlas without leftover tokens', () => {
    const b = giFunctions('r6GiIrrB', 'r6GiVolB', 'B');
    expect(b).toContain('r6SampleGIB(');
    expect(b).toContain('r6GiIrrB');
    expect(b).not.toMatch(/__\w+__/);
    expect(GI_COMMON).toContain('r6ProbeUV');
  });

  it('puts the RSM output ahead of the lights in hooked materials', () => {
    const shader = {
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    expect(patchLightingShader(shader)).toBe(true);
    const fs = shader.fragmentShader;
    expect(fs).toContain('uniform float r6RsmMode;');
    expect(fs.indexOf('r6RsmMode > 0.5')).toBeGreaterThan(0);
    expect(fs.indexOf('r6RsmMode > 0.5')).toBeLessThan(fs.indexOf('#include <lights_fragment_begin>'));
    expect(shader.uniforms.r6RsmMode).toBe(lightingUniforms.r6RsmMode);
    expect(lightingUniforms.r6RsmMode.value).toBe(0);
  });
});

describe('room fills (unit 62)', () => {
  // the Clubhouse garage fill (uid 407193678669) and a lamp
  const garage = {
    lumens: 603149.13,
    color: [1, 1, 1] as [number, number, number],
    clip: {
      min: [-63.032, 61.6, -0.498] as [number, number, number],
      max: [-51.053, 77.231, 8.953] as [number, number, number],
    },
    bakeOnly: true,
  };
  const lamp = { lumens: 1600, color: [1, 1, 1] as [number, number, number], clip: garage.clip };
  // Clubhouse at its minimum EV (1): log2 E = 1.35 − 3.70 + log2(0.75) + log2(5464) − 1
  const log2EMin = 1.35 - 3.7 + Math.log2(0.75) + Math.log2(5464) - 1;

  it('gives Φ / A × the lamp scale × 2^s / E_min', () => {
    const [f] = roomFills([garage, lamp], 1e-4, log2EMin, 1.35, 1);
    const area = 2 * (11.979 * 15.631 + 11.979 * 9.451 + 15.631 * 9.451);
    const want = ((603149.13 / area) * 1e-4 * 2 ** 1.35) / 2 ** log2EMin;
    expect(f.e[0]).toBeCloseTo(want, 9);
    // 673 lx at E = 401.9: 4.3e-4 GI units
    expect(f.e[1]).toBeGreaterThan(4.2e-4);
    expect(f.e[1]).toBeLessThan(4.4e-4);
    expect(f.min).toEqual(garage.clip.min);
  });

  it('skips lamps, boxless or flat fills, and returns none at gain 0 or without an exposure', () => {
    expect(roomFills([lamp], 1e-4, log2EMin, 1.35, 1)).toEqual([]);
    expect(roomFills([{ ...garage, clip: undefined }], 1e-4, log2EMin, 1.35, 1)).toEqual([]);
    const flat = {
      ...garage,
      clip: { min: garage.clip.min, max: [-51, 77, -0.498] as [number, number, number] },
    };
    expect(roomFills([flat], 1e-4, log2EMin, 1.35, 1)).toEqual([]);
    expect(roomFills([garage], 1e-4, log2EMin, 1.35, 0)).toEqual([]);
    expect(roomFills([garage], 1e-4, Number.NaN, 1.35, 1)).toEqual([]);
  });

  it('scales the stored colour and the gain, and caps the count', () => {
    const [a] = roomFills([garage], 1e-4, log2EMin, 1.35, 1);
    const [b] = roomFills([{ ...garage, color: [0.5, 0.25, 1] }], 1e-4, log2EMin, 1.35, 2);
    expect(b.e[0] / a.e[0]).toBeCloseTo(1, 9);
    expect(b.e[1] / a.e[1]).toBeCloseTo(0.5, 9);
    expect(b.e[2] / a.e[2]).toBeCloseTo(2, 9);
    expect(roomFills(new Array(MAX_FILLS + 5).fill(garage), 1e-4, log2EMin, 1.35, 1)).toHaveLength(MAX_FILLS);
  });

  it('packs three texels per fill', () => {
    const t = fillTable([{ min: [1, 2, 3], max: [4, 5, 6], e: [7, 8, 9] }]);
    expect([...t]).toEqual([1, 2, 3, 7, 4, 5, 6, 8, 9, 0, 0, 0]);
    expect(fillTable([])).toHaveLength(12);
  });
});
