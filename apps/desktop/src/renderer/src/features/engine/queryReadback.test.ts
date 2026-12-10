import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { decode, QUERY_BITS, QUERY_LO, QUERY_SCALE, QueryReadback, quantize } from './queryReadback';

/** The query results the shader gives for value `v` (bit i set = its draw left a sample). */
function bitsOf(v: number, valid = true): boolean[] {
  const q = quantize(v, valid);
  const bits: boolean[] = [];
  for (let i = 0; i < QUERY_BITS; i++) bits.push(q !== null && Math.floor(q / 2 ** i) % 2 === 1);
  bits.push(q !== null);
  return bits;
}

/**
 * A WebGL 2 stand-in that runs the bit shader on the CPU: each draw inside a query reads `texel` and the
 * current `uBit`. Results become available when `gpuDone` is set (per query: index below `availableTo`).
 */
function fakeRenderer(texel: { r: number; g: number }) {
  const calls: string[] = [];
  let made = 0;
  let deleted = 0;
  let bit = 0;
  let active: { id: number; result: boolean; n: number } | null = null;
  const queries: { id: number; result: boolean; n: number }[] = [];
  const gl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    LINK_STATUS: 3,
    FRAMEBUFFER: 4,
    RENDERBUFFER: 5,
    RGBA8: 6,
    COLOR_ATTACHMENT0: 7,
    TEXTURE_2D: 8,
    TEXTURE0: 9,
    VERTEX_ARRAY_BINDING: 10,
    TRIANGLES: 11,
    ANY_SAMPLES_PASSED: 12,
    QUERY_RESULT_AVAILABLE: 13,
    QUERY_RESULT: 14,
    gpuDone: false,
    lost: false,
    createShader: () => ({}),
    shaderSource: () => undefined,
    compileShader: () => undefined,
    deleteShader: () => undefined,
    createProgram: () => {
      calls.push('createProgram');
      return {};
    },
    deleteProgram: () => undefined,
    attachShader: () => undefined,
    linkProgram: () => undefined,
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    getUniformLocation: (_p: unknown, name: string) => ({ name }),
    uniform1i: (u: { name: string }, v: number) => {
      if (u.name === 'uBit') bit = v;
    },
    createVertexArray: () => ({}),
    bindVertexArray: () => undefined,
    deleteVertexArray: () => undefined,
    createFramebuffer: () => ({}),
    deleteFramebuffer: () => undefined,
    framebufferRenderbuffer: () => undefined,
    createRenderbuffer: () => ({}),
    bindRenderbuffer: () => undefined,
    renderbufferStorage: () => undefined,
    deleteRenderbuffer: () => undefined,
    getParameter: () => null,
    createQuery: () => {
      made++;
      const q = { id: made, result: false, n: queries.length };
      queries.push(q);
      return q;
    },
    deleteQuery: () => {
      deleted++;
    },
    beginQuery: (_t: number, q: { id: number; result: boolean; n: number }) => {
      active = q;
      q.result = false;
    },
    endQuery: () => {
      active = null;
    },
    drawArrays: () => {
      calls.push('draw');
      const valid = texel.g > 0 && Math.abs(texel.r) < 1e30;
      if (!valid || !active) return;
      const q = quantize(texel.r, true) ?? 0;
      if (bit >= QUERY_BITS || Math.floor(q / 2 ** bit) % 2 === 1) active.result = true;
    },
    getQueryParameter: (q: { result: boolean }, p: number) => {
      if (gl.lost) return null;
      if (p === gl.QUERY_RESULT_AVAILABLE) return gl.gpuDone;
      return q.result ? 1 : 0;
    },
  };
  const state = {
    bindFramebuffer: () => calls.push('state.bindFramebuffer'),
    viewport: () => undefined,
    setScissorTest: () => undefined,
    setCullFace: () => undefined,
    useProgram: () => undefined,
    bindTexture: () => undefined,
  };
  const target = { current: 'meterRT' as unknown };
  const renderer = {
    getContext: () => gl,
    properties: { get: () => ({ __webglTexture: {} }) },
    state,
    getRenderTarget: () => target.current,
    setRenderTarget: (t: unknown) => {
      calls.push('setRenderTarget');
      target.current = t;
    },
  } as unknown as THREE.WebGLRenderer;
  return { renderer, gl, calls, counts: () => ({ made, deleted }) };
}

