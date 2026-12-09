/**
 * Decal renderer state (unit 41). Owns a group under `ctx.world` (replay frame) with one InstancedMesh per
 * decal definition (flat quads) and one Mesh per conformed large decal. Visibility is a pure fold of the
 * round (`DecalTimeline`), recomputed only when the visible set changes, so seeking either way is exact.
 */
import type { DecalLibrary, MiscObject, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import type { EngineContext } from '../engine/context';
import { detectTextureCaps } from '../engine/map/textures';
import { qualityOf } from '../engine/quality';
import { warmFlags } from '../engine/warmFlags';
import { registerWarmup, trackWarmup } from '../engine/warmups';
import { CONFORM_MIN_EXTENT, type ConformedGeometry, ConformJob, type RaycastFn } from './conform';
import { atlasCell, type DecalFrame, decalFrame, frameMatrix, SURFACE_LIFT } from './frame';
import {
  DecalCatalog,
  DecalTextureStore,
  defaultFetchBytes,
  type FetchBytes,
  fetchDecalLibrary,
} from './library';
import { buildDecalMaterial, DECAL_RENDER_ORDER } from './material';
import {
  buildDecalModel,
  DEFAULT_DECAL_CAP,
  type DecalModel,
  type DecalModelStats,
  type DecalRecord,
  DecalTimeline,
  fadeAlpha,
} from './model';

/** Conform work per frame (ms). */
export const CONFORM_BUDGET_MS = 3;
/** Library fetch attempts per map load (~1.5 + 2.4 + 3.8 + 6.1 + 9.8 s). */
export const LIBRARY_ATTEMPTS = 6;

interface Placed {
  rec: DecalRecord;
  frame: DecalFrame;
  matrix: Float32Array;
  atlas: [number, number, number, number];
  depth: number;
  fade?: { in: number; hold: number; out: number };
  large: boolean;
}

interface Batch {
  def: string;
  material: THREE.MeshStandardMaterial;
  mesh: THREE.InstancedMesh;
  atlas: THREE.InstancedBufferAttribute;
  alpha: THREE.InstancedBufferAttribute;
  capacity: number;
  /** Placed indices drawn this refresh (instance order). */
  drawn: number[];
  timed: boolean;
}

interface Conformed {
  mesh: THREE.Mesh | null;
  rays: number;
  triangles: number;
  dropped: number;
}

export interface DecalSystemStats {
  library: 'loading' | 'missing' | 'loaded';
  mockLibrary: boolean;
  libraryDefs: number;
  model: DecalModelStats | null;
  /** Round decals whose definition is not in the library. */
  unknownDefs: number;
  /** Round decals whose definition has nothing drawable (normal-only decals). */
  undrawable: number;
  /** Distinct definitions in the round / with a material built. */
  roundDefs: number;
  materials: number;
  texturesLoaded: number;
  texturesPending: number;
  texturesFailed: number;
  textureBytes: number;
  time: number;
  visible: number;
  drawn: number;
  drawnConformed: number;
  hiddenBreakable: number;
  batches: number;
  conformed: number;
  conformQueue: number;
  conformRays: number;
  conformMs: number;
  refreshes: number;
  cap: number;
  mapLoaded: boolean;
  /** Library loaded, textures settled, conform queue empty. */
  settled: boolean;
  /** Unit 46: definitions compiled ahead / waiting for their textures. */
  warm?: { compiled: number; waiting: number };
}

export interface DecalSystemOptions {
  fetchBytes?: FetchBytes;
  cap?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class DecalSystem {
  readonly group = new THREE.Group();
  private catalog: DecalCatalog | null = null;
  private textures: DecalTextureStore | null = null;
  private libState: DecalSystemStats['library'] = 'loading';
  private libBuiltAt = '';
  private model: DecalModel | null = null;
  private timeline: DecalTimeline | null = null;
  private placed: Placed[] = [];
  private injected: MiscObject[] = [];
  private batches = new Map<string, Batch>();
  private materials = new Map<string, THREE.MeshStandardMaterial | null>();
  private conformed = new Map<number, Conformed>();
  private conformQueue: number[] = [];
  private job: { i: number; job: ConformJob } | null = null;
  private conformRays = 0;
  private conformMs = 0;
  private dirtyModel = true;
  private dirty = true;
  private lastKey = '';
  private visibleIdx: number[] = [];
  private timedVisible = false;
  private refreshes = 0;
  private hiddenBreakable = 0;
  private drawnConformed = 0;
  private breakableUids = new Set<string>();
  private alive = true;
  private polling = false;
  private readonly planeGeo = new THREE.PlaneGeometry(1, 1);
  /** Definitions of this round whose programs are not compiled yet (unit 46: compiled at load, ../engine/warmFlags.ts). */
  private warmDefs: string[] = [];
  private readonly warmed = new Set<string>();
  private warmGeo: THREE.BufferGeometry | null = null;
  private warmStats = { compiled: 0, waiting: 0 };
  private readonly offWarm: () => void;
  private readonly fetchBytes: FetchBytes;
  readonly cap: number;

  constructor(
    private readonly ctx: EngineContext,
    opts: DecalSystemOptions = {},
  ) {
    this.fetchBytes = opts.fetchBytes ?? defaultFetchBytes;
    this.cap = opts.cap ?? DEFAULT_DECAL_CAP;
    this.group.name = 'decals';
    ctx.world.add(this.group);
    this.offWarm = registerWarmup('decals', () => this.warmPending());
  }

  /**
   * Unit 94: decal warm-up items the loading screen waits for (engine/warmups.ts): the library's first fetch,
   * a model to rebuild, definitions whose textures are still loading (their compiles are tracked as well).
   * A missing library is not waited for: it retries in the background.
   */
  private warmPending(): number {
    if (!warmFlags.decals || !this.ctx.map || !this.alive) return 0;
    if (this.libState === 'loading' && this.polling) return 1;
    return (this.dirtyModel && this.catalog ? 1 : 0) + this.warmDefs.length;
  }

  // ── library ──

  /**
   * Fetch the library, retrying while it is missing (the main process builds it right after it ensures a map
   * scene). Only called once a map is loaded, when the library normally exists already: a missing file is a
   * 404 that Chromium logs as a console error, so the attempts are bounded (the next map / round retries).
   */
  async loadLibrary(attempts = LIBRARY_ATTEMPTS): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      let delay = 1500;
      for (let a = 0; a < attempts && this.alive; a++) {
        if (a) {
          await sleep(delay);
          delay = Math.min(15_000, delay * 1.6);
        }
        const lib = await fetchDecalLibrary(this.fetchBytes).catch(() => null);
        if (!this.alive) return;
        if (lib) {
          if (lib.builtAt !== this.libBuiltAt) this.setLibrary(lib);
          return;
        }
        if (this.libState !== 'loaded') this.libState = 'missing';
      }
    } finally {
      this.polling = false;
    }
  }

  setLibrary(lib: DecalLibrary): void {
    this.disposeRender();
    this.textures?.dispose();
    this.catalog = new DecalCatalog(lib);
    const q = qualityOf(this.ctx.settings);
    this.textures = new DecalTextureStore(this.catalog, {
      caps: detectTextureCaps(this.ctx.renderer),
      anisotropy: Math.min(q.anisotropy, this.ctx.renderer.capabilities.getMaxAnisotropy?.() ?? q.anisotropy),
      fetchBytes: this.fetchBytes,
    });
    this.libState = 'loaded';
    this.libBuiltAt = lib.builtAt;
    this.dirtyModel = true;
  }

  // ── inputs ──

  onRound(): void {
    this.dirtyModel = true;
    // a library rebuilt since (new install build) is picked up on the next round
    if (this.libState === 'loaded') void this.loadLibrary(1);
    // unit 99: a kept map sends no `map` event, so a library that was missing is tried again here
    else if (this.libState === 'missing' && this.ctx.map && this.ctx.round) void this.loadLibrary();
  }

  onMap(): void {
    this.breakableUids = new Set((this.ctx.map?.manifest.breakables ?? []).map((b) => b.entityUid));
    this.clearConformed();
    this.requeueConform();
    this.dirty = true;
    if (this.ctx.map && this.libState !== 'loaded') void this.loadLibrary();
  }

  inject(list: MiscObject[]): number {
    this.injected = list.slice();
    this.dirtyModel = true;
    return this.injected.length;
  }

  // ── model ──

  private rebuildModel(): void {
    this.dirtyModel = false;
    this.clearConformed();
    const round = this.ctx.round;
    const lib = this.catalog?.lib ?? null;
    if (!round && !this.injected.length) {
      this.model = null;
      this.timeline = null;
      this.placed = [];
      this.dirty = true;
      return;
    }
    const src = round ?? { events: [], misc: [], devices: [], tracks: [] };
    this.model = buildDecalModel(src, lib, this.injected);
    this.placed = this.model.decals.map((rec) => {
      const def = this.catalog?.defs.get(rec.def);
      const size = def?.size || 0.06;
      const frame = decalFrame(rec, size);
      const matrix = new Float32Array(16);
      frameMatrix(frame, matrix);
      const p: Placed = {
        rec,
        frame,
        matrix,
        atlas: atlasCell(def?.atlas ?? [1, 1], rec.seed),
        depth: def?.depth || 0.1,
        large: Math.max(frame.width, frame.height) >= CONFORM_MIN_EXTENT,
      };
      if (def?.fade) p.fade = def.fade;
      return p;
    });
    this.timeline = new DecalTimeline(this.model.decals, this.cap);
    if (warmFlags.decals)
      this.warmDefs = [...new Set(this.model.decals.map((r) => r.def))].filter((d) => !this.warmed.has(d));
    this.requeueConform();
    this.dirty = true;
  }

  private requeueConform(): void {
    this.conformQueue = [];
    for (let i = 0; i < this.placed.length; i++) {
      const p = this.placed[i];
      if (p.large && this.catalog?.plan(p.rec.def)) this.conformQueue.push(i);
    }
  }

  // ── materials ──

  /** Material for a definition; null = nothing to draw; undefined = textures still loading. */
  private materialFor(def: string): THREE.MeshStandardMaterial | null | undefined {
    if (this.materials.has(def)) return this.materials.get(def);
    const plan = this.catalog?.plan(def);
    if (!plan || !this.textures) {
      this.materials.set(def, null);
      return null;
    }
    const ids = plan.normal !== undefined ? [plan.map, plan.normal] : [plan.map];
    const store = this.textures;
    if (!ids.every((id) => store.has(id))) {
      for (const id of ids) {
        void store.load(id).then(() => {
          this.dirty = true;
        });
      }
      return undefined;
    }
    if (!store.get(plan.map)) {
      this.materials.set(def, null);
      return null;
    }
    const m = buildDecalMaterial(plan, {
      texture: (id) => store.get(id),
      aoStrength: qualityOf(this.ctx.settings).ao,
    });
    this.materials.set(def, m);
    return m;
  }

  private batchFor(def: string, material: THREE.MeshStandardMaterial, n: number): Batch {
    let b = this.batches.get(def);
    if (b && b.capacity >= n) return b;
    const capacity = Math.max(16, 2 ** Math.ceil(Math.log2(Math.max(1, n))));
    if (b) {
      this.group.remove(b.mesh);
      b.mesh.geometry.dispose();
      b.mesh.dispose();
    }
    // own copies: disposing a geometry frees its attributes' GL buffers
    const geo = this.planeGeo.clone();
    const atlas = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    const alpha = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1);
    atlas.setUsage(THREE.DynamicDrawUsage);
    alpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('aDecalAtlas', atlas);
    geo.setAttribute('aDecalAlpha', alpha);
    const mesh = new THREE.InstancedMesh(geo, material, capacity);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.count = 0;
    mesh.renderOrder = DECAL_RENDER_ORDER;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    mesh.name = `decals:${def}`;
    mesh.userData.decalDef = def;
    this.group.add(mesh);
    b = { def, material, mesh, atlas, alpha, capacity, drawn: [], timed: false };
    this.batches.set(def, b);
    return b;
  }

  // ── per frame ──

  update(): void {
    if (this.dirtyModel) this.rebuildModel();
    if (this.warmDefs.length) this.warmStep();
    const ctx = this.ctx;
    this.group.visible = !!ctx.map && !!this.timeline;
    if (!this.group.visible || !this.timeline) return;
    const showBreakables = ctx.settings.render?.showBreakables !== false;
    const key = `${this.timeline.keyAt(ctx.time)}|${showBreakables ? 1 : 0}`;
    if (this.dirty || key !== this.lastKey) {
      this.lastKey = key;
      this.dirty = false;
      this.refresh(showBreakables);
    }
    if (this.timedVisible) this.updateFades();
    if (this.job || this.conformQueue.length) this.conformStep();
  }

  private refresh(showBreakables: boolean): void {
    if (!this.timeline) return;
    this.refreshes++;
    const vis = this.timeline.visibleAt(this.ctx.time);
    this.hiddenBreakable = 0;
    this.visibleIdx = [];
    for (const i of vis) {
      const t = this.placed[i].rec.target;
      if (!showBreakables && t && this.breakableUids.has(t)) {
        this.hiddenBreakable++;
        continue;
      }
      this.visibleIdx.push(i);
    }
    const byDef = new Map<string, number[]>();
    for (const i of this.visibleIdx) {
      const d = this.placed[i].rec.def;
      const l = byDef.get(d);
      if (l) l.push(i);
      else byDef.set(d, [i]);
    }
    for (const b of this.batches.values()) {
      if (!byDef.has(b.def)) {
        b.mesh.count = 0;
        b.drawn = [];
      }
    }
    for (const c of this.conformed.values()) if (c.mesh) c.mesh.visible = false;
    this.timedVisible = false;
    this.drawnConformed = 0;
    for (const [def, list] of byDef) {
      const m = this.materialFor(def);
      if (!m) {
        const b = this.batches.get(def);
        if (b) b.mesh.count = 0;
        continue;
      }
      const flat: number[] = [];
      for (const i of list) {
        const c = this.conformed.get(i);
        if (c?.mesh) {
          c.mesh.visible = true;
          this.drawnConformed++;
        } else flat.push(i);
      }
      const b = this.batchFor(def, m, flat.length);
      b.drawn = flat;
      b.timed = false;
      const mat = b.mesh.instanceMatrix.array as Float32Array;
      const atlas = b.atlas.array as Float32Array;
      const alpha = b.alpha.array as Float32Array;
      for (let k = 0; k < flat.length; k++) {
        const p = this.placed[flat[k]];
        mat.set(p.matrix, k * 16);
        atlas.set(p.atlas, k * 4);
        alpha[k] = p.fade ? fadeAlpha(p.rec.t, p.fade, this.ctx.time) : 1;
        if (p.fade) b.timed = true;
      }
      if (b.timed) this.timedVisible = true;
      b.mesh.count = flat.length;
      b.mesh.instanceMatrix.needsUpdate = true;
      b.atlas.needsUpdate = true;
      b.alpha.needsUpdate = true;
      if (flat.length) b.mesh.computeBoundingSphere();
    }
  }

  private updateFades(): void {
    for (const b of this.batches.values()) {
      if (!b.timed) continue;
      const alpha = b.alpha.array as Float32Array;
      for (let k = 0; k < b.drawn.length; k++) {
        const p = this.placed[b.drawn[k]];
        alpha[k] = p.fade ? fadeAlpha(p.rec.t, p.fade, this.ctx.time) : 1;
      }
      b.alpha.needsUpdate = true;
    }
  }

  /**
   * Compile the programs of the round's decal definitions as soon as their textures are in (the flat batch's
   * InstancedMesh and the conformed Mesh), so the first decal of a kind does not build its lit program mid-play.
   */
  private warmStep(): void {
    const ctx = this.ctx;
    if (!ctx.map || !ctx.compilePrograms || !this.catalog) return;
    if (!warmFlags.decals) {
      this.warmDefs = [];
      return;
    }
    const root = new THREE.Group();
    const rest: string[] = [];
    for (const def of this.warmDefs) {
      const m = this.materialFor(def);
      if (m === undefined) {
        rest.push(def); // textures loading
        continue;
      }
      this.warmed.add(def);
      if (!m) continue;
      if (!this.warmGeo) {
        const g = this.planeGeo.clone();
        g.setAttribute('aDecalAtlas', new THREE.InstancedBufferAttribute(new Float32Array(4), 4));
        g.setAttribute('aDecalAlpha', new THREE.InstancedBufferAttribute(new Float32Array(1), 1));
        this.warmGeo = g;
      }
      const inst = new THREE.InstancedMesh(this.warmGeo, m, 1);
      inst.receiveShadow = true;
      const flat = new THREE.Mesh(this.warmGeo, m);
      flat.receiveShadow = true;
      root.add(inst, flat);
    }
    this.warmDefs = rest;
    this.warmStats.waiting = rest.length;
    if (!root.children.length) return;
    this.warmStats.compiled += root.children.length / 2;
    const p = ctx.compilePrograms(root, ctx.activeCamera ?? ctx.camera, {
      clipped: warmFlags.scene ? 'load' : 'later',
    });
    void trackWarmup('decals', p).catch(() => undefined);
  }

  // ── conform ──

  /**
   * Map raycast for conforming. The map's own accelerated raycaster (unit 24's MapRaycaster, exposed as
   * `map.root.userData.raycaster`, replay frame when the root sits at identity) costs microseconds; the
   * engine's `ctx.raycast` updates the whole world's matrices per ray (~1 ms on a real map), so it is
   * only the fallback.
   */
  private rayFn(): RaycastFn {
    const root = this.ctx.map?.root;
    const rc = root?.userData.raycaster as
      | {
          raycast?: (
            o: ArrayLike<number>,
            d: ArrayLike<number>,
            far: number,
          ) => { distance: number; point: Vec3 } | null;
        }
      | undefined;
    const identity =
      !!root &&
      root.position.lengthSq() === 0 &&
      root.quaternion.equals(new THREE.Quaternion()) &&
      root.scale.equals(new THREE.Vector3(1, 1, 1));
    if (rc && typeof rc.raycast === 'function' && identity)
      return (o, d, far) => rc.raycast?.(o, d, far) ?? null;
    return (o, d, far) => this.ctx.raycast(o, d, far);
  }

  private conformStep(): void {
    if (!this.ctx.map) return;
    const t0 = performance.now();
    const deadline = t0 + CONFORM_BUDGET_MS;
    const ray = this.rayFn();
    if (!this.job && this.conformQueue.length > 1) {
      // decals visible now first
      const now = new Set(this.visibleIdx);
      this.conformQueue.sort((a, b) => Number(now.has(b)) - Number(now.has(a)));
    }
    let tries = this.conformQueue.length + 1;
    while (performance.now() < deadline && tries-- > 0) {
      if (!this.job) {
        const i = this.conformQueue.shift();
        if (i === undefined) break;
        if (this.conformed.has(i)) continue;
        const m = this.materialFor(this.placed[i].rec.def);
        if (m === undefined) {
          this.conformQueue.push(i); // textures still loading: retry on a later frame
          continue;
        }
        if (m === null) {
          this.conformed.set(i, { mesh: null, rays: 0, triangles: 0, dropped: 0 });
          continue;
        }
        const p = this.placed[i];
        this.job = { i, job: new ConformJob(p.frame, p.depth, SURFACE_LIFT) };
      }
      const { i, job } = this.job;
      if (!job.step(ray, deadline)) break;
      this.job = null;
      this.conformRays += job.rays;
      const m = this.materialFor(this.placed[i].rec.def) ?? null;
      this.conformed.set(i, this.buildConformed(this.placed[i], job.result(), m));
      if (this.visibleIdx.includes(i)) this.dirty = true;
    }
    this.conformMs += performance.now() - t0;
  }

  private buildConformed(
    p: Placed,
    g: ConformedGeometry | null,
    m: THREE.MeshStandardMaterial | null,
  ): Conformed {
    if (!g || !m) return { mesh: null, rays: g?.rays ?? 0, triangles: 0, dropped: g?.dropped ?? 0 };
    const n = g.positions.length / 3;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(g.positions, 3));
    const normals = new Float32Array(n * 3);
    const atlas = new Float32Array(n * 4);
    const alpha = new Float32Array(n).fill(1);
    for (let k = 0; k < n; k++) {
      normals.set(p.frame.n, k * 3);
      atlas.set(p.atlas, k * 4);
    }
    geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(g.uvs, 2));
    geo.setAttribute('aDecalAtlas', new THREE.BufferAttribute(atlas, 4));
    geo.setAttribute('aDecalAlpha', new THREE.BufferAttribute(alpha, 1));
    geo.setIndex(new THREE.BufferAttribute(g.indices, 1));
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, m);
    mesh.renderOrder = DECAL_RENDER_ORDER;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.name = `decal:${p.rec.i}`;
    mesh.userData.decalIndex = p.rec.i;
    this.group.add(mesh);
    return { mesh, rays: g.rays, triangles: g.triangles, dropped: g.dropped };
  }

  private clearConformed(): void {
    this.job = null;
    for (const c of this.conformed.values()) {
      if (!c.mesh) continue;
      this.group.remove(c.mesh);
      c.mesh.geometry.dispose();
    }
    this.conformed.clear();
    this.conformRays = 0;
    this.conformMs = 0;
    this.dirty = true;
  }

  // ── introspection ──

  stats(): DecalSystemStats {
    const m = this.model?.stats ?? null;
    let unknownDefs = 0;
    let undrawable = 0;
    const defs = new Set<string>();
    if (this.catalog) {
      for (const p of this.placed) {
        defs.add(p.rec.def);
        const plan = this.catalog.plan(p.rec.def);
        if (plan === undefined) unknownDefs++;
        else if (plan === null) undrawable++;
      }
    }
    let drawn = 0;
    for (const b of this.batches.values()) drawn += b.mesh.count;
    let materials = 0;
    for (const v of this.materials.values()) if (v) materials++;
    let conformed = 0;
    for (const c of this.conformed.values()) if (c.mesh) conformed++;
    const tex = this.textures;
    return {
      library: this.libState,
      mockLibrary: !!this.catalog?.lib.mock,
      libraryDefs: this.catalog?.lib.defs.length ?? 0,
      model: m,
      unknownDefs,
      undrawable,
      roundDefs: defs.size,
      materials,
      texturesLoaded: tex?.loadedCount ?? 0,
      texturesPending: tex?.pendingCount ?? 0,
      texturesFailed: tex?.failed ?? 0,
      textureBytes: tex?.bytes ?? 0,
      time: this.ctx.time,
      visible: this.visibleIdx.length,
      drawn: drawn + this.drawnConformed,
      drawnConformed: this.drawnConformed,
      hiddenBreakable: this.hiddenBreakable,
      batches: this.batches.size,
      conformed,
      conformQueue: this.conformQueue.length + (this.job ? 1 : 0),
      conformRays: this.conformRays,
      warm: { ...this.warmStats },
      conformMs: Math.round(this.conformMs * 10) / 10,
      refreshes: this.refreshes,
      cap: this.cap,
      mapLoaded: !!this.ctx.map,
      settled:
        this.libState === 'loaded' &&
        !this.dirtyModel &&
        !this.dirty &&
        (tex?.pendingCount ?? 0) === 0 &&
        (!this.ctx.map || (this.conformQueue.length === 0 && !this.job)),
    };
  }

  /** Visible decals (debug / e2e framing), newest last. */
  visible(max = 100): Array<{
    i: number;
    t: number;
    def: string;
    pos: Vec3;
    normal: Vec3;
    width: number;
    height: number;
    target?: string;
    conformed: boolean;
    conform?: { rays: number; triangles: number; dropped: number };
    drawable: boolean;
  }> {
    return this.visibleIdx.slice(-max).map((i) => {
      const p = this.placed[i];
      return {
        i,
        t: p.rec.t,
        def: p.rec.def,
        pos: p.rec.pos,
        normal: p.rec.normal,
        width: p.frame.width,
        height: p.frame.height,
        target: p.rec.target,
        conformed: !!this.conformed.get(i)?.mesh,
        ...(this.conformed.has(i)
          ? (({ rays, triangles, dropped }) => ({ conform: { rays, triangles, dropped } }))(
              this.conformed.get(i) as Conformed,
            )
          : {}),
        drawable: !!this.catalog?.plan(p.rec.def),
      };
    });
  }

  /** All decals of the model (e2e: pick a time / place). */
  decals(): Array<{ i: number; t: number; removeAt: number | null; def: string; pos: Vec3; normal: Vec3 }> {
    return this.placed.map((p) => ({
      i: p.rec.i,
      t: p.rec.t,
      removeAt: Number.isFinite(p.rec.removeAt) ? p.rec.removeAt : null,
      def: p.rec.def,
      pos: p.rec.pos,
      normal: p.rec.normal,
    }));
  }

  // ── teardown ──

  private disposeRender(): void {
    this.clearConformed();
    for (const b of this.batches.values()) {
      this.group.remove(b.mesh);
      b.mesh.geometry.dispose();
      b.mesh.dispose();
    }
    this.batches.clear();
    for (const m of this.materials.values()) m?.dispose();
    this.materials.clear();
    this.warmed.clear();
    this.dirty = true;
  }

  dispose(): void {
    this.alive = false;
    this.offWarm();
    this.disposeRender();
    this.textures?.dispose();
    this.textures = null;
    this.planeGeo.dispose();
    this.ctx.world.remove(this.group);
  }
}
