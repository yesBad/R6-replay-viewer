/**
 * Static sun shadow map as a cached static layer plus a breakables overlay (unit 112,
 * docs/units/112-shadow-refresh.md).
 *
 * The sun's shadow map is static (`shadowMap.autoUpdate = false`). A full refresh (map load, shadow fit or size,
 * quality, breakables toggle) culls every map instance at LOD0 (`all` pass) and draws the whole scene into it.
 * Destruction changed only the breakables, but each of its refreshes (at most one a second while playing, one per
 * seek) did the same full refresh: an `all` cull, thousands of depth draws at map scale, and a full re-cull for
 * the camera in the next frame.
 *
 * With the cache, a full refresh draws in two steps: the static map layer (map meshes that destruction never
 * changes) on its own, whose depth is copied into `base` (a depth renderbuffer of the shadow map's size), then
 * everything else on top (breakable groups and chunks, characters, devices). A destruction refresh copies `base`
 * back and draws only that second step: breakable groups through their own instance buffers (every instance whose
 * element stands, LOD0, as the `all` pass packs them), breakable chunks as the `all` pass shows them, and the rest
 * of the scene with the static map layer hidden. Depth is a minimum over the casters drawn and the copy is exact,
 * so the map is the one a full refresh draws; the camera's cull is left alone.
 *
 * Static map meshes: every mesh of an instanced group without breakable elements, and every merged chunk that is
 * not one of the destruction system's chunks. Anything else under the map root is redrawn on each refresh.
 * Breakable chunks never carry per-item LODs (map/batching.ts); a map where one does falls back to full refreshes.
 */
import * as THREE from 'three';
import type { ChunkRt, InstancedGroupRt } from './map/culling';

/** `engine.experiment({ shadowCache })`. */
export const shadowCacheFlags = { on: true };

export interface ShadowCacheSource {
  root: THREE.Object3D;
  groups: readonly InstancedGroupRt[];
  chunks: readonly ChunkRt[];
  /** The destruction system's chunks (`MapBreakables.chunks`). */
  breakableChunks: readonly { rt: ChunkRt }[];
}

export interface ShadowLayers {
  /** Map meshes that destruction never changes (hidden in the overlay). */
  statics: THREE.Object3D[];
  /** Instanced groups with breakable elements (redrawn through their own instance buffers). */
  groups: InstancedGroupRt[];
  /** Chunks the destruction state shows or hides. */
  chunks: ChunkRt[];
  /** The overlay can redraw every breakable as the `all` pass does. */
  ok: boolean;
}

/** Split a map's meshes into the static layer and the breakables (pure). */
export function splitShadowLayers(src: Omit<ShadowCacheSource, 'root'>): ShadowLayers {
  const statics: THREE.Object3D[] = [];
  const groups: InstancedGroupRt[] = [];
  const chunks: ChunkRt[] = [];
  let ok = true;
  for (const g of src.groups) {
    if (g.elems) groups.push(g);
    else for (const l of g.lods) for (const m of l.meshes) statics.push(m);
  }
  const dyn = new Set<ChunkRt>(src.breakableChunks.map((c) => c.rt));
  for (const c of src.chunks) {
    if (dyn.has(c) || c.mesh.geometry.getAttribute('r6Elem')) {
      chunks.push(c);
      if (c.lod) ok = false;
    } else statics.push(c.mesh);
  }
  return { statics, groups, chunks, ok };
}

/**
 * The instances the `all` cull pass draws of a group (LOD0): every instance but those of hidden elements; none of
 * a `breakable` group while breakables are off. Writes their matrices to `out` and returns the count.
 */
export function packAllInstances(g: InstancedGroupRt, showBreakables: boolean, out: Float32Array): number {
  if (g.category === 'breakable' && !showBreakables) return 0;
  const ge = g.elems;
  const gv = g.elemVisible;
  const src = g.matrices;
  let n = 0;
  for (let i = 0; i < g.count; i++) {
    if (ge && gv) {
      const e = ge[i];
      if (e >= 0 && gv[e] === 0) continue;
    }
    out.set(src.subarray(i * 16, i * 16 + 16), n * 16);
    n++;
  }
  return n;
}

/** Whether the `all` cull pass draws a chunk. */
export function chunkDrawnInAll(c: ChunkRt, showBreakables: boolean): boolean {
  return !((c.category === 'breakable' && !showBreakables) || c.stateHidden);
}