const TEX = {} as THREE.Texture;

describe('queryReadback encoding', () => {
  it('round-trips values to within half a step', () => {
    for (const v of [-20.3, -3.25, 0, 0.001, 1.5, 7.77, 15.9]) {
      const d = decode(bitsOf(v));
      expect(d).not.toBeNull();
      expect(Math.abs((d as number) - v)).toBeLessThanOrEqual(0.5 / QUERY_SCALE + 1e-12);
    }
  });

  it('clamps to the range', () => {
    expect(decode(bitsOf(-1000))).toBe(QUERY_LO);
    expect(decode(bitsOf(1000))).toBe(QUERY_LO + (2 ** QUERY_BITS - 1) / QUERY_SCALE);
  });

  it('an invalid texel gives no value', () => {
    expect(quantize(1, false)).toBeNull();
    expect(quantize(Number.NaN, true)).toBeNull();
    expect(decode(bitsOf(1, false))).toBeNull();
  });
});

describe('QueryReadback', () => {
  it('reads the texel through the queries, from poll once the results are in', () => {
    const { renderer, gl, calls } = fakeRenderer({ r: -4.37, g: 1 });
    const rb = new QueryReadback(renderer);
    let got: number | null | undefined;
    expect(rb.read(TEX, (v) => (got = v))).toBe(true);
    expect(calls.filter((c) => c === 'draw')).toHaveLength(QUERY_BITS + 1);
    const draws = calls.filter((c) => c !== 'createProgram');
    expect(draws[0]).toBe('state.bindFramebuffer'); // bound through three's state cache
    expect(draws.at(-1)).toBe('setRenderTarget'); // three's render target put back
    expect(renderer.getRenderTarget()).toBe('meterRT');
    rb.poll();
    expect(got).toBeUndefined();
    expect(rb.size).toBe(1);
    gl.gpuDone = true;
    rb.poll();
    expect(Math.abs((got as number) + 4.37)).toBeLessThan(1 / QUERY_SCALE);
    expect(rb.size).toBe(0);
    expect(rb.stats()).toMatchObject({ issued: 1, read: 1, failed: 0 });
  });

  it('an invalid texel reads as null', () => {
    const { renderer, gl } = fakeRenderer({ r: 2, g: 0 });
    const rb = new QueryReadback(renderer);
    let got: number | null | undefined;
    rb.read(TEX, (v) => (got = v));
    gl.gpuDone = true;
    rb.poll();
    expect(got).toBeNull();
  });

  it('reuses the query sets of finished reads', () => {
    const { renderer, gl, counts } = fakeRenderer({ r: 1, g: 1 });
    const rb = new QueryReadback(renderer);
    gl.gpuDone = true;
    for (let i = 0; i < 10; i++) {
      rb.read(TEX, () => undefined);
      rb.poll();
    }
    expect(counts()).toEqual({ made: QUERY_BITS + 1, deleted: 0 });
    rb.dispose();
    expect(counts().deleted).toBe(QUERY_BITS + 1);
  });

  it('a lost context fails the reads in flight', () => {
    const { renderer, gl, calls } = fakeRenderer({ r: 1, g: 1 });
    const rb = new QueryReadback(renderer);
    let failed = 0;
    rb.read(
      TEX,
      () => undefined,
      () => failed++,
    );
    gl.lost = true;
    rb.poll();
    expect(failed).toBe(1);
    expect(rb.size).toBe(0);
    // restored: the next read makes its program and queries again
    gl.lost = false;
    const n = calls.filter((c) => c === 'createProgram').length;
    expect(rb.read(TEX, () => undefined)).toBe(true);
    expect(calls.filter((c) => c === 'createProgram').length).toBe(n + 1);
  });

  it('dispose() fails the reads in flight', () => {
    const { renderer } = fakeRenderer({ r: 1, g: 1 });
    const rb = new QueryReadback(renderer);
    let failed = 0;
    rb.read(
      TEX,
      () => undefined,
      () => failed++,
    );
    rb.dispose();
    expect(failed).toBe(1);
  });
});
