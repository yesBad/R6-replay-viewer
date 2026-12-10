/**
 * Unit 134: hole edge logic (the shader evaluates the same bands): outline depth and bias, the exposed layer
 * order, the soot falloff, which hits leave soot, which blast a surface shows, and the surface classes.
 */
import { describe, expect, it } from 'vitest';
import {
  blastDisc,
  glslFloat,
  glslVec3,
  gOfRadius,
  holeScorch,
  JAG,
  jagAmplitude,
  jagChunk,
  jagOffset,
  RIM,
  rimLayers,
  SURFACE_CLASS,
  scorchAt,
  scorchReach,
  surfaceClass,
  woodness,
} from './edges';
import type { HoleRec } from './fold';
import { bandFor, surfaceFrame, texelFor } from './holes';

// a 3 m × 2.6 m drywall face (2 cm) in the XZ plane, facing −Y
const wall = surfaceFrame(
  { min: [0, -0.01, 0], max: [3, 0.01, 2.6] },
  { center: [1.5, 0, 1.3], normal: [0, -1, 0], size: [3, 2.6], thickness: 0.02 },
);
const band = bandFor(wall, texelFor(wall));

describe('jagged outline', () => {
  it('chunks grow with the hole and stay inside the atlas band', () => {
    const bullet = gOfRadius(0.011);
    const breach = gOfRadius(0.5);
    expect(breach).toBe(1);
    expect(jagAmplitude(bullet, band)).toBeLessThan(0.005);
    expect(jagAmplitude(breach, band)).toBeGreaterThan(0.04);
    expect(jagChunk(breach, band)).toBeGreaterThan(3 * jagChunk(bullet, band));
    // a 2 m blast widens its surface's band: bigger, deeper chunks than a charge's
    const wide = bandFor(wall, texelFor(wall), 2.3);
    expect(wide).toBeGreaterThan(0.3);
    expect(jagAmplitude(1, wide)).toBeGreaterThan(2 * jagAmplitude(1, band));
    expect(jagChunk(1, wide)).toBeGreaterThan(jagChunk(1, band));
    expect(bandFor(wall, texelFor(wall), 0.011)).toBe(band);
    // the signed distance saturates at ±band: the outline never asks for more than the atlas holds
    for (const b of [0.02, 0.06, 0.2, 0.4]) expect(jagAmplitude(1, b)).toBeLessThanOrEqual(JAG.bandShare * b);
  });

  it('shards reach into the hole; the wall is bitten at most a third as deep', () => {
    const a = jagAmplitude(1, band);
    expect(jagOffset(1, 1, band)).toBeCloseTo(a, 9);
    expect(jagOffset(0, 1, band)).toBeCloseTo(-JAG.outward * a, 9);
    expect(jagOffset(2, 1, band)).toBeCloseTo(a, 9); // clamped noise
    // monotonic in the noise
    let prev = Number.NEGATIVE_INFINITY;
    for (let t = 0; t <= 1; t += 0.1) {
      const o = jagOffset(t, 0.5, band);
      expect(o).toBeGreaterThanOrEqual(prev);
      prev = o;
    }
  });
});

describe('exposed layers', () => {
  it('core at the cut, then the torn face, then the halo, then the plain face', () => {
    for (const g of [gOfRadius(0.011), gOfRadius(0.433), 1]) {
      const at = (d: number) => rimLayers(d, g, band);
      expect(at(0).core).toBe(1);
      const wc = (RIM.coreMin + (RIM.coreMax - RIM.coreMin) * g) * (0.35 + 1.3 * 0.5);
      const wp = wc + RIM.paperMin + (RIM.paperMax - RIM.paperMin) * g;
      // between the core and the paper's outer edge: paper dominates
      const mid = at((wc + wp) / 2);
      expect(mid.core).toBe(0);
      expect(mid.paper).toBeGreaterThan(0.5);
      // past the paper: only the halo, fading out by the band
      const out = at(wp + 0.002);
      expect(out.paper).toBe(0);
      expect(out.halo).toBeGreaterThan(0);
      expect(out.halo).toBeLessThan(1);
      const far = at(band + 0.001);
      expect(far).toEqual({ core: 0, paper: 0, halo: 0 });
    }
  });

  it('bigger holes expose wider bands; the width varies along the rim', () => {
    const d = 0.01;
    expect(rimLayers(d, 1, band).core).toBeGreaterThan(rimLayers(d, 0.02, band).core);
    expect(rimLayers(0.008, 0.5, band, 1).core).toBeGreaterThan(rimLayers(0.008, 0.5, band, 0).core);
  });
});

