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
 * Switch: `engine.experiment({ frameReadback: false })` goes back to three's async read.
 */
import type * as THREE from 'three';

export const frameReadbackFlags = { on: true };

interface Pending {
  sync: WebGLSync;
  buffer: WebGLBuffer;
  out: Float32Array | Uint8Array;
  done: (out: Float32Array | Uint8Array) => void;
  fail: () => void;
}

type Props = { get(o: object): { __webglFramebuffer?: WebGLFramebuffer } };

export class FrameReadback {
  private pending: Pending[] = [];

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
    return true;
  }

  /** Finish the reads whose fence has passed (call before the frame queues any GL work). */
  poll(): void {
    if (!this.pending.length) return;
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    const left: Pending[] = [];
    for (const p of this.pending) {
      const s = gl.clientWaitSync(p.sync, 0, 0);
      if (s === gl.TIMEOUT_EXPIRED) {
        left.push(p);
        continue;
      }
      try {
        if (s === gl.WAIT_FAILED) {
          p.fail();
          continue;
        }
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, p.buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, p.out);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        p.done(p.out);
      } finally {
        gl.deleteBuffer(p.buffer);
        gl.deleteSync(p.sync);
      }
    }
    this.pending = left;
  }

  /** Drop every read in flight (their `fail` runs). */
  clear(): void {
    const gl = this.renderer.getContext() as WebGL2RenderingContext;
    for (const p of this.pending) {
      gl.deleteBuffer(p.buffer);
      gl.deleteSync(p.sync);
      p.fail();
    }
    this.pending = [];
  }
}
