/**
 * Memory unit: exact tally of what the WebGL context allocates (textures, buffers, renderbuffers), for the
 * `engine.memory` test hook. Wraps the allocation calls of one context instance (texStorage / texImage /
 * compressedTexImage, bufferData, renderbufferStorage and their deletes) and keeps bytes per GL object.
 * On a machine without a GPU (software WebGL) these are the bytes the GL implementation is asked for,
 * which it keeps in the GPU process's RAM; on hardware they are the VRAM a driver allocates (before its
 * own padding / alignment).
 *
 * Installed only when the e2e test API is active (it adds a Map lookup per allocation and per bind).
 */

type GL = WebGL2RenderingContext;

/** Bytes per texel of the sized internal formats three uses (WebGL 2). */
const TEXEL_BYTES: Record<number, number> = {
  33321: 1, // R8
  33323: 2, // RG8
  32849: 3, // RGB8
  32856: 4, // RGBA8
  35907: 4, // SRGB8_ALPHA8
  35905: 3, // SRGB8
  33325: 2, // R16F
  33327: 4, // RG16F
  34843: 6, // RGB16F
  34842: 8, // RGBA16F
  33326: 4, // R32F
  33328: 8, // RG32F
  34837: 12, // RGB32F
  34836: 16, // RGBA32F
  35898: 4, // R11F_G11F_B10F
  35901: 4, // RGB9_E5
  32857: 4, // RGB10_A2
  32854: 2, // RGBA4
  32855: 2, // RGB5_A1
  36194: 2, // RGB565
  33189: 2, // DEPTH_COMPONENT16
  33190: 4, // DEPTH_COMPONENT24
  36012: 4, // DEPTH_COMPONENT32F
  35056: 4, // DEPTH24_STENCIL8
  36013: 8, // DEPTH32F_STENCIL8
  36168: 1, // STENCIL_INDEX8
  33330: 2, // R16UI
  33332: 4, // R32UI
  33334: 4, // R8UI… (approximate for integer formats)
  6408: 4, // RGBA (unsized)
  6407: 3, // RGB (unsized)
  6403: 1, // RED
  6409: 1, // LUMINANCE
  6410: 2, // LUMINANCE_ALPHA
  6406: 1, // ALPHA
  6402: 4, // DEPTH_COMPONENT
  34041: 4, // DEPTH_STENCIL
};

/** Bytes per 4×4 block of the compressed formats (S3TC, RGTC, BPTC). */
const BLOCK_BYTES: Record<number, number> = {
  33776: 8, // RGB_S3TC_DXT1
  33777: 8, // RGBA_S3TC_DXT1
  33778: 16, // RGBA_S3TC_DXT3
  33779: 16, // RGBA_S3TC_DXT5
  35916: 8, // SRGB_S3TC_DXT1
  35917: 8, // SRGB_ALPHA_S3TC_DXT1
  35918: 16, // SRGB_ALPHA_S3TC_DXT3
  35919: 16, // SRGB_ALPHA_S3TC_DXT5
  36283: 8, // RED_RGTC1
  36284: 8, // SIGNED_RED_RGTC1
  36285: 16, // RED_GREEN_RGTC2
  36286: 16, // SIGNED_RED_GREEN_RGTC2
  36492: 16, // RGBA_BPTC_UNORM
  36493: 16, // SRGB_ALPHA_BPTC_UNORM
  36494: 16, // RGB_BPTC_SIGNED_FLOAT
  36495: 16, // RGB_BPTC_UNSIGNED_FLOAT
};

/** Bytes of one w×h level of `internalformat` (unknown formats count as 4 bytes per texel). */
export function glLevelBytes(internalformat: number, w: number, h: number, depth = 1): number {
  const block = BLOCK_BYTES[internalformat];
  if (block) return Math.ceil(w / 4) * Math.ceil(h / 4) * block * depth;
  return w * h * depth * (TEXEL_BYTES[internalformat] ?? 4);
}