type ShadowRender = (lights: THREE.Light[], scene: THREE.Object3D, camera: THREE.Camera) => void;

/** Instance buffer and LOD0 stand-ins of one breakable group (drawn only into the shadow map). */
interface GroupProxy {
  group: InstancedGroupRt;
  attr: THREE.InstancedBufferAttribute;
  meshes: { src: THREE.InstancedMesh; proxy: THREE.InstancedMesh }[];
}

export interface ShadowCacheStats {
  /** Full refreshes that rebuilt the static layer; overlay-only refreshes; fallbacks to a plain full refresh. */
  full: number;
  partial: number;
  plain: number;
  /** CPU ms of the last full / overlay refresh (three's shadow render calls, copies included). */
  fullMs: number;
  partialMs: number;
  /** Map meshes in the static layer, breakable groups / chunks redrawn by the overlay. */
  statics: number;
  groups: number;
  chunks: number;
  /** The static layer matches the shadow map now (an overlay refresh can run). */
  valid: boolean;
  /** Bytes of the static layer's depth copy. */
  bytes: number;
}

export class StaticShadowCache {
  /** Map breakables shown (the map system's toggle; the `all` pass hides `breakable` groups without it). */
  showBreakables = true;
  readonly stats: ShadowCacheStats = {
    full: 0,
    partial: 0,
    plain: 0,
    fullMs: 0,
    partialMs: 0,
    statics: 0,
    groups: 0,
    chunks: 0,
    valid: false,
    bytes: 0,
  };
  private src: ShadowCacheSource | null = null;
  private layers: ShadowLayers | null = null;
  private staticSet = new Set<THREE.Object3D>();
  private proxies: GroupProxy[] | null = null;
  private readonly proxyRoot = new THREE.Group();
  private base: {
    fb: WebGLFramebuffer;
    rb: WebGLRenderbuffer;
    w: number;
    h: number;
    gl: WebGL2RenderingContext;
  } | null = null;
  /** The static layer in `base` is current for this shadow map texture. */
  private validFor: THREE.Texture | null = null;
  /** An overlay refresh found no static layer to start from: a full refresh must follow (`takeFailed`). */
  private failed = false;
  private hidden: THREE.Object3D[] = [];
  private hiddenVis: boolean[] = [];

  constructor(private readonly renderer: THREE.WebGLRenderer) {
    this.proxyRoot.name = 'shadowCacheProxies';
    this.proxyRoot.matrixAutoUpdate = false;
  }

  /** Whether the last overlay refresh failed (cleared). */
  takeFailed(): boolean {
    const f = this.failed;
    this.failed = false;
    return f;
  }

  /**
   * Bind a loaded map (null: none). Drops the static layer and its depth copy (a map loads again after a
   * context restore, whose GL objects are new).
   */
  bind(src: ShadowCacheSource | null): void {
    this.dropProxies();
    this.dropBase();
    this.src = src;
    this.layers = src ? splitShadowLayers(src) : null;
    this.staticSet = new Set(this.layers?.statics ?? []);
    this.validFor = null;
    const st = this.stats;
    st.statics = this.layers?.statics.length ?? 0;
    st.groups = this.layers?.groups.length ?? 0;
    st.chunks = this.layers?.chunks.length ?? 0;
    st.valid = false;
  }

  /** Forget the static layer (the next refresh must be a full one). */
  invalidate(): void {
    this.validFor = null;
    this.stats.valid = false;
  }

  /** An overlay refresh can replace a full one now (the switch, a bound map, a current static layer). */
  ready(shadow: THREE.LightShadow): boolean {
    const map = shadow.map;
    const ok =
      shadowCacheFlags.on &&
      !!this.layers?.ok &&
      !!map &&
      !!map.depthTexture &&
      this.validFor === map.depthTexture &&
      !!this.base &&
      this.base.w === map.width &&
      this.base.h === map.height &&
      this.base.gl === this.renderer.getContext() &&
      !!this.fbOf(map);
    this.stats.valid = ok;
    return ok;
  }

