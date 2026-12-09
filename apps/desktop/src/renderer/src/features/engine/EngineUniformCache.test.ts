import * as THREE from 'three';
// three's own uniform tree (not part of the public API): the cache must fit the objects it builds
import { WebGLUniforms } from 'three/src/renderers/webgl/WebGLUniforms.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  installUniformCache,
  patchUniformTree,
  resetUniformCacheCounts,
  syncArrayCache,
  uniformCacheFlags,
  uniformCacheStats,
} from './EngineUniformCache';

const GL = {
  FLOAT: 0x1406,
  FLOAT_VEC4: 0x8b52,
  FLOAT_MAT4: 0x8b5c,
  SAMPLER_2D: 0x8b5e,
  SAMPLER_2D_SHADOW: 0x8b62,
  SAMPLER_CUBE_SHADOW: 0x8dc5,
  SAMPLER_2D_ARRAY_SHADOW: 0x8dc4,
  ACTIVE_UNIFORMS: 0x8b86,
};

/** A GL stand-in that lists `active` uniforms and records every uniform call. */
function fakeGl(active: { name: string; type: number; size: number }[]) {
  const calls: string[] = [];
  const gl = {
    ...GL,
    getProgramParameter: () => active.length,
    getActiveUniform: (_p: unknown, i: number) => active[i],
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    uniform1f: (a: { name: string }) => calls.push(`1f ${a.name}`),
    uniform4f: (a: { name: string }) => calls.push(`4f ${a.name}`),
    uniform4fv: (a: { name: string }) => calls.push(`4fv ${a.name}`),
    uniform1fv: (a: { name: string }) => calls.push(`1fv ${a.name}`),
    uniformMatrix4fv: (a: { name: string }) => calls.push(`m4fv ${a.name}`),
    uniform1i: (a: { name: string }) => calls.push(`1i ${a.name}`),
  };
  return { gl, calls };
}

afterEach(() => {
  uniformCacheFlags.on = true;
});

describe('EngineUniformCache (unit 106)', () => {
  it('syncArrayCache: flat arrays and vector / matrix arrays, equal → false, changed → true', () => {
    const cache: number[] = [];
    const a = new Float32Array([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(syncArrayCache(cache, a, 2, 4)).toBe(true);
    expect(syncArrayCache(cache, a, 2, 4)).toBe(false);
    a[5] = 9;
    expect(syncArrayCache(cache, a, 2, 4)).toBe(true);
    expect(cache).toEqual([1, 2, 3, 4, 5, 9, 7, 8]);
    // a shorter array is a change too
    expect(syncArrayCache(cache, a.subarray(0, 4), 1, 4)).toBe(true);
    const mats = [new THREE.Matrix4(), new THREE.Matrix4().makeTranslation(1, 2, 3)];
    const mc: number[] = [];
    expect(syncArrayCache(mc, mats, 2, 16)).toBe(true);
    expect(syncArrayCache(mc, mats, 2, 16)).toBe(false);
    mats[1].makeTranslation(1, 2, 4);
    expect(syncArrayCache(mc, mats, 2, 16)).toBe(true);
    expect(mc.slice(16)).toEqual(mats[1].toArray());
    // an element three cannot flatten: never cached
    expect(syncArrayCache(mc, [mats[0]], 2, 16)).toBe(true);
    expect(mc.length).toBe(0);
  });

  it('three’s pure-array uniforms skip the GL call while the program holds the same values', () => {
    const { gl, calls } = fakeGl([
      { name: 'r6FxLights[0]', type: GL.FLOAT_VEC4, size: 4 },
      { name: 'directionalShadowMatrix[0]', type: GL.FLOAT_MAT4, size: 1 },
      { name: 'opacity', type: GL.FLOAT, size: 1 },
      { name: 'map', type: GL.SAMPLER_2D, size: 1 },
      { name: 'spotLightMap[0]', type: GL.SAMPLER_2D, size: 2 },
    ]);
    const u = new WebGLUniforms(gl as unknown as WebGL2RenderingContext, {} as never) as unknown as {
      seq: unknown[];
      setValue: (gl: unknown, name: string, v: unknown) => void;
    };
    // the two float arrays; samplers (single and array) and single values keep three's setters
    expect(patchUniformTree(u as never)).toBe(2);
    expect(patchUniformTree(u as never)).toBe(0); // idempotent
    const fx = new Float32Array(16);
    const shadow = [new THREE.Matrix4()];
    resetUniformCacheCounts();
    u.setValue(gl, 'r6FxLights', fx);
    u.setValue(gl, 'directionalShadowMatrix', shadow);
    u.setValue(gl, 'r6FxLights', fx);
    u.setValue(gl, 'directionalShadowMatrix', shadow);
    expect(calls).toEqual(['4fv r6FxLights[0]', 'm4fv directionalShadowMatrix[0]']);
    fx[3] = 1;
    u.setValue(gl, 'r6FxLights', fx);
    expect(calls.at(-1)).toBe('4fv r6FxLights[0]');
    expect(uniformCacheStats()).toMatchObject({ skipped: 2, sent: 3 });
    // switched off: every upload is sent, and the cache starts over afterwards
    uniformCacheFlags.on = false;
    u.setValue(gl, 'r6FxLights', fx);
    u.setValue(gl, 'r6FxLights', fx);
    uniformCacheFlags.on = true;
    u.setValue(gl, 'r6FxLights', fx);
    u.setValue(gl, 'r6FxLights', fx);
    expect(calls.filter((c) => c.startsWith('4fv')).length).toBe(2 + 3);
  });

  it('hooks three’s program list: each new program is patched on its first getUniforms, then restored', () => {
    const { gl, calls } = fakeGl([{ name: 'r6FxLights[0]', type: GL.FLOAT_VEC4, size: 2 }]);
    const programs: unknown[] = [];
    const renderer = { info: { programs } } as unknown as THREE.WebGLRenderer;
    let built = 0;
    const make = () => {
      let cached: unknown;
      const p = {
        getUniforms() {
          if (cached === undefined) {
            built++;
            cached = new WebGLUniforms(gl as unknown as WebGL2RenderingContext, {} as never);
          }
          return cached;
        },
      };
      return p;
    };
    const before = make();
    programs.push(before);
    expect(installUniformCache(renderer)).toBe(true);
    expect(installUniformCache(renderer)).toBe(true);
    const p = make();
    const own = p.getUniforms;
    programs.push(p);
    expect(programs.length).toBe(2);
    // nothing is asked of the program until three draws it (no link wait)
    expect(built).toBe(0);
    const u = p.getUniforms() as { setValue: (gl: unknown, n: string, v: unknown) => void };
    expect(p.getUniforms).toBe(own);
    const v = new Float32Array(8);
    u.setValue(gl, 'r6FxLights', v);
    u.setValue(gl, 'r6FxLights', v);
    expect(calls).toEqual(['4fv r6FxLights[0]']);
    // the program listed before the hook gets the cache on its next getUniforms too
    const ub = before.getUniforms() as { setValue: (gl: unknown, n: string, v: unknown) => void };
    ub.setValue(gl, 'r6FxLights', v);
    ub.setValue(gl, 'r6FxLights', v);
    expect(calls.length).toBe(2);
  });
});
