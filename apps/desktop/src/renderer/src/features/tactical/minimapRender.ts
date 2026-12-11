/**
 * Minimap render path: the tactical system renders the real 3D map (floor-clipped at the followed
 * player's floor, section caps) top-down with an orthographic camera centred on the followed player and
 * rotated so their heading points up, ~30 Hz:
 *   1. scene (markers hidden) → linear HDR render target (MSAA)
 *   2. full-screen pass applying the main view's tone mapping (three's own GLSL chunk, picked from
 *      `renderer.toneMapping`) → sRGB render target
 *   3. markers on top, untone-mapped like in the overhead view
 * The sRGB pixels are read back asynchronously (PBO + fence, no stall) into the `<Minimap/>` canvas.
 *
 * `<Minimap/>` registers a sink (`attachMinimapSink`); `minimapHost` tells it whether an engine is
 * rendering (else it falls back to a 2D dot map).
 */
import type { FloorKey } from '@r6/shared';
import * as THREE from 'three';
import { minimapTuning, profileMark, profileResume } from '../engine/EngineProfile';
import { lightingUniforms } from '../engine/lightingShader';
import { clipWarmNeeded } from '../engine/pacingFlags';
import { MinimapTileCache, type TileFrame } from './minimapTiles';
import type { Vec2 } from './transforms';

export interface MinimapFrameInfo {
  /** Heading pointing up (radians, replay yaw). */
  yaw: number;
  floor?: FloorKey;
  centre: Vec2;
  /** −1 when the world root is mirrored (WORLD_ROOT_SCALE), else 1. */
  sx: number;
  frames: number;
}

export interface MinimapSink {
  canvas: HTMLCanvasElement;
  /** CSS px (square). */
  size: number;
  /** Metres from centre to edge. */
  range: number;
  onFrame?(info: MinimapFrameInfo): void;
}

// ── host registry (module-level; shared by the engine system and the React component) ──

const sinks = new Set<MinimapSink>();
const hostListeners = new Set<() => void>();
let hostActive = false;

export function attachMinimapSink(sink: MinimapSink): () => void {
  sinks.add(sink);
  return () => {
    sinks.delete(sink);
  };
}

/** The sink to render into this frame (last attached, still in the DOM). */
export function activeMinimapSink(): MinimapSink | undefined {
  let found: MinimapSink | undefined;
  for (const s of sinks) if (s.canvas.isConnected) found = s;
  return found;
}

export const minimapHost = {
  get active(): boolean {
    return hostActive;
  },
  set(active: boolean): void {
    if (hostActive === active) return;
    hostActive = active;
    for (const l of hostListeners) l();
  },
  subscribe(cb: () => void): () => void {
    hostListeners.add(cb);
    return () => hostListeners.delete(cb);
  },
};

// ── tone mapping pass ──

/** GLSL function in three's `tonemapping_pars_fragment` chunk for a renderer tone mapping mode. */
export function toneMappingFunction(mode: THREE.ToneMapping): string | null {
  switch (mode) {
    case THREE.LinearToneMapping:
      return 'LinearToneMapping';
    case THREE.ReinhardToneMapping:
      return 'ReinhardToneMapping';
    case THREE.CineonToneMapping:
      return 'CineonToneMapping';
    case THREE.ACESFilmicToneMapping:
      return 'ACESFilmicToneMapping';
    case THREE.AgXToneMapping:
      return 'AgXToneMapping';
    case THREE.NeutralToneMapping:
      return 'NeutralToneMapping';
    default:
      return null;
  }
}

function toneMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    name: 'tactical-minimap-tone',
    uniforms: { tHDR: { value: null }, toneMappingExposure: { value: 1 } },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = vec4(position.xy, 0.0, 1.0);
      }`,
    fragmentShader: /* glsl */ `
      uniform sampler2D tHDR;
      varying vec2 vUv;
      ${THREE.ShaderChunk.tonemapping_pars_fragment}
      void main() {
        vec3 c = texture2D(tHDR, vUv).rgb;
        #ifdef TONE_FN
        c = TONE_FN(c);
        #endif
        gl_FragColor = vec4(c, 1.0);
      }`,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

// ── floor cut as the near plane ──

const _d = new THREE.Vector3();
const _clear = new THREE.Color();
const _e = new THREE.Vector3();

/**
 * Camera near distance that cuts exactly like `planes` (one plane facing straight along the view
 * direction, camera on its clipped side), else null. The minimap's floor cut is such a plane (top-down
 * camera, horizontal cut). Clipping it with the near plane instead of a renderer clipping plane keeps the
 * same programs as the main view: a clipping plane is part of three's program key, so every material
 * switched to its clipped program and back around each minimap render, re-deriving all programs twice.
 * The scene is still drawn with the clipping plane when `minimapTuning.clipNext` says so: the engine sets
 * it after a render that showed something never drawn clipped (EngineClipWarm.ts ClipUse), and that
 * render draws again, clipped, right away. That first draw finishes the clipped programs (ANGLE completes
 * programs on first use) in the frame they first appear, as every render did before. Never drawn, they
 * would all take that cost on the first switch to the overhead view (real Outback: one 1.5 s frame
 * instead of 0.14 s); drawn on the next render only, it would land after the HUD minimap is shown
 * (entering first person: the viewmodel's clipped programs, ~0.5 s).
 */
export function nearPlaneCut(camera: THREE.Camera, planes: readonly THREE.Plane[]): number | null {
  if (planes.length !== 1) return null;
  const cam = camera as THREE.OrthographicCamera;
  if (!cam.isOrthographicCamera && !(camera as THREE.PerspectiveCamera).isPerspectiveCamera) return null;
  const p = planes[0];
  camera.updateMatrixWorld();
  camera.getWorldDirection(_d);
  const nl = p.normal.length();
  if (nl < 1e-9 || Math.abs(p.normal.dot(_d) / nl - 1) > 1e-6) return null;
  const dist = p.distanceToPoint(_e.setFromMatrixPosition(camera.matrixWorld)) / nl;
  if (dist >= 0) return null; // the eye is on the kept side: the plane is not a near cut
  const near = -dist;
  return near > cam.near && near < cam.far ? near : null;
}

// ── renderer ──

export interface MinimapRenderRequest {
  renderer: THREE.WebGLRenderer;
  scene: THREE.Scene;
  camera: THREE.OrthographicCamera;
  clipPlanes: THREE.Plane[];
  /** Drawn after tone mapping (markers); hidden during the scene pass. */
  overlay: THREE.Object3D | null;
  sink: MinimapSink;
  info: Omit<MinimapFrameInfo, 'frames'>;
  /**
   * The overhead look (`LightingRig.minimapLook`): exposure scale from the main view's adaptation to an
   * overhead view's, and the overhead ambient floor. Absent: the main view's exposure, no floor.
   */
  look?: { scale: number; floor: THREE.Color };
  /**
   * Draw the map from the tile cache (./minimapTiles.ts) instead of rendering the scene: the tactical system's
   * tile frame plus the followed position and the radius the rotated view covers. Absent: the scene pass.
   */
  tiles?: {
    frame: TileFrame;
    cx: number;
    cy: number;
    radius: number;
    /** Hide the static scene (what the tiles hold) for the dynamic pass on top; returns the undo. */
    hideStatic: () => () => void;
    /**
     * Depth range (camera near/far, world units) of the dynamic pass: from the floor clip down to the viewed
     * floor's base, so nothing above the cut or on a lower floor is drawn over the tiles (they have no depth).
     */
    slab: { near: number; far: number };
  };
}

/**
 * Scene render with the floor clip: as a near-plane cut when the plane faces the camera (cheaper), else a plane.
 * Returns the near distance the last draw cut at (null: it clipped with `planes`), so a pass over its depth can
 * draw with the same projection (unit 149).
 */
function renderClipped(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Object3D,
  camera: THREE.OrthographicCamera,
  planes: THREE.Plane[],
): number | null {
  // unit 133 (`clipUseAuto`): the clipped warm-up draw only while a view still draws the clipped programs
  const warm = minimapTuning.clipNext && clipWarmNeeded(minimapTuning.overheadNearCut);
  const cut = minimapTuning.nearCut && !warm ? nearPlaneCut(camera, planes) : null;
  const near0 = camera.near;
  renderer.clippingPlanes = cut === null ? planes : [];
  try {
    if (cut !== null) {
      camera.near = cut;
      camera.updateProjectionMatrix();
    }
    renderer.render(scene, camera);
  } finally {
    if (cut !== null) {
      camera.near = near0;
      camera.updateProjectionMatrix();
    }
  }
  // it showed something never drawn with the clipping plane (the engine sets clipNext after the render, so it is
  // read again here): draw it so now, in this frame, as every render did before (see nearPlaneCut)
  if (cut !== null && minimapTuning.clipNext && clipWarmNeeded(minimapTuning.overheadNearCut)) {
    renderer.clippingPlanes = planes;
    renderer.render(scene, camera);
    return null;
  }
  return cut;
}

/** Draw `object` with `camera` cut at `cut` (near distance) or, null, clipped with `planes` (no clear). */
function renderCutAs(
  renderer: THREE.WebGLRenderer,
  object: THREE.Object3D,
  camera: THREE.OrthographicCamera,
  planes: THREE.Plane[],
  cut: number | null,
): void {
  const near0 = camera.near;
  renderer.clippingPlanes = cut === null ? planes : [];
  try {
    if (cut !== null) {
      camera.near = cut;
      camera.updateProjectionMatrix();
    }
    renderer.render(object, camera);
  } finally {
    if (cut !== null) {
      camera.near = near0;
      camera.updateProjectionMatrix();
    }
  }
}

export class MinimapRenderer {
  private hdr: THREE.WebGLRenderTarget | null = null;
  private out: THREE.WebGLRenderTarget | null = null;
  private pixels = new Uint8Array(0);
  private image: ImageData | null = null;
  private quad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | null = null;
  private quadScene = new THREE.Scene();
  private quadCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  private toneFn: string | null | undefined;
  /** Objects drawn by the last dynamic pass over the tiles (e2e / profiling). */
  dynamicDraws = 0;
  dynamicNames: string[] = [];
  /** Unit 149: unlit-part passes drawn (e2e / profiling). */
  displayDraws = 0;
  /** Static map tiles (minimapTuning.tiles). */
  readonly tiles = new MinimapTileCache();
  /** MSAA scratch target a tile is rendered into before it is copied (resolved) into the tile texture. */
  private scratch: THREE.WebGLRenderTarget | null = null;
  private copy: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | null = null;
  private copyScene = new THREE.Scene();
  /** Copy of the finished minimap into the WebGL canvas (`drawToSink`). */
  private screen: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial> | null = null;
  private screenScene = new THREE.Scene();
  private vp = new THREE.Vector4();
  private busy = false;
  private last = Number.NEGATIVE_INFINITY;
  private gen = 0;
  frames = 0;
  /**
   * Minimum wall ms between renders: 15 Hz. Each render draws the whole map scene a second time (≈10 ms
   * for an 11M-triangle map), which at 30 Hz pulled the main view under 60 fps; the main view's frame
   * rate matters more than the minimap's refresh.
   */
  get interval(): number {
    return minimapTuning.interval;
  }

  /** True when a new minimap frame should be rendered now. */
  due(now: number): boolean {
    return !this.busy && this.interval > 0 && now - this.last >= this.interval;
  }

  private ensure(renderer: THREE.WebGLRenderer, w: number, scale: number) {
    if (!this.hdr || !this.out || this.out.width !== w) {
      this.hdr?.dispose();
      this.out?.dispose();
      this.gen++;
      const float = renderer.extensions.has('EXT_color_buffer_float');
      this.hdr = new THREE.WebGLRenderTarget(w, w, {
        samples: 4,
        type: float ? THREE.HalfFloatType : THREE.UnsignedByteType,
        depthBuffer: true,
      });
      this.out = new THREE.WebGLRenderTarget(w, w, {
        samples: 4,
        colorSpace: THREE.SRGBColorSpace,
        depthBuffer: false,
      });
      this.pixels = new Uint8Array(w * w * 4);
      this.image = null;
    }
    if (!this.quad) {
      this.quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), toneMaterial());
      this.quad.frustumCulled = false;
      this.quadScene.add(this.quad);
    }
    const fn = toneMappingFunction(renderer.toneMapping);
    const mat = this.quad.material;
    if (fn !== this.toneFn) {
      this.toneFn = fn;
      mat.defines = fn ? { TONE_FN: fn } : {};
      mat.needsUpdate = true;
    }
    mat.uniforms.tHDR.value = this.hdr.texture;
    mat.uniforms.toneMappingExposure.value = renderer.toneMappingExposure * scale;
    return { hdr: this.hdr, out: this.out };
  }

  /**
   * Render the static scene top-down into a tile texture: MSAA scratch target (with depth), then a copy into
   * the tile (no depth, no MSAA: 0.5 MB at 256 px). `prepare` hides the dynamic objects and returns the undo.
   *
   * Unit 149 (`display`): then the unlit objects (`display.object`, the section caps) alone, over black and the
   * scene's depth (the same projection: only where they showed), copied into `display.target`: the part of the tile
   * that does not scale with the adaptation (./minimapTiles.ts `tilesSplit`). A few draws. Returns whether that
   * unlit part was drawn.
   */
  renderTile(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Object3D,
    camera: THREE.OrthographicCamera,
    planes: THREE.Plane[],
    target: THREE.WebGLRenderTarget,
    prepare: () => () => void,
    display?: { object: THREE.Object3D; target: THREE.WebGLRenderTarget },
  ): boolean {
    const px = target.width;
    if (!this.scratch || this.scratch.width !== px) {
      this.scratch?.dispose();
      const float = renderer.extensions.has('EXT_color_buffer_float');
      this.scratch = new THREE.WebGLRenderTarget(px, px, {
        samples: 4,
        type: float ? THREE.HalfFloatType : THREE.UnsignedByteType,
        depthBuffer: true,
      });
    }
    if (!this.copy) {
      this.copy = new THREE.Mesh(
        new THREE.PlaneGeometry(2, 2),
        new THREE.ShaderMaterial({
          uniforms: { tSrc: { value: null } },
          vertexShader:
            'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
          fragmentShader:
            'uniform sampler2D tSrc; varying vec2 vUv; void main() { gl_FragColor = texture2D(tSrc, vUv); }',
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      this.copy.frustumCulled = false;
      this.copyScene.add(this.copy);
    }
    const undo = prepare();
    let cut: number | null = null;
    try {
      renderer.setRenderTarget(this.scratch);
      cut = renderClipped(renderer, scene, camera, planes);
    } finally {
      undo();
    }
    renderer.clippingPlanes = [];
    this.copy.material.uniforms.tSrc.value = this.scratch.texture;
    renderer.setRenderTarget(target);
    renderer.render(this.copyScene, this.quadCam);
    return display ? this.renderDisplay(renderer, camera, planes, cut, display) : false;
  }

  /** Unit 149: the unlit part of the tile just drawn (see `renderTile`). */
  private renderDisplay(
    renderer: THREE.WebGLRenderer,
    camera: THREE.OrthographicCamera,
    planes: THREE.Plane[],
    cut: number | null,
    display: { object: THREE.Object3D; target: THREE.WebGLRenderTarget },
  ): boolean {
    const scratch = this.scratch;
    const copy = this.copy;
    if (!scratch || !copy) return false;
    const autoClear = renderer.autoClear;
    renderer.getClearColor(_clear);
    const alpha = renderer.getClearAlpha();
    const shown = display.object.visible;
    try {
      renderer.setClearColor(0x000000, 0);
      if (!shown) {
        // nothing unlit: an empty unlit part
        renderer.setRenderTarget(display.target);
        renderer.clear(true, false, false);
        return true;
      }
      renderer.setRenderTarget(scratch);
      renderer.clear(true, false, false); // keep the scene's depth
      renderer.autoClear = false;
      // (the render resolves the MSAA scratch into its texture)
      renderCutAs(renderer, display.object, camera, planes, cut);
    } finally {
      renderer.autoClear = autoClear;
      renderer.setClearColor(_clear, alpha);
      renderer.clippingPlanes = [];
    }
    this.displayDraws++;
    copy.material.uniforms.tSrc.value = scratch.texture;
    renderer.setRenderTarget(display.target);
    renderer.render(this.copyScene, this.quadCam);
    return true;
  }

  /** Render one frame and schedule the read-back into the sink canvas. */
  render(req: MinimapRenderRequest, now: number): void {
    const { renderer, sink, overlay } = req;
    this.last = now;
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
    const w = Math.max(16, Math.round(sink.size * dpr));
    const { hdr, out } = this.ensure(renderer, w, req.look?.scale ?? 1);
    const prevTarget = renderer.getRenderTarget();
    const prevClip = renderer.clippingPlanes;
    const prevAutoClear = renderer.autoClear;
    const overlayWas = overlay?.visible ?? false;
    // the overhead ambient floor for the scene passes (the main view's, restored after)
    const floor = lightingUniforms.r6AmbientFloor.value;
    const floorWas = req.look ? floor.clone() : null;
    if (req.look) floor.copy(req.look.floor);
    profileMark('minimap');
    try {
      // 1. map → HDR: cached static tiles (a few quads), or the whole scene
      if (overlay) overlay.visible = false;
      renderer.autoClear = true;
      if (req.tiles && minimapTuning.tiles) {
        const { frame, cx, cy, radius } = req.tiles;
        this.tiles.prepare(frame, cx, cy, radius, now);
        renderer.clippingPlanes = [];
        renderer.setRenderTarget(hdr);
        renderer.render(this.tiles.scene, req.camera);
        // the moving things (characters, devices, effects) on top: the scene with the map hidden. Not in
        // icon mode (as the game's minimap): the markers stand for players, drones, cameras and projectiles,
        // and the placed gadgets are in the tiles
        if (minimapTuning.icons) {
          this.dynamicDraws = 0;
          this.dynamicNames = [];
        } else this.dynamicPass(req, req.tiles);
      } else {
        renderer.setRenderTarget(hdr);
        renderClipped(renderer, req.scene, req.camera, req.clipPlanes);
      }
      // 2. tone map → sRGB
      renderer.clippingPlanes = [];
      renderer.setRenderTarget(out);
      renderer.render(this.quadScene, this.quadCam);
      // 3. markers on top
      if (overlay && overlayWas) {
        overlay.visible = true;
        renderer.autoClear = false;
        renderer.render(overlay, req.camera);
      }
    } finally {
      if (floorWas) floor.copy(floorWas);
      if (overlay) overlay.visible = overlayWas;
      renderer.autoClear = prevAutoClear;
      renderer.setRenderTarget(prevTarget);
      renderer.clippingPlanes = prevClip;
      profileResume();
    }
    if (minimapTuning.draw && this.drawToSink(renderer, out, sink, w)) {
      this.frames++;
      sink.onFrame?.({ ...req.info, frames: this.frames });
      return;
    }
    const gen = this.gen;
    this.busy = true;
    const done = () => {
      this.busy = false;
    };
    const blit = () => {
      if (gen !== this.gen) return;
      this.blit(sink, w);
      this.frames++;
      sink.onFrame?.({ ...req.info, frames: this.frames });
    };
    renderer
      .readRenderTargetPixelsAsync(out, 0, 0, w, w, this.pixels)
      .then(blit, () => {
        if (gen !== this.gen) return;
        renderer.readRenderTargetPixels(out, 0, 0, w, w, this.pixels);
        blit();
      })
      .finally(done);
  }

  /**
   * Hand the finished minimap to the sink without a CPU read-back: draw it into the bottom-left corner of the
   * WebGL canvas's drawing buffer and copy that with the 2D canvas's `drawImage`, a GPU-side copy. The read-back
   * (`readRenderTargetPixelsAsync`) ends in `getBufferSubData`, a synchronous round trip that waits for the GPU
   * process to run every command queued so far, this frame's main view included: real Chalet R04, 3 % of the
   * wall time, 21 % when the GPU is the bottleneck. The main view covers the corner again later in this frame
   * (it draws the whole canvas), before the drawing buffer is presented. Returns false when it cannot (canvas
   * smaller than the minimap, no 2D context): the read-back path then runs.
   */
  private drawToSink(
    renderer: THREE.WebGLRenderer,
    out: THREE.WebGLRenderTarget,
    sink: MinimapSink,
    w: number,
  ): boolean {
    const gl = renderer.domElement;
    const c = sink.canvas;
    if (!c.isConnected || gl.width < w || gl.height < w) return false;
    if (c.width !== w || c.height !== w) {
      c.width = w;
      c.height = w;
    }
    const g = c.getContext('2d');
    if (!g) return false;
    if (!this.screen) {
      this.screen = new THREE.Mesh(
        new THREE.PlaneGeometry(2, 2),
        new THREE.ShaderMaterial({
          name: 'tactical-minimap-screen',
          uniforms: { tSrc: { value: null } },
          vertexShader:
            'varying vec2 vUv; void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
          // `out` is an sRGB target: sampling decodes to linear, the canvas (sRGB output) encodes it back
          fragmentShader:
            'uniform sampler2D tSrc; varying vec2 vUv; void main() { gl_FragColor = linearToOutputTexel(vec4(texture2D(tSrc, vUv).rgb, 1.0)); }',
          depthTest: false,
          depthWrite: false,
          toneMapped: false,
        }),
      );
      this.screen.frustumCulled = false;
      this.screenScene.add(this.screen);
    }
    this.screen.material.uniforms.tSrc.value = out.texture;
    const vp = renderer.getViewport(this.vp);
    const scissor = renderer.getScissorTest();
    const pr = renderer.getPixelRatio();
    const autoClear = renderer.autoClear;
    const target = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(null);
      renderer.autoClear = false;
      renderer.setScissorTest(false);
      renderer.setViewport(0, 0, w / pr, w / pr);
      renderer.render(this.screenScene, this.quadCam);
    } finally {
      renderer.setViewport(vp);
      renderer.setRenderTarget(target);
      renderer.setScissorTest(scissor);
      renderer.autoClear = autoClear;
    }
    // the corner's rows are bottom-up in the sink, as the read-back gave them (the canvas is flipped with CSS)
    g.setTransform(1, 0, 0, -1, 0, w);
    g.drawImage(gl, 0, gl.height - w, w, w, 0, 0, w, w);
    g.setTransform(1, 0, 0, 1, 0, 0);
    return true;
  }

  /** The scene with the static map hidden over the tiles (the live 3D pass of the non-icon mode). */
  private dynamicPass(req: MinimapRenderRequest, tiles: NonNullable<MinimapRenderRequest['tiles']>): void {
    const { renderer } = req;
    const undo = tiles.hideStatic();
    const cam = req.camera;
    const near0 = cam.near;
    const far0 = cam.far;
    try {
      renderer.autoClear = false;
      renderer.clearDepth();
      renderer.clippingPlanes = [];
      cam.near = Math.max(near0, tiles.slab.near);
      cam.far = Math.max(cam.near + 0.01, Math.min(far0, tiles.slab.far));
      cam.updateProjectionMatrix();
      renderer.render(req.scene, cam);
      const list = renderer.renderLists.get(req.scene, 0) as unknown as {
        opaque: { object: THREE.Object3D }[];
        transmissive: { object: THREE.Object3D }[];
        transparent: { object: THREE.Object3D }[];
      };
      const items = [...list.opaque, ...list.transmissive, ...list.transparent];
      this.dynamicDraws = items.length;
      const groups = new Map<string, number>();
      for (const i of items) {
        const k = topName(i.object);
        groups.set(k, (groups.get(k) ?? 0) + 1);
      }
      this.dynamicNames = [...groups.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 12)
        .map(([k, n]) => `${n} ${k}`);
    } finally {
      cam.near = near0;
      cam.far = far0;
      cam.updateProjectionMatrix();
      undo();
      renderer.autoClear = true;
    }
  }

  private blit(sink: MinimapSink, w: number): void {
    const c = sink.canvas;
    if (!c.isConnected) return;
    if (c.width !== w || c.height !== w) {
      c.width = w;
      c.height = w;
    }
    const g = c.getContext('2d');
    if (!g) return;
    if (!this.image || this.image.width !== w) this.image = g.createImageData(w, w);
    this.image.data.set(this.pixels);
    // rows come bottom-up; the canvas is flipped with CSS (scaleY(-1))
    g.putImageData(this.image, 0, 0);
  }

  dispose(): void {
    this.gen++;
    this.hdr?.dispose();
    this.out?.dispose();
    this.hdr = null;
    this.out = null;
    if (this.quad) {
      this.quad.geometry.dispose();
      this.quad.material.dispose();
      this.quadScene.remove(this.quad);
      this.quad = null;
    }
    this.toneFn = undefined;
    this.busy = false;
    this.tiles.clear();
    this.scratch?.dispose();
    this.scratch = null;
    if (this.screen) {
      this.screen.geometry.dispose();
      this.screen.material.dispose();
      this.screenScene.remove(this.screen);
      this.screen = null;
    }
    if (this.copy) {
      this.copy.geometry.dispose();
      this.copy.material.dispose();
      this.copyScene.remove(this.copy);
      this.copy = null;
    }
  }
}

/** The two top-most names under the world / scene of an object (e2e diagnostics: draws per subtree). */
function topName(o: THREE.Object3D): string {
  const parts: string[] = [];
  for (let c: THREE.Object3D | null = o; c?.parent; c = c.parent) {
    if (c.parent.name === 'world' || c.parent.type === 'Scene') {
      parts.unshift(c.name || c.type);
      break;
    }
    parts.unshift(c.name || c.type);
  }
  return parts.slice(0, 2).join('/');
}
