/**
 * Post chain (unit 38): the scene renders linear HDR into a half-float target (MSAA, depth texture), then
 *   SSAO (optional, half or full res) → depth-aware blur
 *   bloom (optional): soft-knee prefilter at ½ res → 5-level down / up chain
 *   meter: centre-weighted log-average luminance (64×32 mip chain → 1×1, async read-back, ~2 frames late)
 *   composite: AO, exposure, bloom, tone curve (the map's Hable curve, else ACES + grade), vignette, sRGB,
 *   the map's grading LUT, dither → canvas (map look: post/look.ts).
 * Materials render untone-mapped into the target (three only tone-maps the default framebuffer), so
 * exposure and the curve live here. Disabled presets render straight to the canvas instead.
 */
import * as THREE from 'three';
import { registerTestHook } from '../../../test/r6test';
import type { PostPreset } from '../quality';
import { getPostLook, type HableParams, hable } from './look';
import {
  BLOOM_PRE_FRAG,
  BLUR_FRAG,
  COMPOSITE_FRAG,
  DOWN_FRAG,
  FS_VERT,
  LUM_FRAG,
  METER_FRAG,
  READBACK_FRAG,
  SSAO_FRAG,
  UP_FRAG,
} from './shaders';

export interface Grade {
  saturation: number;
  contrast: number;
  lift: THREE.Color;
  gain: THREE.Color;
  vignette: number;
}

export interface PostStats {
  enabled: boolean;
  msaa: number;
  ssao: number;
  bloom: boolean;
  size: [number, number];
  exposure: number;
  /** Last metered log2 average luminance of the HDR frame (before post exposure). */
  meterLog2?: number;
  /** Map look in use: the game's display chain (unit 57), the map's Hable curve (unit 53) or 'aces'. */
  tone: 'game' | 'hable' | 'aces';
  lut: boolean;
  /** Hable exposure scale (anchor of the metered key). */
  toneScale?: number;
}

/** Metered frame luminance and the caller's tag for that frame (e.g. the light scale in use). */
export interface MeterReading {
  luminance: number;
  tag: number;
  at: number;
  /** Chain frame the reading was metered on. */
  frame: number;
}

/**
 * Chain frames a reading stays current (read-back ~2 frames late). Counted in frames, not time: at a
 * low frame rate (a loaded GPU) a time limit dropped every reading and the rig fell back to its
 * estimate between frames (unit 53).
 */
export const METER_MAX_AGE_FRAMES = 8;

const METER_W = 64;
const METER_H = 32;

const BLOOM_LEVELS = 5;

function pass(frag: string, uniforms: Record<string, THREE.IUniform>): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: FS_VERT,
    fragmentShader: frag,
    uniforms,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

function rt(w: number, h: number, type: THREE.TextureDataType, format: THREE.PixelFormat = THREE.RGBAFormat) {
  const t = new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
    type,
    format,
    depthBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    generateMipmaps: false,
  });
  t.texture.colorSpace = THREE.NoColorSpace;
  return t;
}

export class PostPipeline {
  enabled = false;
  exposure = 1;
  bloomStrength = 0.06;
  bloomThreshold = 1.0;
  aoStrength = 0.55;
  aoRadius = 0.6;
  /**
   * Look-dev switches (engine.tune): use the map's tone curve / LUT when it has them. The tone curve is
   * decoded but off by default: without the game's exposure model (not decoded) the anchored curve
   * halves contrast and saturation against the map art (docs/units/47-lighting-match.md).
   */
  dataTone = true;
  dataLut = true;
  private hableKey: HableParams | null = null;
  private hableS = 1;
  readonly grade: Grade = {
    saturation: 1.04,
    contrast: 1.06,
    lift: new THREE.Color(0.004, 0.005, 0.008),
    gain: new THREE.Color(1, 0.99, 0.97),
    vignette: 0.18,
  };
  private preset: PostPreset = { enabled: false, msaa: 0, bloom: false, ssao: 0 };
  private w = 1;
  private h = 1;
  private hdr: THREE.WebGLRenderTarget | null = null;
  private ao: THREE.WebGLRenderTarget | null = null;
  private aoBlur: THREE.WebGLRenderTarget | null = null;
  private bloom: THREE.WebGLRenderTarget[] = [];
  private bloomUp: THREE.WebGLRenderTarget[] = [];
  private readonly quad: THREE.Mesh;
  private readonly cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private readonly ssaoMat: THREE.ShaderMaterial;
  private readonly blurMat: THREE.ShaderMaterial;
  private readonly preMat: THREE.ShaderMaterial;
  private readonly downMat: THREE.ShaderMaterial;
  private readonly upMat: THREE.ShaderMaterial;
  private readonly compMat: THREE.ShaderMaterial;
  private readonly lumMat: THREE.ShaderMaterial;
  private readonly meterMat: THREE.ShaderMaterial;
  private lumRT: THREE.WebGLRenderTarget | null = null;
  private meterRT: THREE.WebGLRenderTarget | null = null;
  private meterBuf = new Float32Array(4);
  private meterPending = false;
  /** Frames rendered through the chain (meter age). */
  private chainFrames = 0;
  private reading: MeterReading | null = null;
  private readonly black: THREE.DataTexture;
  private readonly white: THREE.DataTexture;
  private readonly readMat: THREE.ShaderMaterial;
  /** Light scale (`tag`) of the last frame drawn into the HDR target. */
  private lastTag = 1;
  private readonly unhook: () => void;