interface TexRecord {
  /** bytes per (face/target, level) for texImage-style allocations */
  levels: Map<number, number>;
  /** immutable storage bytes (texStorage) */
  storage: number;
  /** level-0 bytes × 1/3 added by generateMipmap on mutable textures */
  genMips: number;
}

export interface GlMemoryTotals {
  textures: number;
  textureBytes: number;
  buffers: number;
  bufferBytes: number;
  renderbuffers: number;
  renderbufferBytes: number;
}

export class GlMemoryTracker {
  private readonly tex = new Map<WebGLTexture, TexRecord>();
  private readonly buf = new Map<WebGLBuffer, number>();
  private readonly rb = new Map<WebGLRenderbuffer, number>();
  private unit = 0;
  private readonly boundTex = new Map<number, WebGLTexture | null>(); // key unit*16 + targetSlot
  private readonly boundBuf = new Map<number, WebGLBuffer | null>();
  private boundRb: WebGLRenderbuffer | null = null;

  constructor(gl: GL) {
    this.install(gl);
  }

  /** Bytes the GL holds for one texture (0 when unknown / deleted). */
  textureBytes(t: WebGLTexture | null | undefined): number {
    const r = t ? this.tex.get(t) : undefined;
    if (!r) return 0;
    let s = r.storage + r.genMips;
    for (const v of r.levels.values()) s += v;
    return s;
  }

  totals(): GlMemoryTotals {
    let textureBytes = 0;
    for (const t of this.tex.keys()) textureBytes += this.textureBytes(t);
    let bufferBytes = 0;
    for (const b of this.buf.values()) bufferBytes += b;
    let renderbufferBytes = 0;
    for (const b of this.rb.values()) renderbufferBytes += b;
    return {
      textures: this.tex.size,
      textureBytes,
      buffers: this.buf.size,
      bufferBytes,
      renderbuffers: this.rb.size,
      renderbufferBytes,
    };
  }

  private targetSlot(target: number): number {
    // TEXTURE_2D, CUBE_MAP (and its faces), 3D, 2D_ARRAY
    if (target === 0x0de1) return 0;
    if (target === 0x8513 || (target >= 0x8515 && target <= 0x851a)) return 1;
    if (target === 0x806f) return 2;
    if (target === 0x8c1a) return 3;
    return 4;
  }

  private bound(target: number): WebGLTexture | null {
    return this.boundTex.get(this.unit * 16 + this.targetSlot(target)) ?? null;
  }

  private rec(t: WebGLTexture): TexRecord {
    let r = this.tex.get(t);
    if (!r) {
      r = { levels: new Map(), storage: 0, genMips: 0 };
      this.tex.set(t, r);
    }
    return r;
  }

