/** Unit 47: the map's own sun and sky ambient, and lamp colours as the engine uses them. */
import type { MapEnvironment, MapLight } from '@r6/shared';
import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { LAMP_GI_PER_LUX, shIrradiance, sunDirection, sunFromEnvironment } from './lighting';
import { CLUSTER_LAYOUT } from './lightingClusters';
import { LightPool } from './lightingPool';
import { lightingUniforms } from './lightingShader';

const lum = (c: number[]) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

describe('map sun', () => {
  const env: MapEnvironment = {
    entity: '1',
    skySettings: '2',
    postSettings: '3',
    sun: {
      azimuthDeg: 37.1145,
      elevationDeg: 50,
      direction: sunDirection(((90 - 37.1145) * Math.PI) / 180, (50 * Math.PI) / 180),
      color: [0.17, 0.1368, 0.098],
    },
  };

  it('takes direction, colour and strength from the sky settings', () => {
    const s = sunFromEnvironment(env, {
      sunAzimuth: 1.43,
      asymmetry: 4.4,
      up: [0.04, 0.05, 0.06],
      down: [0.01, 0.01, 0.01],
      volume: '9',
    });
    expect(s?.source).toBe('data');
    expect(((s?.azimuth ?? 0) * 180) / Math.PI).toBeCloseTo(90 - 37.1145, 4);
    expect(((s?.elevation ?? 0) * 180) / Math.PI).toBeCloseTo(50, 4);
    expect(s?.sunE).toBeCloseTo(Math.PI * lum([0.17, 0.1368, 0.098]), 6); // SH convention: × π
    const c = s?.sunColor ?? new THREE.Color();
    expect(lum([c.r, c.g, c.b])).toBeCloseTo(1, 6);
    expect(c.r).toBeGreaterThan(c.b); // warm
    expect(s?.skyUp.b).toBeCloseTo(0.06, 6); // the probes' sky
  });

  it('falls back to the sky SH without probes; a black sun is no sunlight', () => {
    // L0 only: irradiance = π · L0 in every direction
    const sh = Array.from({ length: 27 }, () => 0);
    sh[3] = 0.01;
    sh[7] = 0.02;
    sh[11] = 0.03;
    const s = sunFromEnvironment({ ...env, skySH: sh });
    expect(s?.skyUp.r).toBeCloseTo(0.01 * Math.PI, 6);
    expect(shIrradiance(sh, [0, 0, -1])[2]).toBeCloseTo(0.03 * Math.PI, 6);
    // L1 z term brightens up and darkens down
    sh[2] = 0.005;
    expect(shIrradiance(sh, [0, 0, 1])[0]).toBeGreaterThan(shIrradiance(sh, [0, 0, -1])[0]);
    // a black sun is data (Calypso: sun on the horizon, night): no sunlight, not a GI estimate
    const night = sunFromEnvironment({ ...env, skySH: sh, sun: { ...env.sun!, color: [0, 0, 0] } });
    expect(night?.source).toBe('data');
    expect(night?.sunE).toBe(0);
    expect(night?.skyUp.r).toBeCloseTo((0.01 + 0.005) * Math.PI, 6); // L0 + the L1 z term set above
    expect(sunFromEnvironment({ ...env, sun: { ...env.sun!, color: [Number.NaN, 0, 0] } })).toBeUndefined();
    expect(sunFromEnvironment({ entity: '1', skySettings: '2', postSettings: '3' })).toBeUndefined();
  });
});

describe('lamp colours', () => {
  const blue: MapLight = {
    uid: 'b',
    type: 'point',
    pos: [0, 0, -5],
    color: [0.006, 0.133, 1],
    lumens: 1600,
    range: 7.5,
    sourceRadius: 0.1,
  };

  it('scale the power as stored (a saturated lamp emits Φ · lum(colour))', () => {
    const pool = new LightPool();
    const at: [number, number, number] = [0, 0, -3]; // 2 m from the lamp
    pool.setLights([blue], true);
    const raw = pool.lampIlluminance(at);
    pool.setLights([blue], false);
    const norm = pool.lampIlluminance(at);
    const w = (1 - (4 / 7.5 ** 2) ** 2) ** 2; // the shader's range window
    expect(raw).toBeCloseTo(((1600 / (4 * Math.PI)) * lum(blue.color) * w) / 4, 4);
    expect(norm / raw).toBeCloseTo(1 / lum(blue.color), 4); // the unit-38 boost: 5.9×
    // the uploaded colour keeps the lamp's hue (unit luminance × intensity)
    const world = new THREE.Group();
    world.updateMatrixWorld();
    const cam = new THREE.PerspectiveCamera(70, 1, 0.1, 500);
    cam.updateMatrixWorld();
    pool.setLights([blue], true);
    pool.update(cam, world, [0, 0, 0], 4, 1);
    const d = lightingUniforms.r6LightTex.value?.image.data as Float32Array;
    const o = (CLUSTER_LAYOUT.lightBase + 1) * 4; // light 0, texel 1: colour × intensity
    expect(d[o + 2]).toBeGreaterThan(0);
    expect(d[o] / d[o + 2]).toBeCloseTo(0.006, 4);
  });

  it('use one GI-units-per-lux constant', () => {
    expect(LAMP_GI_PER_LUX).toBeGreaterThan(5e-5);
    expect(LAMP_GI_PER_LUX).toBeLessThan(2e-4);
  });
});