  constructor(private renderer: THREE.WebGLRenderer) {
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.quad.frustumCulled = false;
    this.black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    this.black.needsUpdate = true;
    this.white.needsUpdate = true;
    this.ssaoMat = pass(SSAO_FRAG, {
      tDepth: { value: null },
      projInv: { value: new THREE.Matrix4() },
      texel: { value: new THREE.Vector2() },
      radius: { value: 0.6 },
      pxPerUnit: { value: 1 },
      ortho: { value: 0 },
      intensity: { value: 1 },
    });
    this.blurMat = pass(BLUR_FRAG, {
      tAo: { value: null },
      tDepth: { value: null },
      texel: { value: new THREE.Vector2() },
      near: { value: 0.05 },
      far: { value: 2500 },
      ortho: { value: 0 },
    });
    this.preMat = pass(BLOOM_PRE_FRAG, {
      tColor: { value: null },
      texel: { value: new THREE.Vector2() },
      exposure: { value: 1 },
      threshold: { value: 1 },
    });
    this.downMat = pass(DOWN_FRAG, { tSrc: { value: null }, texel: { value: new THREE.Vector2() } });
    this.upMat = pass(UP_FRAG, {
      tSrc: { value: null },
      tBase: { value: null },
      texel: { value: new THREE.Vector2() },
      scatter: { value: 0.85 },
    });
    this.lumMat = pass(LUM_FRAG, {
      tColor: { value: null },
      texel: { value: new THREE.Vector2(1 / METER_W, 1 / METER_H) },
    });
    this.meterMat = pass(METER_FRAG, { tLum: { value: null }, level: { value: 6 } });
    this.compMat = pass(COMPOSITE_FRAG, {
      tColor: { value: null },
      tAo: { value: this.white },
      tBloom: { value: this.black },
      useAo: { value: 0 },
      aoStrength: { value: 0.55 },
      useBloom: { value: 0 },
      bloomStrength: { value: 0.06 },
      exposure: { value: 1 },
      saturation: { value: 1 },
      contrast: { value: 1 },
      lift: { value: new THREE.Color() },
      gain: { value: new THREE.Color(1, 1, 1) },
      vignette: { value: 0 },
      resolution: { value: new THREE.Vector2(1, 1) },
      useHable: { value: 0 },
      useGameTone: { value: 0 },
      hableA: { value: new THREE.Vector4() },
      hableB: { value: new THREE.Vector4() },
      useLut: { value: 0 },
      tLut: { value: this.black },
    });
    this.readMat = pass(READBACK_FRAG, {
      tColor: { value: null },
      cell: { value: new THREE.Vector2() },
      scale: { value: 1 },
    });
    this.unhook = registerTestHook('post.hdr', ((o?: { w?: number; h?: number }) =>
      this.readHdr(o?.w, o?.h)) as unknown as () => unknown);
  }

