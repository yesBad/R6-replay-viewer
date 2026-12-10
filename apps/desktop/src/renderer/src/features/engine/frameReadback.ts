/**
 * Pixel read-backs collected at the start of a frame. three's `readRenderTargetPixelsAsync` reads the pixels
 * into a pixel-pack buffer, waits for a fence by polling from `setTimeout`, then calls `getBufferSubData`. In
 * Chrome that call is a synchronous round trip to the GPU process, which first runs every command queued
 * before it; fired from a timer mid-frame, it waited for whatever the frame had queued so far: real Chalet
 * R04, 1–11 % of the wall time for the post chain's 1×1 exposure meter alone (spec 46 CPU profiles), the
 * most when the GPU is the bottleneck.
 *
 * Here the read is issued the same way (pack buffer + fence), but `getBufferSubData` runs only from `poll()`,
 * which the engine calls first thing in a frame, before that frame queues anything, and only once the fence
 * has passed (`clientWaitSync` with a zero timeout only checks it).
 *
 * Unit 113: even then `getBufferSubData` is a round trip (0.7–0.8 ms per 1×1 read on the mock stress scene,
 * up to 146 ms on a loaded GPU: spec 46's `readback` section); `stats()` times it. The exposure meter's
 * read without any round trip is ./queryReadback.ts (`engine.experiment({ meterQuery })`).
 *
 * Switch: `engine.experiment({ frameReadback: false })` goes back to three's async read.
 */
import type * as THREE from 'three';

/** Unit 113: `meterQuery` default. */
export const METER_QUERY_DEFAULT = true;

export const frameReadbackFlags = {
  on: true,
  /** Unit 113 (`meterQuery`): the exposure meter reads through occlusion queries (./queryReadback.ts). */
  query: METER_QUERY_DEFAULT as boolean,
};

/** Read-back counters and timings since the last `resetStats()` (ms). */
export interface ReadbackStats {
  issued: number;
  read: number;
  failed: number;
  /** Inside `getBufferSubData` (the round trip), and inside the fence checks. */
  readMs: number;
  readMaxMs: number;
  checkMs: number;
  checkMaxMs: number;
}

interface Pending {
  sync: WebGLSync;
  buffer: WebGLBuffer;
  out: Float32Array | Uint8Array;
  done: (out: Float32Array | Uint8Array) => void;
  fail: () => void;
}

type Props = { get(o: object): { __webglFramebuffer?: WebGLFramebuffer } };

function emptyStats(): ReadbackStats {
  return { issued: 0, read: 0, failed: 0, readMs: 0, readMaxMs: 0, checkMs: 0, checkMaxMs: 0 };
}

const r2 = (v: number) => Math.round(v * 100) / 100;

export class FrameReadback {
  private pending: Pending[] = [];
  private st = emptyStats();

  constructor(private readonly renderer: THREE.WebGLRenderer) {}

  /** Reads in flight. */
  get size(): number {
    return this.pending.length;
  }

  /**
   * Queue a read of `rt` (x, y, w, h) into `out` (RGBA, the target's type). `done` runs from a later
   * `poll()`. Returns false when it cannot (no WebGL 2, target not allocated yet): use another path.
   */
  read(
    rt: THREE.WebGLRenderTarget,
    x: number,
    y: number,
    w: number,
    h: number,
    out: Float32Array | Uint8Array,
    done: (out: Float32Array | Uint8Array) => void,
    fail: () => void = () => undefined,
  ): boolean {
    const r = this.renderer;
    const gl = r.getContext() as WebGL2RenderingContext;
    if (typeof gl.fenceSync !== 'function') return false;
    const fb = (r.properties as unknown as Props).get(rt).__webglFramebuffer;
    if (!fb) return false;
    const prev = r.getRenderTarget();
    const buffer = gl.createBuffer();
    if (!buffer) return false;
    // three's state cache binds the framebuffer; the pack buffer is not part of it (bound and unbound here)
    r.setRenderTarget(rt);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, out.byteLength, gl.STREAM_READ);
    gl.readPixels(x, y, w, h, gl.RGBA, out instanceof Float32Array ? gl.FLOAT : gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    r.setRenderTarget(prev);
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (!sync) {
      gl.deleteBuffer(buffer);
      return false;
    }
    gl.flush();
    this.pending.push({ sync, buffer, out, done, fail });
    this.st.issued++;
    return true;
  }

  /** Finish the reads whose fence has passed (call before the frame queues any GL work). */
  poll(): void {
    if (!this.pending.length) return;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const st = this.st;
    const left: Pending[] = [];
    const finished: { p: Pending; ok: boolean }[] = [];
    const t0 = performance.now();
    for (const p of this.pending) {
      const s = gl.clientWaitSync(p.sync, 0, 0);
      if (s === gl.TIMEOUT_EXPIRED) left.push(p);
      else finished.push({ p, ok: s !== gl.WAIT_FAILED });
    }
    const dt = performance.now() - t0;
    st.checkMs += dt;
    st.checkMaxMs = Math.max(st.checkMaxMs, dt);
    // the queue is settled before any callback runs, and a throwing callback does not stop the others
    this.pending = left;
    let thrown = false;
    let error: unknown;
    for (const { p, ok } of finished) {
      // the read's own callback ran (else a GL error still owes it its `fail`)
      let called = false;
      try {
        if (!ok) {
          st.failed++;
          called = true;
          p.fail();
          continue;
        }
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, p.buffer);
        const t1 = performance.now();
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, p.out);
        const rt = performance.now() - t1;
        st.readMs += rt;
        st.readMaxMs = Math.max(st.readMaxMs, rt);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        st.read++;
        called = true;
        p.done(p.out);
      } catch (e) {
        if (!thrown) error = e;
        thrown = true;
        if (!called) {
          st.failed++;
          try {
            p.fail();
          } catch {
            /* the first error is rethrown */
          }
        }
      } finally {
        gl.deleteBuffer(p.buffer);
        gl.deleteSync(p.sync);
      }
    }
    if (thrown) throw error;
  }

  /** Drop every read in flight (their `fail` runs). */
  clear(): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const pending = this.pending;
    this.pending = [];
    for (const p of pending) {
      gl.deleteBuffer(p.buffer);
      gl.deleteSync(p.sync);
      p.fail();
    }
  }

  /** Counters and timings since the last reset (ms rounded to 0.01). */
  stats(): ReadbackStats {
    const s = this.st;
    return {
      ...s,
      readMs: r2(s.readMs),
      readMaxMs: r2(s.readMaxMs),
      checkMs: r2(s.checkMs),
      checkMaxMs: r2(s.checkMaxMs),
    };
  }

  resetStats(): void {
    this.st = emptyStats();
  }
}
