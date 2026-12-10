/**
 * Post chain (unit 38): the scene renders linear HDR into a half-float target (MSAA, depth texture), then
 *   SSAO (optional, half or full res) → depth-aware blur; unit 60: in first person over two depth layers, the
 *     world (kept by `keepWorldDepth` just before the viewmodel clears the depth buffer) and the arms and
 *     weapon (the frame's own depth, with the viewmodel's projection and a radius of its own)
 *   bloom (optional): soft-knee prefilter at ½ res → 5-level down / up chain
 *   meter: centre-weighted log-average luminance (64×32 mip chain → 1×1, async read-back, ~2 frames late)
 *   composite: AO, exposure, bloom, tone curve (the map's Hable curve, else ACES + grade), vignette, sRGB,
 *   the map's grading LUT, dither → canvas (map look: post/look.ts)
 *   edge smoothing (unit 107, presets with `fxaa`, the Low preset): composite → 8-bit target → EDGE_AA_FRAG →
 *     canvas, at full render scale (below it the upscale pass runs instead).
 * Materials render untone-mapped into the target (three only tone-maps the default framebuffer), so
 * exposure and the curve live here. Disabled presets render straight to the canvas instead.
 */
import * as THREE from 'three';
import { registerTestHook } from '../../../test/r6test';
import { FrameReadback, frameReadbackFlags, type ReadbackStats } from '../frameReadback';
import { EV_MAX, EV_MIN, EV_SCALE, GAME_EXPO_SCALE_LOG2 } from '../lightingExposure';
import { lookFlags } from '../lightingLook';
import type { PostPreset } from '../quality';
import { QUERY_RING, QueryReadback, type QueryReadbackStats } from '../queryReadback';
import { BLOOM_CURVE, bloomChainGain, WB_KELVIN, WB_REF_K, whiteBalanceMatrix } from './grade';
import { getPostLook, type HableParams, hable } from './look';
import {
  BLOOM_PRE_FRAG,
  BLUR_FRAG,
  COMPOSITE_FRAG,
  DOWN_FRAG,
  EDGE_AA_FRAG,
  FS_VERT,
  LUM_FRAG,
  METER_FRAG,
  READBACK_FRAG,
  SSAO_FRAG,
  UP_FRAG,
  UPSCALE_FRAG,
} from './shaders';

/** Unit 121: the chain with nothing in it, for a canvas without depth when a preset turns the chain off. */
const BARE_CHAIN: PostPreset = { enabled: true, msaa: 0, bloom: false, ssao: 0, fxaa: false };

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
  /** Unit 107: the edge-smoothing pass ran (Low preset, full render scale). */
  fxaa: boolean;
  size: [number, number];
  /** Dynamic resolution: the 3D frame's size (the scene, SSAO, bloom) as a share of `size` (1 = full). */
  renderScale: number;
  /** The 3D frame's size in pixels. */
  renderSize: [number, number];
  exposure: number;
  /** Last metered log2 average luminance of the HDR frame (before post exposure). */
  meterLog2?: number;
  /** Map look in use: the game's display chain (unit 57), the map's Hable curve (unit 53) or 'aces'. */
  tone: 'game' | 'hable' | 'aces';
  lut: boolean;
  /** Hable exposure scale (anchor of the metered key). */
  toneScale?: number;
  /** Unit 60: the last frame's SSAO had a viewmodel layer (first person). */
  vmAo?: boolean;
  /** Unit 113: the meter's read-back counters and timings since the chain was made (../frameReadback.ts). */
  readback?: ReadbackStats;
  /** Unit 113: the same for the occlusion-query read (`meterQuery`, ../queryReadback.ts). */
  queryReadback?: QueryReadbackStats;
}

