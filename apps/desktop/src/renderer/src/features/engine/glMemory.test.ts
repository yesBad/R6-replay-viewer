import { describe, expect, it } from 'vitest';
import { GlMemoryTracker, glLevelBytes } from './glMemory';
import { MEMORY_DEFAULTS, memoryFlags, setMemoryFlags } from './memoryFlags';

/** Minimal stand-in for the allocation entry points the tracker wraps. */
function fakeGl() {
  const noop = () => undefined;
  return {
    activeTexture: noop,
    bindTexture: noop,
    deleteTexture: noop,
    texStorage2D: noop,
    texStorage3D: noop,
    texImage2D: noop,
    texImage3D: noop,
    compressedTexImage2D: noop,
    compressedTexImage3D: noop,
    generateMipmap: noop,
    bindBuffer: noop,
    deleteBuffer: noop,
    bufferData: noop,
    bindRenderbuffer: noop,
    deleteRenderbuffer: noop,
    renderbufferStorage: noop,
    renderbufferStorageMultisample: noop,
  } as unknown as WebGL2RenderingContext & Record<string, (...a: unknown[]) => void>;
}

describe('glLevelBytes', () => {
  it('sizes compressed formats in 4×4 blocks', () => {
    expect(glLevelBytes(0x83f1, 256, 256)).toBe(64 * 64 * 8); // DXT1
    expect(glLevelBytes(0x8e8c, 6, 6)).toBe(2 * 2 * 16); // BC7 partial blocks
    expect(glLevelBytes(0x8e8f, 8, 8)).toBe(4 * 16); // BC6H
  });
  it('sizes uncompressed formats per texel', () => {
    expect(glLevelBytes(0x8058, 4, 4)).toBe(64); // RGBA8
    expect(glLevelBytes(0x881a, 2, 2)).toBe(32); // RGBA16F
    expect(glLevelBytes(0x822f, 2, 2, 3)).toBe(48); // RG16F × depth 3
  });
});

describe('GlMemoryTracker', () => {
  it('tracks texture storage, mutable levels, mip generation and deletes per bound texture', () => {
    const gl = fakeGl();
    const tr = new GlMemoryTracker(gl);
    const a = {} as WebGLTexture;
    const b = {} as WebGLTexture;
    gl.activeTexture(0x84c0);
    gl.bindTexture(0x0de1, a);
    gl.texStorage2D(0x0de1, 3, 0x8058, 4, 4); // 64 + 16 + 4
    gl.activeTexture(0x84c1);
    gl.bindTexture(0x0de1, b);
    gl.texImage2D(0x0de1, 0, 0x8058, 8, 8, 0, 0x1908, 0x1401, null); // 256
    gl.generateMipmap(0x0de1); // + 256/3
    expect(tr.textureBytes(a)).toBe(84);
    expect(tr.textureBytes(b)).toBe(256 + 85);
    expect(tr.totals()).toMatchObject({ textures: 2, textureBytes: 84 + 341 });
    gl.deleteTexture(a);
    expect(tr.totals().textures).toBe(1);
  });

  it('counts cube faces, compressed levels, buffers and renderbuffers', () => {
    const gl = fakeGl();
    const tr = new GlMemoryTracker(gl);
    const cube = {} as WebGLTexture;
    gl.bindTexture(0x8513, cube);
    gl.texStorage2D(0x8513, 1, 0x881a, 4, 4); // 6 × 128
    const c = {} as WebGLTexture;
    gl.bindTexture(0x0de1, c);
    gl.compressedTexImage2D(0x0de1, 0, 0x83f3, 8, 8, 0, new Uint8Array(64)); // DXT5 4 blocks
    gl.compressedTexImage2D(0x0de1, 1, 0x83f3, 4, 4, 0, new Uint8Array(16));
    expect(tr.textureBytes(cube)).toBe(768);
    expect(tr.textureBytes(c)).toBe(80);
    const buf = {} as WebGLBuffer;
    gl.bindBuffer(0x8892, buf);
    gl.bufferData(0x8892, new Float32Array(10), 0x88e4);
    gl.bindBuffer(0x8893, {} as WebGLBuffer);
    gl.bufferData(0x8893, 100, 0x88e4);
    const rb = {} as WebGLRenderbuffer;
    gl.bindRenderbuffer(0x8d41, rb);
    gl.renderbufferStorageMultisample(0x8d41, 4, 0x8058, 10, 10);
    expect(tr.totals()).toMatchObject({ bufferBytes: 140, renderbuffers: 1, renderbufferBytes: 1600 });
    gl.deleteBuffer(buf);
    gl.deleteRenderbuffer(rb);
    expect(tr.totals()).toMatchObject({ buffers: 1, bufferBytes: 100, renderbufferBytes: 0 });
  });
});

describe('memoryFlags', () => {
  it('applies known boolean keys and resets to the defaults', () => {
    setMemoryFlags({ shareCharacterTextures: false, nope: true } as never);
    expect(memoryFlags.shareCharacterTextures).toBe(false);
    expect('nope' in memoryFlags).toBe(false);
    expect(setMemoryFlags({ reset: true })).toEqual(MEMORY_DEFAULTS);
  });
});