  /**
   * e2e (unit 53): the last HDR frame box-filtered to w × h and divided by its light scale, i.e. scene
   * radiance in GI units before AO, bloom and the tone curve. Rows top-down, rgb interleaved. Null on the
   * direct path.
   */
  readHdr(w = 160, h = 90): { w: number; h: number; tag: number; rgb: number[] } | null {
    if (!this.enabled || !this.hdr) return null;
    const t = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.FloatType,
      depthBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
    });
    const u = this.readMat.uniforms;
    u.tColor.value = this.hdr.texture;
    u.cell.value.set(1 / w, 1 / h);
    u.scale.value = 1 / Math.max(1e-12, this.lastTag);
    const prev = this.renderer.getRenderTarget();
    this.draw(this.readMat, t);
    const buf = new Float32Array(w * h * 4);
    this.renderer.readRenderTargetPixels(t, 0, 0, w, h, buf);
    this.renderer.setRenderTarget(prev);
    t.dispose();
    const rgb: number[] = new Array(w * h * 3);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = ((h - 1 - y) * w + x) * 4;
        const o = (y * w + x) * 3;
        rgb[o] = buf[i];
        rgb[o + 1] = buf[i + 1];
        rgb[o + 2] = buf[i + 2];
      }
    return { w, h, tag: this.lastTag, rgb };
  }

  configure(p: PostPreset): void {
    const changed =
      p.enabled !== this.preset.enabled ||
      p.msaa !== this.preset.msaa ||
      p.bloom !== this.preset.bloom ||
      p.ssao !== this.preset.ssao;
    this.preset = { ...p };
    this.enabled = p.enabled;
    if (changed) this.allocate();
  }

  /** Drawing-buffer size in pixels. */
  setSize(width: number, height: number): void {
    if (width === this.w && height === this.h) return;
    this.w = Math.max(1, Math.round(width));
    this.h = Math.max(1, Math.round(height));
    this.allocate();
  }

  private release() {
    this.hdr?.depthTexture?.dispose();
    this.hdr?.dispose();
    this.ao?.dispose();
    this.aoBlur?.dispose();
    for (const t of [...this.bloom, ...this.bloomUp]) t.dispose();
    this.lumRT?.dispose();
    this.meterRT?.dispose();
    this.lumRT = this.meterRT = null;
    this.reading = null;
    this.hdr = this.ao = this.aoBlur = null;
    this.bloom = [];
    this.bloomUp = [];
  }

  private allocate() {
    this.release();
    if (!this.preset.enabled) return;
    const { w, h } = this;
    const hdr = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.HalfFloatType,
      samples: this.preset.msaa,
      depthBuffer: true,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      generateMipmaps: false,
    });
    hdr.texture.colorSpace = THREE.NoColorSpace;
    if (this.preset.ssao) {
      hdr.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
      const s = this.preset.ssao;
      this.ao = rt(Math.round(w * s), Math.round(h * s), THREE.UnsignedByteType);
      this.aoBlur = rt(Math.round(w * s), Math.round(h * s), THREE.UnsignedByteType);
    }
    this.hdr = hdr;
    this.lumRT = new THREE.WebGLRenderTarget(METER_W, METER_H, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.meterRT = new THREE.WebGLRenderTarget(1, 1, {
      type: THREE.FloatType,
      depthBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      generateMipmaps: false,
    });
    if (this.preset.bloom) {
      let bw = Math.round(w / 2);
      let bh = Math.round(h / 2);
      for (let i = 0; i < BLOOM_LEVELS; i++) {
        this.bloom.push(rt(bw, bh, THREE.HalfFloatType));
        this.bloomUp.push(rt(bw, bh, THREE.HalfFloatType));
        bw = Math.max(1, Math.round(bw / 2));
        bh = Math.max(1, Math.round(bh / 2));
      }
    }
  }

  private draw(mat: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget | null) {
    this.quad.material = mat;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.quad, this.cam);
  }

  /** Latest exposure-meter reading (null on the direct path or before the first read-back). */
  meter(): MeterReading | null {
    const m = this.reading;
    return m && this.chainFrames - m.frame <= METER_MAX_AGE_FRAMES ? m : null;
  }

  private measure(color: THREE.Texture, tag: number) {
    if (!this.lumRT || !this.meterRT || this.meterPending) return;
    this.lumMat.uniforms.tColor.value = color;
    this.draw(this.lumMat, this.lumRT);
    this.meterMat.uniforms.tLum.value = this.lumRT.texture;
    this.meterMat.uniforms.level.value = Math.ceil(Math.log2(Math.max(METER_W, METER_H)));
    this.draw(this.meterMat, this.meterRT);
    const r = this.renderer as THREE.WebGLRenderer & {
      readRenderTargetPixelsAsync?: (
        rt: THREE.WebGLRenderTarget,
        x: number,
        y: number,
        w: number,
        h: number,
        buf: Float32Array,
      ) => Promise<Float32Array>;
    };
    if (!r.readRenderTargetPixelsAsync) return;
    this.meterPending = true;
    const rt = this.meterRT;
    const frame = this.chainFrames;
    r.readRenderTargetPixelsAsync(rt, 0, 0, 1, 1, this.meterBuf)
      .then((b) => {
        if (rt === this.meterRT && Number.isFinite(b[0]) && b[1] > 0)
          this.reading = { luminance: 2 ** b[0], tag, at: performance.now(), frame };
      })
      .catch(() => undefined)
      .finally(() => {
        this.meterPending = false;
      });
  }

  /**
   * The target `render` draws the scene into (null = the canvas). three keys programs on it (linear output
   * and no tone mapping into the HDR target), so pre-compiles must use it too.
   */
  sceneTarget(): THREE.WebGLRenderTarget | null {
    return this.enabled && this.hdr ? this.hdr : null;
  }

  /**
   * Render the scene through the chain (or directly when disabled). `tag` is returned with the exposure
   * reading of this frame (the lighting rig passes its light scale).
   */
  render(
    scene: THREE.Scene,
    camera: THREE.Camera,
    tag = 1,
    prof?: { mark(label: string): void } | null,
  ): void {
    const r = this.renderer;
    prof?.mark('scene');
    if (!this.enabled || !this.hdr) {
      r.setRenderTarget(null);
      r.render(scene, camera);
      return;
    }
    const prevAutoClear = r.autoClear;
    this.lastTag = tag;
    this.chainFrames++;
    r.setRenderTarget(this.hdr);
    r.clear();
    r.render(scene, camera);
    r.autoClear = false;
    const color = this.hdr.texture;
    prof?.mark('post:meter');
    this.measure(color, tag);
    prof?.mark('post:ssao');
    // SSAO
    let aoTex: THREE.Texture = this.white;
    if (this.ao && this.aoBlur && this.hdr.depthTexture) {
      const cam = camera as THREE.PerspectiveCamera | THREE.OrthographicCamera;
      const ortho = (cam as THREE.OrthographicCamera).isOrthographicCamera === true;
      const u = this.ssaoMat.uniforms;
      u.tDepth.value = this.hdr.depthTexture;
      u.projInv.value.copy(cam.projectionMatrixInverse);
      u.texel.value.set(1 / this.ao.width, 1 / this.ao.height);
      u.radius.value = this.aoRadius;
      // pixels per metre: perspective = P[1][1] · h/2 / depth (depth divided in shader); ortho = P[1][1] · h/2
      u.pxPerUnit.value = cam.projectionMatrix.elements[5] * 0.5 * this.ao.height;
      u.ortho.value = ortho ? 1 : 0;
      u.intensity.value = 1;
      this.draw(this.ssaoMat, this.ao);
      const b = this.blurMat.uniforms;
      b.tAo.value = this.ao.texture;
      b.tDepth.value = this.hdr.depthTexture;
      b.texel.value.set(1 / this.ao.width, 1 / this.ao.height);
      b.near.value = cam.near;
      b.far.value = cam.far;
      b.ortho.value = ortho ? 1 : 0;
      this.draw(this.blurMat, this.aoBlur);
      aoTex = this.aoBlur.texture;
    }
    // bloom
    prof?.mark('post:bloom');
    let bloomTex: THREE.Texture = this.black;
    if (this.bloom.length) {
      const p = this.preMat.uniforms;
      p.tColor.value = color;
      p.texel.value.set(1 / this.w, 1 / this.h);
      p.exposure.value = this.exposure;
      p.threshold.value = this.bloomThreshold;
      this.draw(this.preMat, this.bloom[0]);
      for (let i = 1; i < this.bloom.length; i++) {
        const d = this.downMat.uniforms;
        d.tSrc.value = this.bloom[i - 1].texture;
        d.texel.value.set(1 / this.bloom[i - 1].width, 1 / this.bloom[i - 1].height);
        this.draw(this.downMat, this.bloom[i]);
      }
      let src = this.bloom[this.bloom.length - 1];
      for (let i = this.bloom.length - 2; i >= 0; i--) {
        const up = this.upMat.uniforms;
        up.tSrc.value = src.texture;
        up.tBase.value = this.bloom[i].texture;
        up.texel.value.set(1 / src.width, 1 / src.height);
        this.draw(this.upMat, this.bloomUp[i]);
        src = this.bloomUp[i];
      }
      bloomTex = src.texture;
    }
    prof?.mark('post:composite');
    const c = this.compMat.uniforms;
    c.tColor.value = color;
    c.tAo.value = aoTex;
    c.useAo.value = aoTex === this.white ? 0 : 1;
    c.aoStrength.value = this.aoStrength;
    c.tBloom.value = bloomTex;
    c.useBloom.value = bloomTex === this.black ? 0 : 1;
    c.bloomStrength.value = this.bloomStrength;
    c.exposure.value = this.exposure;
    c.saturation.value = this.grade.saturation;
    c.contrast.value = this.grade.contrast;
    c.lift.value.copy(this.grade.lift);
    c.gain.value.copy(this.grade.gain);
    c.vignette.value = this.grade.vignette;
    c.resolution.value.set(this.w, this.h);
    this.applyLook(c);
    this.draw(this.compMat, null);
    r.autoClear = prevAutoClear;
  }

  /** Map tone curve / LUT uniforms (post/look.ts); the ACES path and the unit-38 grade without them. */
  private applyLook(c: Record<string, THREE.IUniform>) {
    const look = getPostLook(this.renderer);
    // unit 57: the game's display chain whenever the map has lighting data (no Hable curve needed)
    const game = this.dataTone && !!look && look.curve === 'game';
    c.useGameTone.value = game ? 1 : 0;
    const h = this.dataTone && !game ? (look?.hable ?? null) : null;
    this.hableKey = h;
    this.hableS = h ? (look?.scale ?? 1) : 1;
    c.useHable.value = h ? 1 : 0;
    if (h) {
      c.hableA.value.set(h.a, h.b, h.c, h.d);
      c.hableB.value.set(h.e, h.f, 1 / hable(h, h.w), this.hableS);
    }
    const lut = this.dataLut ? (look?.lut ?? null) : null;
    c.useLut.value = lut ? 1 : 0;
    c.tLut.value = lut ?? this.black;
  }

  /**
   * Look-dev overrides: bloom, bloomThreshold, ao, aoRadius, saturation, contrast, vignette (unit-38 grade),
   * dataTone / dataLut (0 = ignore the map's tone curve / grading LUT).
   */
  setTune(p: Record<string, number>): void {
    if ('reset' in p) {
      Object.assign(this, { bloomStrength: 0.06, bloomThreshold: 1, aoStrength: 0.55, aoRadius: 0.6 });
      Object.assign(this.grade, { saturation: 1.04, contrast: 1.06, vignette: 0.18 });
      this.dataTone = true;
      this.dataLut = true;
    }
    const n = (k: string) => (typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] : undefined);
    this.bloomStrength = n('bloom') ?? this.bloomStrength;
    this.bloomThreshold = n('bloomThreshold') ?? this.bloomThreshold;
    this.aoStrength = n('ao') ?? this.aoStrength;
    this.aoRadius = n('aoRadius') ?? this.aoRadius;
    this.grade.saturation = n('saturation') ?? this.grade.saturation;
    this.grade.contrast = n('contrast') ?? this.grade.contrast;
    this.grade.vignette = n('vignette') ?? this.grade.vignette;
    if (n('dataTone') !== undefined) this.dataTone = n('dataTone') !== 0;
    if (n('dataLut') !== undefined) this.dataLut = n('dataLut') !== 0;
  }

  stats(): PostStats {
    return {
      enabled: this.enabled && !!this.hdr,
      msaa: this.preset.msaa,
      ssao: this.ao ? this.preset.ssao : 0,
      bloom: this.bloom.length > 0,
      size: [this.w, this.h],
      exposure: Math.round(this.exposure * 1e4) / 1e4,
      meterLog2: this.reading ? Math.round(Math.log2(this.reading.luminance) * 100) / 100 : undefined,
      tone: this.compMat.uniforms.useGameTone.value
        ? 'game'
        : this.compMat.uniforms.useHable.value
          ? 'hable'
          : 'aces',
      lut: this.compMat.uniforms.useLut.value === 1,
      toneScale: this.hableKey ? Math.round(this.hableS * 1e3) / 1e3 : undefined,
    };
  }

  dispose(): void {
    this.unhook();
    this.release();
    for (const m of [
      this.readMat,
      this.ssaoMat,
      this.blurMat,
      this.preMat,
      this.downMat,
      this.upMat,
      this.compMat,
      this.lumMat,
      this.meterMat,
    ])
      m.dispose();
    this.quad.geometry.dispose();
    this.black.dispose();
    this.white.dispose();
  }
}
