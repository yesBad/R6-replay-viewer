import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { VOL_FETCH } from '../engine/lightingClusters';
import {
  FX_FAR_RAMP,
  FX_LIGHT_PROBES,
  FX_LIGHT_SLOTS,
  FX_LIGHT_STRIDE,
  FX_MISS,
  GI_RAY_REACH,
  lightingShaderConfig,
  lightingUniforms,
  patchLightingShader,
  setLightingShaderConfig,
} from '../engine/lightingShader';
import type { LightOcclusion } from './occlusion';
import { LightPool, type PointLightReq } from './render';

/** Unit 63: the effect-light slots the fx system writes and the lighting hook reads. */
const req = (weight: number, x: number, extra: Partial<PointLightReq> = {}): PointLightReq => ({
  pos: [x, 2, 3],
  color: [1, 0.5, 0.25],
  intensity: 10,
  radius: 6,
  weight,
  ...extra,
});

const occ: LightOcclusion = {
  vol: 3,
  ring: 1,
  probes: [
    { local: [1, 2, 3], w: 0.5, tile: [10, 11], sees: 1 },
    { local: [4, 5, 6], w: 0.3, tile: [12, 13], sees: 0.9 },
    { local: [7, 8, 9], w: 0.2, tile: [14, 15], sees: 0.8 },
  ],
};

describe('LightPool', () => {
  it('writes the brightest requests into the slots in the shader layout', () => {
    const data = new Float32Array(FX_LIGHT_SLOTS * FX_LIGHT_STRIDE * 4).fill(7);
    const pool = new LightPool(FX_LIGHT_SLOTS, data);
    const reqs = [req(1, 1), req(5, 5), req(3, 3), req(0.5, 0.5), req(4, 4), req(2, 2)];
    pool.assign(reqs, (r) => (r.pos[0] === 5 ? occ : null));
    expect(pool.active).toBe(FX_LIGHT_SLOTS);
    expect(pool.slots.map((s) => s.req.pos[0])).toEqual([5, 4, 3, 2]);
    const S = FX_LIGHT_STRIDE * 4;
    // slot 0: the occluded light
    expect([...data.subarray(0, 8)]).toEqual([5, 2, 3, 6, 10, 5, 2.5, 3]);
    for (let k = 0; k < FX_LIGHT_PROBES; k++) {
      const p = occ.probes[k];
      const q = (2 + k) * 4;
      const t = (2 + FX_LIGHT_PROBES + (k >> 1)) * 4 + (k & 1) * 2;
      if (p) {
        expect([...data.subarray(q, q + 4)]).toEqual([...p.local, Math.fround(p.w)]);
        expect([...data.subarray(t, t + 2)]).toEqual(p.tile);
      } else {
        // no probe: weight 0 (the shader skips it)
        expect(data[q + 3]).toBe(0);
      }
    }
    // slot 1: no term (volume −1), no probe weights
    expect(data[S + 7]).toBe(-1);
    for (let k = 0; k < FX_LIGHT_PROBES; k++) expect(data[S + (2 + k) * 4 + 3]).toBe(0);
    pool.assign([]);
    expect(pool.active).toBe(0);
    expect(data.every((v) => v === 0)).toBe(true);
  });

  it('encodes a two-sided term as volume + 64 × split', () => {
    const data = new Float32Array(FX_LIGHT_SLOTS * FX_LIGHT_STRIDE * 4);
    const pool = new LightPool(FX_LIGHT_SLOTS, data);
    pool.assign([req(1, 1)], () => ({ ...occ, split: 2 }));
    expect(data[7]).toBe(3 + 64 * 2);
    pool.assign([req(1, 1)], () => occ);
    expect(data[7]).toBe(3);
  });

  it('writes into the lighting hook uniform by default', () => {
    const pool = new LightPool();
    pool.assign([req(1, 9)]);
    expect(lightingUniforms.r6FxLights.value[0]).toBe(9);
    pool.dispose();
    expect(lightingUniforms.r6FxLights.value[0]).toBe(0);
  });
});