describe('scorch', () => {
  it('blasts leave soot, bullets / melee / the hammer do not', () => {
    expect(holeScorch('explosion')).toBe(1);
    expect(holeScorch('breach')).toBe(1);
    expect(holeScorch('bullet')).toBe(0);
    expect(holeScorch('shotgun')).toBe(0);
    expect(holeScorch('melee')).toBe(0);
    expect(holeScorch(undefined)).toBe(0);
    // by the damage resource (@r6/game-data): breach charge, Sledge's hammer, Maverick's torch, a frag
    expect(holeScorch('breach', BigInt('0x3922eba95e').toString())).toBe(1);
    expect(holeScorch('breach', BigInt('0x7f1a5c286').toString())).toBe(0);
    expect(holeScorch('breach', BigInt('0x2418efe317').toString())).toBe(0.5);
    expect(holeScorch('explosion', BigInt('0x5c9f2f26cd').toString())).toBe(1);
    // a resource the table does not know falls back to the cause
    expect(holeScorch('breach', '1')).toBe(1);
  });

  it('soot is full at the hole edge and gone past the reach', () => {
    const disc: [number, number, number, number] = [1, 1, 0.5, 1];
    expect(scorchAt(disc, 0.5)).toBe(1);
    expect(scorchAt(disc, 0.3)).toBe(1); // inside (cut away anyway)
    const reach = scorchReach(0.5);
    expect(reach).toBeCloseTo(0.37, 9);
    expect(scorchAt(disc, 0.5 + reach * 0.5)).toBeGreaterThan(0);
    expect(scorchAt(disc, 0.5 + reach * 1.5)).toBe(0);
    expect(scorchAt([1, 1, 0.5, 0.5], 0.5)).toBe(0.5);
    // the reach is capped for huge blasts
    expect(scorchReach(3)).toBe(scorchReach(1));
  });

  it('a surface shows its strongest blast, the earliest on a tie, in its own coordinates', () => {
    const h = (t: number, x: number, radius: number, scorch?: number): HoleRec => ({
      t,
      pos: [x, 0, 1],
      radius,
      ...(scorch ? { scorch } : {}),
    });
    expect(blastDisc([h(1, 1, 0.01), h(2, 1, 0.433)], wall)).toBeNull();
    const d = blastDisc([h(1, 0.5, 0.5, 1), h(2, 2.5, 0.7, 1), h(3, 1, 0.01)], wall);
    expect(d).not.toBeNull();
    const [s, t, r, k] = d as number[];
    expect(r).toBe(0.7);
    expect(k).toBe(1);
    // u runs along the wall: s grows with x from the frame origin
    const d0 = blastDisc([h(1, 0.5, 0.7, 1)], wall) as number[];
    expect(Math.abs(s - d0[0])).toBeCloseTo(2, 6);
    expect(t).toBeCloseTo(d0[1], 6);
    // tie: the earlier one, whatever the order in the list
    const a = blastDisc([h(5, 2.5, 0.5, 1), h(4, 0.5, 0.5, 1)], wall) as number[];
    expect(a[0]).toBeCloseTo(d0[0], 6);
    // a torch hole (0.5) of the same radius loses to a charge
    const torch = blastDisc([h(1, 0.5, 0.5, 0.5), h(2, 2.5, 0.5, 1)], wall) as number[];
    expect(torch[3]).toBe(1);
  });
});

describe('surface classes and GLSL literals', () => {
  it('floors and hatches splinter, ceilings and walls follow their own rules', () => {
    expect(surfaceClass('floor', { n: [0, 0, 1] })).toBe(SURFACE_CLASS.floor);
    expect(surfaceClass('hatch', { n: [0, 0, 1] })).toBe(SURFACE_CLASS.floor);
    expect(surfaceClass('floor', { n: [0, 0, -1] })).toBe(SURFACE_CLASS.ceiling);
    expect(surfaceClass('wall', wall)).toBe(SURFACE_CLASS.wall);
    expect(surfaceClass('prop', wall)).toBe(SURFACE_CLASS.wall);
  });

  it('wood-coloured wall faces splinter, paint and wallpaper show gypsum', () => {
    const lin = (c: number) => (c / 255) ** 2.2;
    const srgb = (r: number, g: number, b: number) => [lin(r), lin(g), lin(b)];
    expect(woodness(srgb(150, 100, 60))).toBe(1); // stained wood
    expect(woodness(srgb(210, 170, 120))).toBeGreaterThan(0.3); // pine
    expect(woodness(srgb(220, 200, 170))).toBe(0); // beige paint
    expect(woodness(srgb(200, 170, 130))).toBeLessThan(0.1); // tan wallpaper
    expect(woodness(srgb(200, 200, 205))).toBe(0); // grey
    expect(woodness(srgb(60, 90, 160))).toBe(0); // blue
  });

  it('formats floats for GLSL', () => {
    expect(glslFloat(1)).toBe('1.0');
    expect(glslFloat(0.25)).toBe('0.25');
    expect(glslFloat(1e-7)).toBe('1e-7');
    expect(glslVec3([0.5, 1, 0])).toBe('vec3( 0.5, 1.0, 0.0 )');
  });
});