  private install(gl: GL): void {
    const wrap = <K extends keyof GL>(name: K, after: (args: unknown[]) => void, before = false) => {
      const orig = gl[name] as unknown as (...a: unknown[]) => unknown;
      if (typeof orig !== 'function') return;
      (gl as unknown as Record<string, unknown>)[name as string] = function (this: GL, ...args: unknown[]) {
        if (before) after(args);
        const r = orig.apply(gl, args);
        if (!before) after(args);
        return r;
      };
    };
    wrap('activeTexture', (a) => {
      this.unit = (a[0] as number) - 0x84c0;
    });
    wrap('bindTexture', (a) => {
      this.boundTex.set(this.unit * 16 + this.targetSlot(a[0] as number), (a[1] as WebGLTexture) ?? null);
    });
    wrap('deleteTexture', (a) => {
      if (a[0]) this.tex.delete(a[0] as WebGLTexture);
    });
    wrap('texStorage2D', (a) => {
      const t = this.bound(a[0] as number);
      if (!t) return;
      const [target, levels, fmt, w, h] = a as number[];
      const faces = target === 0x8513 ? 6 : 1;
      let s = 0;
      for (let l = 0; l < levels; l++) s += glLevelBytes(fmt, Math.max(1, w >> l), Math.max(1, h >> l));
      const r = this.rec(t);
      r.storage = s * faces;
      r.levels.clear();
      r.genMips = 0;
    });
    wrap('texStorage3D', (a) => {
      const t = this.bound(a[0] as number);
      if (!t) return;
      const [target, levels, fmt, w, h, d] = a as number[];
      let s = 0;
      for (let l = 0; l < levels; l++) {
        const dd = target === 0x806f ? Math.max(1, d >> l) : d;
        s += glLevelBytes(fmt, Math.max(1, w >> l), Math.max(1, h >> l), dd);
      }
      const r = this.rec(t);
      r.storage = s;
      r.levels.clear();
    });
    const level2d = (target: number, level: number, bytes: number) => {
      const t = this.bound(target);
      if (!t) return;
      const r = this.rec(t);
      if (r.storage) return; // immutable storage already counted
      r.levels.set(target * 64 + level, bytes);
    };
    wrap('texImage2D', (a) => {
      // (target, level, internalformat, width, height, border, format, type, src…) or
      // (target, level, internalformat, format, type, source) for DOM / ImageBitmap sources
      const target = a[0] as number;
      const level = a[1] as number;
      const fmt = a[2] as number;
      let w: number;
      let h: number;
      if (typeof a[3] === 'number' && typeof a[4] === 'number' && a.length >= 8) {
        w = a[3];
        h = a[4] as number;
      } else {
        const src = a[5] as { width?: number; height?: number } | undefined;
        w = src?.width ?? 0;
        h = src?.height ?? 0;
      }
      level2d(target, level, glLevelBytes(fmt, w, h));
    });
    wrap('texImage3D', (a) => {
      const [target, level, fmt, w, h, d] = a as number[];
      level2d(target, level, glLevelBytes(fmt, w, h, d));
    });
    wrap('compressedTexImage2D', (a) => {
      const [target, level, fmt, w, h] = a as number[];
      level2d(target, level, glLevelBytes(fmt, w, h));
    });
    wrap('compressedTexImage3D', (a) => {
      const [target, level, fmt, w, h, d] = a as number[];
      level2d(target, level, glLevelBytes(fmt, w, h, d));
    });
    wrap('generateMipmap', (a) => {
      const t = this.bound(a[0] as number);
      if (!t) return;
      const r = this.rec(t);
      if (r.storage) return;
      const l0 = r.levels.get((a[0] as number) * 64) ?? 0;
      r.genMips = Math.round(l0 / 3);
    });
    wrap('bindBuffer', (a) => {
      this.boundBuf.set(a[0] as number, (a[1] as WebGLBuffer) ?? null);
    });
    wrap('deleteBuffer', (a) => {
      if (a[0]) this.buf.delete(a[0] as WebGLBuffer);
    });
    wrap('bufferData', (a) => {
      const b = this.boundBuf.get(a[0] as number);
      if (!b) return;
      const src = a[1] as number | ArrayBufferView | ArrayBuffer | null;
      let bytes = typeof src === 'number' ? src : (src?.byteLength ?? 0);
      // bufferData(target, view, usage, srcOffset, length)
      if (typeof a[4] === 'number' && src && typeof src !== 'number' && 'BYTES_PER_ELEMENT' in src)
        bytes = (a[4] as number) * (src as unknown as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT;
      this.buf.set(b, bytes);
    });
    wrap('bindRenderbuffer', (a) => {
      this.boundRb = (a[1] as WebGLRenderbuffer) ?? null;
    });
    wrap('deleteRenderbuffer', (a) => {
      if (a[0]) this.rb.delete(a[0] as WebGLRenderbuffer);
    });
    wrap('renderbufferStorage', (a) => {
      if (!this.boundRb) return;
      const [, fmt, w, h] = a as number[];
      this.rb.set(this.boundRb, glLevelBytes(fmt, w, h));
    });
    wrap('renderbufferStorageMultisample', (a) => {
      if (!this.boundRb) return;
      const [, samples, fmt, w, h] = a as number[];
      this.rb.set(this.boundRb, glLevelBytes(fmt, w, h) * Math.max(1, samples));
    });
  }
}