  /**
   * Run three's shadow render (`render`, bound to the shadow map) for `pass`: `full` right after an `all` cull
   * (rebuilds the static layer when the switch is on), `partial` an overlay refresh (`ready()` was true when it
   * was requested), anything else a plain render (and the static layer is stale).
   */
  render(
    render: ShadowRender,
    lights: THREE.Light[],
    scene: THREE.Object3D,
    camera: THREE.Camera,
    shadow: THREE.LightShadow,
    pass: 'full' | 'partial' | null,
  ): void {
    const layers = this.layers;
    const root = this.src?.root;
    const sm = this.renderer.shadowMap;
    const t0 = performance.now();
    const sunOnly = lights.length === 1 && (lights[0] as THREE.DirectionalLight).shadow === shadow;
    if (pass === 'partial') {
      if (layers && root && sunOnly && this.ready(shadow)) {
        this.overlay(render, lights, scene, camera, shadow, layers, 'restore');
        this.stats.partial++;
        this.stats.partialMs = performance.now() - t0;
      } else {
        // the map is culled for the camera: a plain render would miss what it hides. Keep the map as it is and
        // ask for a full refresh (`takeFailed`)
        sm.needsUpdate = false;
        this.failed = true;
      }
      return;
    }
    if (pass !== 'full' || !shadowCacheFlags.on || !layers?.ok || !root || !sunOnly) {
      this.invalidate();
      render(lights, scene, camera);
      this.stats.plain++;
      return;
    }
    // 1. the static layer alone (three clears the map first)
    const kids = root.children;
    try {
      for (const o of kids) if (!this.staticSet.has(o)) this.hide(o);
      render(lights, root, camera);
    } finally {
      this.restore();
    }
    // 2. everything else on top; the clear keeps the static layer and copies it to `base`
    sm.needsUpdate = true;
    this.overlay(render, lights, scene, camera, shadow, layers, 'save');
    this.stats.full++;
    this.stats.fullMs = performance.now() - t0;
  }

  /**
   * Draw the scene without the static map layer onto the shadow map. `restore`: the shadow map starts as `base`
   * (overlay refresh; breakable groups through their own instance buffers); `save`: it holds the static layer,
   * copied to `base` (the culler's `all` pass state draws the breakables).
   */
  private overlay(
    render: ShadowRender,
    lights: THREE.Light[],
    scene: THREE.Object3D,
    camera: THREE.Camera,
    shadow: THREE.LightShadow,
    layers: ShadowLayers,
    mode: 'restore' | 'save',
  ): void {
    const r = this.renderer;
    const clear = r.clear;
    const sm = r.shadowMap;
    const partial = mode === 'restore';
    let copied = false;
    // three's shadow render clears the map right after binding it (scissor test off, the map bound)
    r.clear = (...a: Parameters<typeof clear>) => {
      const map = shadow.map;
      copied = !!map && r.getRenderTarget() === map && this.copy(map, partial ? 'restore' : 'save');
      // no static layer to start from: an ordinary clear (the map lacks it until the full refresh asked below)
      if (!copied && partial) clear.apply(r, a);
    };
    try {
      for (const m of layers.statics) this.hide(m);
      if (partial) {
        const show = this.showBreakables;
        for (const g of layers.groups) for (const l of g.lods) for (const m of l.meshes) this.hide(m);
        for (const c of layers.chunks) this.setVisible(c.mesh, chunkDrawnInAll(c, show));
      }
      render(lights, scene, camera);
      if (partial) {
        const proxies = this.groupProxies(layers);
        if (proxies.children.length) {
          sm.needsUpdate = true;
          r.clear = () => {};
          render(lights, proxies, camera);
        }
      }
    } finally {
      r.clear = clear;
      this.restore();
    }
    if (copied && !partial) {
      this.validFor = shadow.map?.depthTexture ?? null;
      this.stats.valid = true;
    } else if (!copied) {
      this.invalidate();
      if (partial) this.failed = true;
    }
  }

