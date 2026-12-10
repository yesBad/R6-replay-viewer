import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { FrameReadback } from './frameReadback';

/** A WebGL 2 stand-in: fences pass when `gpuDone` is set; the pack buffer holds `value`. */
function fakeRenderer(value: number) {
  const calls: string[] = [];
  const gl = {
    PIXEL_PACK_BUFFER: 1,
    STREAM_READ: 2,
    RGBA: 3,
    FLOAT: 4,
    UNSIGNED_BYTE: 5,
    SYNC_GPU_COMMANDS_COMPLETE: 6,
    TIMEOUT_EXPIRED: 7,
    ALREADY_SIGNALED: 8,
    WAIT_FAILED: 9,
    gpuDone: false,
    createBuffer: () => ({}),
    bindBuffer: () => undefined,
    bufferData: () => undefined,
    readPixels: () => calls.push('readPixels'),
    fenceSync: () => ({}),
    flush: () => undefined,
    clientWaitSync: () => (gl.gpuDone ? gl.ALREADY_SIGNALED : gl.TIMEOUT_EXPIRED),
    getBufferSubData: (_t: number, _o: number, out: Float32Array) => {
      calls.push('getBufferSubData');
      out[0] = value;
    },
    deleteBuffer: () => undefined,
    deleteSync: () => undefined,
  };
  let target: unknown = null;
  const renderer = {
    getContext: () => gl,
    properties: { get: () => ({ __webglFramebuffer: {} }) },
    getRenderTarget: () => target,
    setRenderTarget: (t: unknown) => {
      target = t;
    },
  } as unknown as THREE.WebGLRenderer;
  return { renderer, gl, calls };
}

const RT = {} as THREE.WebGLRenderTarget;

describe('FrameReadback', () => {
  it('reads only from poll, once the fence has passed', () => {
    const { renderer, gl, calls } = fakeRenderer(2.5);
    const rb = new FrameReadback(renderer);
    const out = new Float32Array(4);
    let got = -1;
    expect(rb.read(RT, 0, 0, 1, 1, out, (b) => (got = b[0]))).toBe(true);
    expect(renderer.getRenderTarget()).toBe(null); // restored
    expect(calls).toEqual(['readPixels']);
    rb.poll(); // GPU not done: no read
    expect(got).toBe(-1);
    expect(rb.size).toBe(1);
    gl.gpuDone = true;
    rb.poll();
    expect(got).toBe(2.5);
    expect(calls).toEqual(['readPixels', 'getBufferSubData']);
    expect(rb.size).toBe(0);
    expect(rb.stats()).toMatchObject({ issued: 1, read: 1, failed: 0 });
  });

  it('clear() fails the reads in flight', () => {
    const { renderer } = fakeRenderer(1);
    const rb = new FrameReadback(renderer);
    let failed = 0;
    rb.read(
      RT,
      0,
      0,
      1,
      1,
      new Float32Array(4),
      () => undefined,
      () => failed++,
    );
    rb.clear();
    expect(failed).toBe(1);
    expect(rb.size).toBe(0);
  });

  it('a read whose GL call throws still runs its fail', () => {
    const { renderer, gl } = fakeRenderer(1);
    const rb = new FrameReadback(renderer);
    let failed = 0;
    rb.read(
      RT,
      0,
      0,
      1,
      1,
      new Float32Array(4),
      () => undefined,
      () => failed++,
    );
    gl.getBufferSubData = () => {
      throw new Error('lost');
    };
    gl.gpuDone = true;
    expect(() => rb.poll()).toThrow('lost');
    expect(failed).toBe(1);
    expect(rb.stats().failed).toBe(1);
  });

  it('a throwing callback does not stop the other reads', () => {
    const { renderer, gl } = fakeRenderer(1);
    const rb = new FrameReadback(renderer);
    let second = 0;
    const out = new Float32Array(4);
    rb.read(RT, 0, 0, 1, 1, out, () => {
      throw new Error('boom');
    });
    rb.read(RT, 0, 0, 1, 1, out, () => second++);
    gl.gpuDone = true;
    expect(() => rb.poll()).toThrow('boom');
    expect(second).toBe(1);
    expect(rb.size).toBe(0);
  });
});