describe('effect-light shader', () => {
  const patch = (gi: 0 | 1 | 2) => {
    const prev = lightingShaderConfig();
    setLightingShaderConfig({ ...prev, gi });
    const shader = {
      fragmentShader: 'void main() {\n#include <lights_fragment_begin>\n#include <lights_fragment_maps>\n}',
      uniforms: {} as Record<string, THREE.IUniform>,
    };
    patchLightingShader(shader);
    setLightingShaderConfig(prev);
    return shader;
  };

  it('declares a fixed number of slots, so no flash changes the program', () => {
    const s = patch(2);
    expect(s.fragmentShader).toContain(`#define R6_FX ${FX_LIGHT_SLOTS}\n`);
    expect(s.fragmentShader).toContain(`uniform vec4 r6FxLights[ R6_FX * ${FX_LIGHT_STRIDE} ];`);
    expect(s.fragmentShader).toContain('vec4 r6FxVisibility(');
    expect(s.fragmentShader).toContain('vec4 r6Vt = r6FxVisibility( i, r6Pos');
    expect(s.fragmentShader).toContain('att *= r6Vis;');
    // a light behind the surface's own plane is dropped whatever the normal map says
    expect(s.fragmentShader).toContain(
      'if ( dot( geometryNormal, L ) <= 0.0 || dot( nonPerturbedNormal, L ) <= 0.0 ) continue;',
    );
    expect(s.fragmentShader).toContain(
      'vec3 r6FxN = normalize( mat3( r6ViewToReplay ) * nonPerturbedNormal );',
    );
    expect(lightingUniforms.r6FxLights.value.length).toBe(FX_LIGHT_SLOTS * FX_LIGHT_STRIDE * 4);
    expect(s.uniforms.r6FxLights).toBe(lightingUniforms.r6FxLights);
    expect(s.uniforms.r6FxCount).toBe(lightingUniforms.r6FxCount);
    expect(s.uniforms.r6FxBias).toBe(lightingUniforms.r6FxBias);
  });

  it('reads the probes and tiles where LightPool writes them', () => {
    const fs = patch(2).fragmentShader;
    expect(fs).toContain(`r6FxLights[ s * ${FX_LIGHT_STRIDE} + 1 ].w`);
    expect(fs).toContain(`r6FxLights[ s * ${FX_LIGHT_STRIDE} + 2 + k ]`);
    expect(fs).toContain(`r6FxLights[ s * ${FX_LIGHT_STRIDE} + ${2 + FX_LIGHT_PROBES} + ( k >> 1 ) ]`);
    expect(fs).toContain('( k & 1 ) == 0 ? tt.xy : tt.zw');
    // the split decode and the better side; no term: visible, nothing handed to the far end
    expect(fs).toContain('int v = code & 63;');
    expect(fs).toContain('int split = code >> 6;');
    expect(fs).toContain('if ( split > 0 && k >= split ) side2 += e;');
    expect(fs).toContain('if ( r6Vt.z >= 0.0 ) r6Vis = max( r6Vis, r6Vt.z - ( 1.0 - r6Far ) * r6Vt.w );');
    expect(fs).toContain('if ( code < 0 ) return vec4( 1.0, 0.0, -1.0, 0.0 );');
    // the miss rule at FX_MISS of the ray reach (the bake's, volume row 5.z, else RTXGI's); a miss short of
    // the fragment hands the probe's vote to the far end, ramped over FX_FAR_RAMP
    expect(fs).toContain('float miss = r6FxMissOf( v, vec3( t1.w, t2.w, t3.w ) );');
    // the GI volume table comes from unit 65's light texture, like the GI functions' (no r6GiVol sampler)
    const volRow = (k: number) => VOL_FETCH.replaceAll('(K)', `(${k})`).replaceAll('(V)', '(v)');
    expect(fs).toContain(`float reach = ${volRow(5)}.z;`);
    expect(fs).toContain(
      `return ${FX_MISS.toFixed(3)} * ( reach > 0.0 ? reach : ${GI_RAY_REACH.toFixed(5)} * max( spacing.x,`,
    );
    expect(fs).toContain('if ( bd <= fd.x || fd.x >= miss ) return 1.0;');
    expect(fs).toContain(`h = min( 1.0, ( bd - fd.x ) * ${(1 / FX_FAR_RAMP).toFixed(3)} );`);
    expect(fs).toContain(
      'if ( max( r6Vt.y, r6Vt.w ) > 0.0 ) r6Far = r6FxFarEnd( r6Pos + r6FxN * r6FxBias, fp.xyz );',
    );
    expect(fs).toContain('float r6Vis = r6Vt.x - ( 1.0 - r6Far ) * r6Vt.y;');
    // the cage reads only textures every GI program already samples (the volume rows through the light texture)
    const cage = fs.slice(fs.indexOf('float r6FxFarEnd('), fs.indexOf('vec4 r6FxVisibility('));
    // no local arrays: kept for the next light they made each lit program's D3D compile 5× slower
    const fx = fs.slice(fs.indexOf('uniform int r6FxCount;'));
    expect(fx).not.toMatch(/\b(vec[234]|float|int|ivec[234]|mat3) \w+\[ \d+ \]/);
    expect(fx).not.toMatch(/\bout \w+ \w+\[/);
    const fetched = [...cage.matchAll(/texelFetch\( (\w+)/g)].map((m) => m[1]);
    expect(fetched.length).toBeGreaterThan(0);
    expect(new Set(fetched)).toEqual(new Set(['r6GiProbe']));
    expect(cage).toContain(volRow(0));
    expect(cage).not.toContain('r6GiVol');
  });

  it('keeps the lights without the GI distance atlas', () => {
    // R6_GI ≤ 1: the function is compiled out by the preprocessor, the loop stays
    const fs = patch(1).fragmentShader;
    expect(fs).toContain('#define R6_GI 1\n');
    expect(fs).toContain('for ( int i = 0; i < R6_FX; i ++ )');
  });
});