  /** Stand-ins of the breakable groups' LOD0 meshes with the instances the `all` pass draws (parented to `proxyRoot`). */
  private groupProxies(layers: ShadowLayers): THREE.Group {
    const root = this.src?.root as THREE.Object3D;
    if (!this.proxies) {
      this.proxies = layers.groups.map((g) => {
        const attr = new THREE.InstancedBufferAttribute(new Float32Array(g.count * 16), 16);
        attr.setUsage(THREE.DynamicDrawUsage);
        const meshes = (g.lods[0]?.meshes ?? []).map((src) => {
          const proxy = new THREE.InstancedMesh(src.geometry, src.material, 0);
          proxy.instanceMatrix = attr;
          proxy.frustumCulled = false;
          proxy.matrixAutoUpdate = false;
          proxy.name = `${src.name}:shadow`;
          return { src, proxy };
        });
        return { group: g, attr, meshes };
      });
    }
    const pr = this.proxyRoot;
    pr.children.length = 0;
    // (inside the scene render: world matrices are current)
    const show = this.showBreakables;
    for (const p of this.proxies) {
      const n = packAllInstances(p.group, show, p.attr.array as Float32Array);
      if (!n) continue;
      p.attr.clearUpdateRanges();
      p.attr.addUpdateRange(0, n * 16);
      p.attr.needsUpdate = true;
      for (const { src, proxy } of p.meshes) {
        proxy.count = n;
        proxy.material = src.material;
        proxy.castShadow = src.castShadow;
        proxy.customDepthMaterial = src.customDepthMaterial;
        proxy.layers.mask = src.layers.mask;
        proxy.matrixWorld.multiplyMatrices(root.matrixWorld, src.matrix);
        pr.children.push(proxy); // no `add`: the stand-ins are never part of the scene (no added events)
      }
    }
    return pr;
  }

  /** The shadow map's GL framebuffer (three's), once three has set it up. */
  private fbOf(map: THREE.RenderTarget): WebGLFramebuffer | undefined {
    return (this.renderer.properties.get(map) as { __webglFramebuffer?: WebGLFramebuffer })
      .__webglFramebuffer;
  }

  /**
   * Copy depth between the shadow map and `base` (`save`: map → base), inside three's shadow render right after it
   * bound the map (`setRenderTarget`: GL's read and draw framebuffers are the map's). The binds are raw GL: three's
   * state cache does not follow the read binding through its own `FRAMEBUFFER` binds, so a cached read bind could
   * be skipped. The copy ends with the map bound as three left it. Returns false when it could not copy.
   */
  private copy(map: THREE.RenderTarget, dir: 'save' | 'restore'): boolean {
    const r = this.renderer;
    const gl = r.getContext() as WebGL2RenderingContext;
    const fb = this.fbOf(map);
    if (!fb) return false;
    const w = map.width;
    const h = map.height;
    if (!this.base || this.base.w !== w || this.base.h !== h || this.base.gl !== gl) {
      if (dir === 'restore') return false;
      this.dropBase();
      const rb = gl.createRenderbuffer();
      const bfb = gl.createFramebuffer();
      if (!rb || !bfb) return false;
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, w, h);
      gl.bindRenderbuffer(gl.RENDERBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, bfb);
      gl.framebufferRenderbuffer(gl.DRAW_FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
      this.base = { fb: bfb, rb, w, h, gl };
      this.stats.bytes = w * h * 4;
    }
    const base = this.base.fb;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, dir === 'save' ? fb : base);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dir === 'save' ? base : fb);
    gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
    // back to the map for both, as three's `setRenderTarget` left it (its cache says so)
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    return true;
  }

  private hide(o: THREE.Object3D): void {
    this.setVisible(o, false);
  }

  private setVisible(o: THREE.Object3D, v: boolean): void {
    if (o.visible === v) return;
    this.hidden.push(o);
    this.hiddenVis.push(o.visible);
    o.visible = v;
  }

  private restore(): void {
    const h = this.hidden;
    const v = this.hiddenVis;
    for (let i = h.length - 1; i >= 0; i--) h[i].visible = v[i];
    h.length = 0;
    v.length = 0;
  }

  private dropProxies(): void {
    for (const p of this.proxies ?? []) for (const { proxy } of p.meshes) proxy.dispose();
    this.proxies = null;
    this.proxyRoot.children.length = 0;
  }

  private dropBase(): void {
    const b = this.base;
    if (!b) return;
    if (b.gl === this.renderer.getContext()) {
      b.gl.deleteFramebuffer(b.fb);
      b.gl.deleteRenderbuffer(b.rb);
    }
    this.base = null;
    this.stats.bytes = 0;
    this.invalidate();
  }

  dispose(): void {
    this.bind(null);
    this.dropBase();
  }
}