/** Metered frame luminance and the caller's tag for that frame (e.g. the light scale in use). */
export interface MeterReading {
  luminance: number;
  tag: number;
  at: number;
  /** Chain frame the reading was metered on. */
  frame: number;
  /** Unit 113: performance.now() when it was metered (a camera cut counts the readings after it). */
  meteredAt: number;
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

/** Unit 60: the chain of each renderer, for the viewmodel's depth hook. */
const chains = new WeakMap<THREE.WebGLRenderer, PostPipeline>();

/**
 * Unit 60: called by the viewmodel's depth-clear hook (characters/viewmodel.ts) just before it clears the
 * depth buffer mid-frame. Keeps the world's depth (one depth blit) so the SSAO still sees the world, and
 * `vmProj` (the projection the arms and weapon are drawn with) for the viewmodel's own layer. Does nothing
 * outside the chain's scene pass (another target, SSAO off, the direct path).
 */
export function keepWorldDepth(renderer: THREE.WebGLRenderer, vmProj: THREE.Matrix4): void {
  chains.get(renderer)?.keepWorldDepth(vmProj);
}

/**
 * Look switch `meter` (lightingLook.ts): the log2 range of the HDR target the game's histogram covers, EV100
 * −10 … 21 in game units (bin = saturate((log2(5464 · Y) + 10) / 31), compute s00477), with the HDR target
 * at `tag` × GI units and game units = 2^GAME_EXPO_SCALE_LOG2 × GI units.
 */
export function meterRange(tag: number, scaleLog2 = GAME_EXPO_SCALE_LOG2): [number, number] {
  const o = Math.log2(Math.max(1e-30, tag)) - Math.log2(EV_SCALE) - scaleLog2;
  return [EV_MIN + o, EV_MAX + o];
}

/** Unit 46 switch (`engine.experiment({ postNoClip })`): full-screen passes draw without the scene's clip planes. */
export const postFlags = { noClip: true };
const NO_PLANES: THREE.Plane[] = [];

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
  /**
   * Power on the SSAO term: the composite's AO is lerp(1, ssao^power, aoStrength), the game's world-resolve form
   * (`SSAOProvider[4]`; its strengths and power are CPU constants, docs/research/lighting.md § Contrast). Research
   * only (engine.tune `aoPower`): the registered hub frames fit no other value.
   */
  aoPower = 1;
  aoRadius = 0.6;
  /**
   * Unit 60: SSAO radius (m) on the arms and weapon (their own depth layer). A rendering choice, not game
   * data: contact shading at the scale of fingers and receiver parts (the world's 0.6 m darkens a whole gun).
   */
  aoRadiusVm = 0.08;
  /**
   * Look-dev switches (engine.tune): use the map's tone curve / LUT when it has them. The tone curve is
   * decoded but off by default: without the game's exposure model (not decoded) the anchored curve
   * halves contrast and saturation against the map art (docs/units/47-lighting-match.md).
   */
  dataTone = true;
  dataLut = true;
  /** Unit 132: scale on the `gameBloom` intensity (engine.tune `bloomGain`; 0 = no bloom, research only). */
  bloomGain = 1;
  /** Unit 132: white-balance temperature for look switch `whiteBalance` (engine.tune `wbKelvin`; 0 = `WB_KELVIN`). */
  wbKelvin = 0;
  private wbAt = -1;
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
  /**
   * Unit 121: the canvas has a depth buffer (false with `leanCanvas`, ../renderWrapFlags.ts). Without one the
   * chain stays on when a preset turns it off, with no MSAA, bloom, SSAO or edge smoothing.
   */
  canvasDepth = true;
  /** Unit 121 (`renderWrap`): the HDR target is cleared once per frame, by the scene render's autoClear. */
  singleClear = true;
  /** Output (drawing-buffer) size. */
  private w = 1;
  private h = 1;
  /** Dynamic resolution (setRenderScale): the 3D frame's share of the output size, and that size. */
  private scale = 1;
  private rw = 1;
  private rh = 1;
  /** The display-encoded composite at the render size, upscaled to the canvas (scale < 1 only). */
  private ldr: THREE.WebGLRenderTarget | null = null;
  /** Unit 107: the display-encoded composite the edge-smoothing pass reads (`fxaa` presets, scale 1 only). */
  private aa: THREE.WebGLRenderTarget | null = null;
  /** RCAS strength of the upscale (exp2(−stops)). */
  sharpness = 0.5;
  private hdr: THREE.WebGLRenderTarget | null = null;
  private ao: THREE.WebGLRenderTarget | null = null;
  private aoBlur: THREE.WebGLRenderTarget | null = null;
  /** Unit 60: the world's depth from before the viewmodel's depth clear (SSAO on). */
  private worldDepth: THREE.WebGLRenderTarget | null = null;
  /** Unit 60: this frame kept the world's depth (a viewmodel layer), and the viewmodel's projection. */
  private vmLayer = false;
  private readonly vmProj = new THREE.Matrix4();
  private readonly vmProjInv = new THREE.Matrix4();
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
  private readonly upscaleMat: THREE.ShaderMaterial;
  private readonly aaMat: THREE.ShaderMaterial;
  private lumRT: THREE.WebGLRenderTarget | null = null;
  private meterRT: THREE.WebGLRenderTarget | null = null;
  private meterBuf = new Float32Array(4);
  private meterPending = false;
  /** The meter's read-backs, finished at the start of a frame (../frameReadback.ts). */
  private readonly readback: FrameReadback;
  /** Unit 113: the meter's read through occlusion queries (../queryReadback.ts). */
  private readonly queries: QueryReadback;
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
    this.readback = new FrameReadback(renderer);
    this.queries = new QueryReadback(renderer);
    this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2));
    this.quad.frustumCulled = false;
    this.black = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
    this.white = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    this.black.needsUpdate = true;
    this.white.needsUpdate = true;
    const layers = () => ({
      tDepth: { value: null },
      projInv: { value: new THREE.Matrix4() },
      tDepthVm: { value: null },
      projInvVm: { value: new THREE.Matrix4() },
      useVm: { value: 0 },
    });
    this.ssaoMat = pass(SSAO_FRAG, {
      ...layers(),
      texel: { value: new THREE.Vector2() },
      radius: { value: 0.6 },
      pxPerUnit: { value: 1 },
      radiusVm: { value: 0.08 },
      pxPerUnitVm: { value: 1 },
      ortho: { value: 0 },
      intensity: { value: 1 },
    });
    this.blurMat = pass(BLUR_FRAG, {
      ...layers(),
      tAo: { value: null },
      texel: { value: new THREE.Vector2() },
    });
    this.preMat = pass(BLOOM_PRE_FRAG, {
      tColor: { value: null },
      texel: { value: new THREE.Vector2() },
      exposure: { value: 1 },
      threshold: { value: 1 },
      curve: { value: new THREE.Vector3(0, BLOOM_CURVE.scale, BLOOM_CURVE.power) },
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
      gameMeter: { value: 0 },
      lgRange: { value: new THREE.Vector2(-20, 16) },
    });
    this.meterMat = pass(METER_FRAG, { tLum: { value: null }, level: { value: 6 } });
    this.compMat = pass(COMPOSITE_FRAG, {
      tColor: { value: null },
      tAo: { value: this.white },
      tBloom: { value: this.black },
      useAo: { value: 0 },
      aoStrength: { value: 0.55 },
      aoPower: { value: 1 },
      useBloom: { value: 0 },
      bloomStrength: { value: 0.06 },
      bloomGame: { value: new THREE.Vector4() },
      bloomNorm: { value: 1 },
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
      useWb: { value: 0 },
      wb: { value: new THREE.Matrix3() },
      dither: { value: 1 },
    });
    this.upscaleMat = pass(UPSCALE_FRAG, {
      tSrc: { value: null },
      outTexel: { value: new THREE.Vector2() },
      sharpness: { value: 0.5 },
    });
    this.aaMat = pass(EDGE_AA_FRAG, { tSrc: { value: null }, texel: { value: new THREE.Vector2() } });
    this.readMat = pass(READBACK_FRAG, {
      tColor: { value: null },
      cell: { value: new THREE.Vector2() },
      scale: { value: 1 },
    });
    this.unhook = registerTestHook('post.hdr', ((o?: { w?: number; h?: number }) =>
      this.readHdr(o?.w, o?.h)) as unknown as () => unknown);
    chains.set(renderer, this);
  }

  /** See the exported `keepWorldDepth` (unit 60). */
  keepWorldDepth(vmProj: THREE.Matrix4): void {
    const r = this.renderer;
    const dst = this.worldDepth;
    if (!dst || !this.hdr || this.vmLayer || r.getRenderTarget() !== this.hdr) return;
    const gl = r.getContext() as WebGL2RenderingContext;
    // the scene pass's framebuffer (the multisampled one with MSAA): its depth is the world's so far
    const cur = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    r.initRenderTarget(dst);
    const fb = (r.properties.get(dst) as { __webglFramebuffer?: WebGLFramebuffer }).__webglFramebuffer;
    if (!cur || !fb) return;
    const st = r.state;
    st.bindFramebuffer(gl.READ_FRAMEBUFFER, cur);
    st.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
    gl.blitFramebuffer(0, 0, this.rw, this.rh, 0, 0, this.rw, this.rh, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    st.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    st.bindFramebuffer(gl.DRAW_FRAMEBUFFER, cur);
    this.vmProj.copy(vmProj);
    this.vmProjInv.copy(vmProj).invert();
    this.vmLayer = true;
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

  /**
   * `keepMeter` (additive): keep the exposure meter's targets and last reading when the chain stays on (Target 60
   * fps' MSAA / SSAO steps): no exposure blip at a step, as with `setRenderScale`.
   */
  configure(preset: PostPreset, opts?: { keepMeter?: boolean }): void {
    // unit 121: a canvas without depth (`leanCanvas`) cannot take the scene directly: "off" keeps a bare chain
    const p = preset.enabled || this.canvasDepth ? preset : { ...BARE_CHAIN, enabled: true };
    const changed =
      p.enabled !== this.preset.enabled ||
      p.msaa !== this.preset.msaa ||
      p.bloom !== this.preset.bloom ||
      p.ssao !== this.preset.ssao ||
      !!p.fxaa !== !!this.preset.fxaa;
    const keepMeter = !!opts?.keepMeter && p.enabled && this.preset.enabled;
    this.preset = { ...p };
    this.enabled = p.enabled;
    if (changed) this.allocate(keepMeter);
  }

  /** Drawing-buffer size in pixels. */
  setSize(width: number, height: number): void {
    if (width === this.w && height === this.h) return;
    this.w = Math.max(1, Math.round(width));
    this.h = Math.max(1, Math.round(height));
    this.allocate();
  }

  /**
   * Dynamic resolution: render the 3D frame (scene, SSAO, bloom, composite) at `s` × the output size and upscale
   * it to the canvas (bilinear + RCAS, UPSCALE_FRAG). The HUD is DOM and the minimap has its own corner of the
   * canvas, so neither changes. Reallocates the chain's targets when the size changes (no program changes: the
   * targets keep their formats). Returns whether it changed.
   */
  setRenderScale(s: number): boolean {
    const next = Math.max(0.5, Math.min(1, Number.isFinite(s) ? s : 1));
    if (Math.abs(next - this.scale) < 1e-3) return false;
    this.scale = next;
    // the meter's targets and its last reading stay (a fixed 64 × 32 chain): no exposure blip at a step
    if (this.preset.enabled) this.allocate(true);
    return true;
  }

  get renderScale(): number {
    return this.scale;
  }

  private release(keepMeter = false) {
    this.hdr?.depthTexture?.dispose();
    this.hdr?.dispose();
    this.ao?.dispose();
    this.aoBlur?.dispose();
    this.ldr?.dispose();
    this.ldr = null;
    this.aa?.dispose();
    this.aa = null;
    this.worldDepth?.depthTexture?.dispose();
    this.worldDepth?.dispose();
    this.worldDepth = null;
    for (const t of [...this.bloom, ...this.bloomUp]) t.dispose();
    if (!keepMeter) {
      this.lumRT?.dispose();
      this.meterRT?.dispose();
      this.lumRT = this.meterRT = null;
      this.reading = null;
    }
    this.hdr = this.ao = this.aoBlur = null;
    this.bloom = [];
    this.bloomUp = [];
  }

  private allocate(keepMeter = false) {
    this.release(keepMeter);
    // the 3D frame's size (dynamic resolution); the output stays w × h
    const full = this.scale >= 0.999;
    this.rw = full ? this.w : Math.max(1, Math.round(this.w * this.scale));
    this.rh = full ? this.h : Math.max(1, Math.round(this.h * this.scale));
    if (!this.preset.enabled) return;
    const w = this.rw;
    const h = this.rh;
    if (!full) this.ldr = rt(w, h, THREE.HalfFloatType);
    // unit 107: 8 bits are enough, the composite dithers before it (linear filtering: the pass samples between pixels)
    else if (this.preset.fxaa && !this.preset.msaa) this.aa = rt(w, h, THREE.UnsignedByteType);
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
      // unit 60: same depth format as the scene's (a depth blit needs matching formats); R8 colour, unused
      this.worldDepth = new THREE.WebGLRenderTarget(w, h, {
        type: THREE.UnsignedByteType,
        format: THREE.RedFormat,
        depthBuffer: true,
        depthTexture: new THREE.DepthTexture(w, h, THREE.UnsignedIntType),
        generateMipmaps: false,
      });
    }
    this.hdr = hdr;
    this.lumRT ??= new THREE.WebGLRenderTarget(METER_W, METER_H, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      generateMipmaps: true,
      minFilter: THREE.LinearMipmapLinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this.meterRT ??= new THREE.WebGLRenderTarget(1, 1, {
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
    const r = this.renderer;
    this.quad.material = mat;
    r.setRenderTarget(target);
    // the overhead view's floor clip (renderer.clippingPlanes) is the scene's, not the full-screen passes':
    // drawn with it, every pass built a second, clipped program on the first overhead frame (spec 46
    // hitches: 6 programs, a 510 ms frame)
    const clip = r.clippingPlanes;
    if (postFlags.noClip && clip.length) r.clippingPlanes = NO_PLANES;
    try {
      r.render(this.quad, this.cam);
    } finally {
      r.clippingPlanes = clip;
    }
  }

  /** Latest exposure-meter reading (null on the direct path or before the first read-back). */
  meter(): MeterReading | null {
    const m = this.reading;
    return m && this.chainFrames - m.frame <= METER_MAX_AGE_FRAMES ? m : null;
  }

  private measure(color: THREE.Texture, tag: number) {
    // unit 113 (`meterQuery`): read through occlusion queries, never a round trip to the GPU process; a
    // reading per frame, up to QUERY_RING in flight (../queryReadback.ts)
    const query = frameReadbackFlags.on && frameReadbackFlags.query;
    if (!this.lumRT || !this.meterRT || this.meterPending) return;
    if (query && this.queries.size >= QUERY_RING) return;
    const lu = this.lumMat.uniforms;
    lu.tColor.value = color;
    lu.gameMeter.value = lookFlags.meter ? 1 : 0;
    const r = meterRange(tag);
    lu.lgRange.value.set(r[0], r[1]);
    this.draw(this.lumMat, this.lumRT);
    this.meterMat.uniforms.tLum.value = this.lumRT.texture;
    this.meterMat.uniforms.level.value = Math.ceil(Math.log2(Math.max(METER_W, METER_H)));
    this.draw(this.meterMat, this.meterRT);
    const rr = this.renderer as THREE.WebGLRenderer & {
      readRenderTargetPixelsAsync?: (
        rt: THREE.WebGLRenderTarget,
        x: number,
        y: number,
        w: number,
        h: number,
        buf: Float32Array,
      ) => Promise<Float32Array>;
    };
    const rt = this.meterRT;
    const frame = this.chainFrames;
    const meteredAt = performance.now();
    const takeLog2 = (l2: number | null) => {
      if (rt === this.meterRT && l2 !== null)
        this.reading = { luminance: 2 ** l2, tag, at: performance.now(), frame, meteredAt };
    };
    const take = (b: Float32Array | Uint8Array) => takeLog2(Number.isFinite(b[0]) && b[1] > 0 ? b[0] : null);
    const settle = () => {
      this.meterPending = false;
    };
    // the next frame meters again while this read is in flight
    if (query && this.queries.read(rt.texture, takeLog2)) return;
    if (frameReadbackFlags.on) {
      this.meterPending = this.readback.read(
        rt,
        0,
        0,
        1,
        1,
        this.meterBuf,
        (b) => {
          take(b);
          settle();
        },
        settle,
      );
      if (this.meterPending) return;
    }
    if (!rr.readRenderTargetPixelsAsync) return;
    this.meterPending = true;
    rr.readRenderTargetPixelsAsync(rt, 0, 0, 1, 1, this.meterBuf)
      .then((b) => take(b as Float32Array))
      .catch(() => undefined)
      .finally(settle);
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
    // unit 121: a canvas without depth never takes the scene directly (not even before the first preset)
    if (!this.canvasDepth && (!this.enabled || !this.hdr)) this.configure({ ...BARE_CHAIN, enabled: false });
    if (!this.enabled || !this.hdr) {
      r.setRenderTarget(null);
      r.render(scene, camera);
      return;
    }
    const prevAutoClear = r.autoClear;
    this.lastTag = tag;
    this.chainFrames++;
    r.setRenderTarget(this.hdr);
    // the scene render clears it too when autoClear is on (unit 121: once is enough)
    if (!this.singleClear || !r.autoClear) r.clear();
    this.vmLayer = false;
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
      // unit 60: first person = the kept world depth + the frame's own (arms and weapon only)
      const depth = this.hdr.depthTexture;
      const world = this.vmLayer && this.worldDepth?.depthTexture ? this.worldDepth.depthTexture : null;
      const setLayers = (u: Record<string, THREE.IUniform>) => {
        u.tDepth.value = world ?? depth;
        u.projInv.value.copy(cam.projectionMatrixInverse);
        u.tDepthVm.value = depth;
        u.projInvVm.value.copy(this.vmProjInv);
        u.useVm.value = world ? 1 : 0;
      };
      const u = this.ssaoMat.uniforms;
      setLayers(u);
      u.texel.value.set(1 / this.ao.width, 1 / this.ao.height);
      u.radius.value = this.aoRadius;
      // pixels per metre: perspective = P[1][1] · h/2 / depth (depth divided in shader); ortho = P[1][1] · h/2
      u.pxPerUnit.value = cam.projectionMatrix.elements[5] * 0.5 * this.ao.height;
      u.radiusVm.value = this.aoRadiusVm;
      u.pxPerUnitVm.value = this.vmProj.elements[5] * 0.5 * this.ao.height;
      u.ortho.value = ortho ? 1 : 0;
      u.intensity.value = 1;
      this.draw(this.ssaoMat, this.ao);
      const b = this.blurMat.uniforms;
      setLayers(b);
      b.tAo.value = this.ao.texture;
      b.texel.value.set(1 / this.ao.width, 1 / this.ao.height);
      this.draw(this.blurMat, this.aoBlur);
      aoTex = this.aoBlur.texture;
    }
    // bloom
    prof?.mark('post:bloom');
    let bloomTex: THREE.Texture = this.black;
    if (this.bloom.length) {
      const p = this.preMat.uniforms;
      p.tColor.value = color;
      p.texel.value.set(1 / this.rw, 1 / this.rh);
      p.exposure.value = this.exposure;
      p.threshold.value = this.bloomThreshold;
      p.curve.value.set(lookFlags.gameBloom ? 1 : 0, BLOOM_CURVE.scale, BLOOM_CURVE.power);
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
    c.aoPower.value = this.aoPower;
    c.tBloom.value = bloomTex;
    c.useBloom.value = bloomTex === this.black ? 0 : 1;
    c.bloomStrength.value = this.bloomStrength;
    // unit 132 (look switch gameBloom): the game's composite, the chain normalised to unit energy × the intensity
    c.bloomGame.value.set(
      lookFlags.gameBloom ? 1 : 0,
      BLOOM_CURVE.scale,
      BLOOM_CURVE.power,
      BLOOM_CURVE.intensity * this.bloomGain,
    );
    c.bloomNorm.value =
      1 / bloomChainGain(this.upMat.uniforms.scatter.value, this.bloom.length || BLOOM_LEVELS);
    c.exposure.value = this.exposure;
    c.saturation.value = this.grade.saturation;
    c.contrast.value = this.grade.contrast;
    c.lift.value.copy(this.grade.lift);
    c.gain.value.copy(this.grade.gain);
    c.vignette.value = this.grade.vignette;
    c.resolution.value.set(this.w, this.h);
    this.applyWhiteBalance(c);
    this.applyLook(c);
    if (this.ldr) {
      // dynamic resolution: composite at the render size, then upscale (and dither) to the canvas
      c.dither.value = 0;
      this.draw(this.compMat, this.ldr);
      prof?.mark('post:upscale');
      const u = this.upscaleMat.uniforms;
      u.tSrc.value = this.ldr.texture;
      u.outTexel.value.set(1 / this.w, 1 / this.h);
      u.sharpness.value = this.sharpness;
      this.draw(this.upscaleMat, null);
    } else if (this.aa) {
      // unit 107: composite (dithered) into the 8-bit target, then edge smoothing to the canvas
      c.dither.value = 1;
      this.draw(this.compMat, this.aa);
      prof?.mark('post:aa');
      const a = this.aaMat.uniforms;
      a.tSrc.value = this.aa.texture;
      a.texel.value.set(1 / this.w, 1 / this.h);
      this.draw(this.aaMat, null);
    } else {
      c.dither.value = 1;
      this.draw(this.compMat, null);
    }
    r.autoClear = prevAutoClear;
  }

  /**
   * Unit 132, look switch `whiteBalance`: the white-balance matrix of `wbKelvin` (engine.tune `wbKelvin`; 0 =
   * the switch's `WB_KELVIN`), recomputed only when the temperature changes.
   */
  private applyWhiteBalance(c: Record<string, THREE.IUniform>) {
    const k = this.wbKelvin > 0 ? this.wbKelvin : WB_KELVIN;
    const on = lookFlags.whiteBalance && Math.abs(k - WB_REF_K) > 1;
    c.useWb.value = on ? 1 : 0;
    if (on && k !== this.wbAt) {
      const m = whiteBalanceMatrix(k);
      (c.wb.value as THREE.Matrix3).set(m[0], m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]);
      this.wbAt = k;
    }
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
   * Look-dev overrides: bloom, bloomThreshold, ao, aoPower, aoRadius, aoRadiusVm (unit 60), saturation, contrast, vignette (unit-38 grade),
   * dataTone / dataLut (0 = ignore the map's tone curve / grading LUT), wbKelvin (unit 132, look switch
   * `whiteBalance`'s temperature), bloomGain (unit 132, `gameBloom`'s intensity scale).
   */
  setTune(p: Record<string, number>): void {
    if ('reset' in p) {
      Object.assign(this, {
        bloomStrength: 0.06,
        bloomThreshold: 1,
        aoStrength: 0.55,
        aoPower: 1,
        aoRadius: 0.6,
        aoRadiusVm: 0.08,
      });
      Object.assign(this.grade, { saturation: 1.04, contrast: 1.06, vignette: 0.18 });
      this.dataTone = true;
      this.dataLut = true;
      this.wbKelvin = 0;
      this.bloomGain = 1;
    }
    const n = (k: string) => (typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] : undefined);
    this.bloomStrength = n('bloom') ?? this.bloomStrength;
    this.bloomThreshold = n('bloomThreshold') ?? this.bloomThreshold;
    this.aoStrength = n('ao') ?? this.aoStrength;
    this.aoPower = n('aoPower') ?? this.aoPower;
    this.aoRadius = n('aoRadius') ?? this.aoRadius;
    this.aoRadiusVm = n('aoRadiusVm') ?? this.aoRadiusVm;
    this.grade.saturation = n('saturation') ?? this.grade.saturation;
    this.grade.contrast = n('contrast') ?? this.grade.contrast;
    this.grade.vignette = n('vignette') ?? this.grade.vignette;
    if (n('dataTone') !== undefined) this.dataTone = n('dataTone') !== 0;
    if (n('dataLut') !== undefined) this.dataLut = n('dataLut') !== 0;
    this.wbKelvin = n('wbKelvin') ?? this.wbKelvin;
    this.bloomGain = n('bloomGain') ?? this.bloomGain;
  }

  stats(): PostStats {
    return {
      enabled: this.enabled && !!this.hdr,
      msaa: this.preset.msaa,
      ssao: this.ao ? this.preset.ssao : 0,
      bloom: this.bloom.length > 0,
      fxaa: !!this.aa,
      size: [this.w, this.h],
      renderScale: Math.round(this.scale * 1e3) / 1e3,
      renderSize: [this.rw, this.rh],
      exposure: Math.round(this.exposure * 1e4) / 1e4,
      meterLog2: this.reading ? Math.round(Math.log2(this.reading.luminance) * 100) / 100 : undefined,
      tone: this.compMat.uniforms.useGameTone.value
        ? 'game'
        : this.compMat.uniforms.useHable.value
          ? 'hable'
          : 'aces',
      lut: this.compMat.uniforms.useLut.value === 1,
      toneScale: this.hableKey ? Math.round(this.hableS * 1e3) / 1e3 : undefined,
      vmAo: this.vmLayer && !!this.ao,
      readback: this.readback.stats(),
      queryReadback: this.queries.stats(),
    };
  }

  /** Finish the read-backs whose GPU work is done; the engine calls it first thing in a frame. */
  pollReadbacks(): void {
    this.readback.poll();
    this.queries.poll();
  }

  dispose(): void {
    this.readback.clear();
    this.queries.dispose();
    if (chains.get(this.renderer) === this) chains.delete(this.renderer);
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
      this.upscaleMat,
      this.aaMat,
    ])
      m.dispose();
    this.quad.geometry.dispose();
    this.black.dispose();
    this.white.dispose();
  }
}
