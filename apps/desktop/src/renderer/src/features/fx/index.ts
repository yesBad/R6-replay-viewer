/**
 * Gameplay visual effects (phase 4, unit 42): muzzle flashes and smoke wisps, bullet impact puffs, blood
 * mist, explosions (frag, impact, nitro, claymore, breach charges, gadget blasts), smoke grenade clouds that
 * block sight like the game, Smoke's gas, stun flashes with a first-person white-out, EMP bursts, fire,
 * Thermite's charge, concussion rings and debris bursts for explosive destruction.
 *
 * Driven by replay data only (timeline.ts). Every effect is a pure function of (now − start), so scrubbing
 * either way shows the right frame. Runs on the engine 'frame' event, after the camera controller and the
 * characters system (it reads their muzzle sprites), with one instanced draw for all particles, a fixed
 * pool of point lights and one full-screen overlay. Test hooks: `fx`, `fx.inject`, `fx.clear`,
 * `fx.opticalDepth`, `fx.decoded` (unit 50) and `fx.unit52` (A/B of unit 52's additions).
 */
import {
  type FxLibrary,
  lowerIndex,
  quatRotate,
  type RoundData,
  sampleQuat,
  sampleStep,
  sampleVec3,
  type Vec3,
} from '@r6/shared';
import * as THREE from 'three';
import { invoke } from '../../bridge';
import { markReady, registerTestHook } from '../../test/r6test';
import type { EngineContext } from '../engine/context';
import { registerSystem } from '../engine/registry';
import type { FxKind, Surface } from './catalog';
import { buildDecodedRecipes, withoutUnit52 } from './decoded';
import {
  blindAt,
  cloudDensityAt,
  cloudOpticalDepth,
  type EmitEnv,
  emitActive,
  emitMuzzleFlash,
  emitMuzzleWisp,
  eventLight,
  flashExposure,
  keyed,
  type MuzzlePose,
  meshMuzzleFlash,
  setMeshMuzzleFlash,
} from './emit';
import { type LoadedFxLibrary, loadFxLibrary } from './library';
import { CharacterMuzzles, muzzleAt, nearest } from './muzzle';
import { decodedRecipes, MUZZLE, muzzleLight, recipeOf, setDecodedRecipes } from './recipes';
import {
  LightPool,
  ParticleBatch,
  type PointLightReq,
  type SceneLight,
  ScreenOverlay,
  sampleSceneLight,
} from './render';
import { SpriteTable, setSprites, sprites } from './sprites';
import { activeAt, buildFxTimeline, durationOf, type FxEvent, type FxTimeline, fromEvents } from './timeline';

/** Library fetches per map load (1.5 s, 2.4 s apart); each miss is one console 404. */
const FX_LIBRARY_ATTEMPTS = 3;

export { fxForDevice, fxForName } from './catalog';
export type { FxEvent, FxTimeline } from './timeline';
export { activeAt, buildFxTimeline } from './timeline';

/** Particle cap (one instanced draw). */
export const MAX_PARTICLES = 4096;
const EYE = [1.64, 1.23, 0.66];
const INJECT_ID = 1_000_000;

export interface FxStats {
  events: number;
  counts: Partial<Record<FxKind, number>>;
  active: Partial<Record<FxKind, number>>;
  particles: number;
  dropped: number;
  lights: number;
  muzzleFlashes: number;
  wisps: number;
  overlay: { smoke: number; blind: number };
  atlasDone: boolean;
  atlasMs: number;
  frameMs: number;
  time: number;
  /** Particle data checksum of the last frame (same time + camera ⇒ same value). */
  checksum: string;
  /**
   * Unit 44: where the sprites come from — `game` (the install's particle textures, fx library in the
   * asset cache), `procedural` (unit 42's fallback atlas) or `loading`.
   */
  sprites: { source: 'game' | 'procedural' | 'loading'; count: number; cells: number; keys: string[] };
  /** Unit 50: recipes from the game's decoded emitters (`on` = in use; roles = kinds / impact surfaces). */
  decoded: { on: boolean; roles: string[] };
}

/** Unit 50 test hook result: the decoded recipes in use, with each layer's provenance and count. */
export interface FxDecodedInfo {
  on: boolean;
  roles: Record<
    string,
    { layers: { src: string; key: string; count: number; life: number[] }[]; cloud?: unknown }
  >;
}

export interface FxInjectSpec {
  kind: FxKind;
  t: number;
  pos: Vec3;
  normal?: Vec3;
  span?: number;
  /** Impact surface family (unit 44). */
  surface?: Surface;
}

const QUALITY_DENSITY: Record<string, number> = { low: 0.5, medium: 0.75, high: 1, ultra: 1 };

let live: FxSystem | null = null;

/**
 * Optical depth (density × metres) of the smoke / gas clouds active now between two replay-frame points:
 * > ~2 means the sight line is blocked. For other systems (aim lines, tactical) — 0 without a round.
 */
export function fxOpticalDepth(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
  return live ? live.opticalDepth(a, b) : 0;
}

class FxSystem {
  private tl: FxTimeline = fromEvents([]);
  private base: FxTimeline = fromEvents([]);
  /** The timeline whose destruction puffs carry their breakable's surface (unit 52). */
  private surfacesFor: FxTimeline | null = null;
  /** Puffs given their breakable's surface (cleared when unit 52 is switched off). */
  private surfaced: FxEvent[] = [];
  /** Test A/B: unit 52's additions on (default) or the unit 50 behaviour. */
  private use52 = true;
  private injected: FxEvent[] = [];
  private readonly batch = new ParticleBatch(MAX_PARTICLES);
  private readonly pool = new LightPool();
  private readonly overlay = new ScreenOverlay();
  private readonly muzzles = new CharacterMuzzles();
  private readonly active: FxEvent[] = [];
  private readonly ground = new Map<number, number>();
  private readonly reach = new Map<number, Float32Array>();
  private readonly sun = new Map<number, number>();
  private readonly exposure = new Map<string, number>();
  private readonly light: SceneLight = {
    sky: new THREE.Color(),
    ground: new THREE.Color(),
    sunColor: new THREE.Color(),
    sunDir: new THREE.Vector3(0, 1, 0),
  };
  private lightSampled = Number.NEGATIVE_INFINITY;
  private ready = false;
  private readonly sunReplay: Vec3 = [0, 0, 1];
  private readonly camPos: Vec3 = [0, 0, 0];
  private readonly flashSpots: Vec3[] = [];
  private offs: (() => void)[] = [];
  /** Unit 44: game sprite library (null: none yet → procedural sprites). */
  private library: LoadedFxLibrary | null = null;
  /** 'idle' until a map is loaded (mock: never leaves it), then 'loading' → 'loaded' | 'missing'. */
  private libState: 'idle' | 'loading' | 'loaded' | 'missing' = 'idle';
  /** Launch options say R6_MOCK (undefined until known). */
  private mock: boolean | undefined = undefined;
  private libraryAbort: AbortController | null = null;
  /** Unit 50: decoded recipes switched on (the `fx.decoded` hook turns them off for A/B shots). */
  private useDecoded = true;
  private st: Omit<
    FxStats,
    'events' | 'counts' | 'atlasDone' | 'atlasMs' | 'checksum' | 'sprites' | 'decoded'
  > = {
    active: {},
    particles: 0,
    dropped: 0,
    lights: 0,
    muzzleFlashes: 0,
    wisps: 0,
    overlay: { smoke: 0, blind: 0 },
    frameMs: 0,
    time: 0,
  };
  private readonly env: EmitEnv;

  constructor(private readonly ctx: EngineContext) {
    ctx.world.add(this.batch.mesh, this.pool.group);
    ctx.scene.add(this.overlay.mesh);
    this.env = {
      ground: (ev) => this.groundOf(ev),
      reach: (ev, i, dir, len) => this.reachOf(ev, i, dir, len),
      sunVis: (ev) => this.sunOf(ev),
      density: 1,
    };
    this.offs.push(
      ctx.on('round', (r) => this.setRound(r)),
      ctx.on('map', () => {
        this.clearSceneCaches();
        void this.loadLibrary();
      }),
      ctx.on('frame', () => {
        try {
          this.frame();
        } catch (e) {
          console.error('[fx] frame', e);
        }
      }),
      registerTestHook('fx', () => this.stats()),
      registerTestHook('fx.inject', ((specs: FxInjectSpec[]) =>
        this.inject(specs)) as unknown as () => unknown),
      registerTestHook('fx.clear', () => this.inject([], true)),
      registerTestHook('fx.opticalDepth', ((a: Vec3, b: Vec3) =>
        this.opticalDepth(a, b)) as unknown as () => unknown),
      registerTestHook('fx.events', () =>
        this.tl.events.map(({ id, kind, t, end, pos, span, source, player, surface, target }) => ({
          id,
          kind,
          t,
          end,
          pos,
          span,
          source,
          player,
          surface,
          target,
        })),
      ),
      // unit 52: fired-round times (the first `n` per player), for muzzle-flash shots
      registerTestHook('fx.shots', ((n = 5) =>
        this.tl.shots.flatMap((s, player) =>
          [...s.slice(0, n)].map((t) => ({ player, t })),
        )) as unknown as () => unknown),
      // unit 52: this frame's particles (position, size, tile, streak) and where their ends land on screen
      registerTestHook('fx.records', () => this.records()),
      // unit 52: a player's estimated muzzle pose at t (replay frame), to frame flashes from the side
      registerTestHook('fx.muzzlePose', ((player: number, t: number) =>
        this.ctx.round ? muzzleAt(this.ctx.round, player, t) : null) as unknown as () => unknown),
      registerTestHook('fx.viewpoint', ((id: number, dist?: number) =>
        this.viewpoint(id, dist)) as unknown as () => unknown),
      registerTestHook('fx.decoded', ((on?: boolean) => this.decoded(on)) as unknown as () => unknown),
      registerTestHook('fx.unit52', ((on?: boolean) => this.unit52(on)) as unknown as () => unknown),
    );
    this.setRound(ctx.round);
    invoke('app:getLaunchOptions').then(
      (o) => {
        this.mock = !!o.mock;
        void this.loadLibrary();
      },
      () => {
        this.mock = true; // no launch options: stay procedural
      },
    );
    live = this;
  }

  // ── sprites (unit 44) ──

  /**
   * Fetch the game sprite library once a map is loaded (unit 41's decal pattern). The main process builds it
   * (≈ 1 s) right after it ensures the map scene, so it normally exists by then; a missing file is a 404
   * that Chromium logs as a console error, so the attempts are bounded and the next round looks again.
   * R6_MOCK never writes a library (the procedural sprites are the mock): no fetch at all.
   */
  private async loadLibrary(attempts = FX_LIBRARY_ATTEMPTS): Promise<void> {
    if (this.mock !== false || !this.ctx.map || this.libraryAbort || this.libState === 'loaded') return;
    const abort = new AbortController();
    this.libraryAbort = abort;
    this.libState = 'loading';
    try {
      let delay = 1500;
      for (let a = 0; a < attempts; a++) {
        if (a) {
          await new Promise((r) => setTimeout(r, delay));
          delay *= 1.6;
        }
        if (abort.signal.aborted) return;
        const l = await loadFxLibrary(undefined, abort.signal).catch(() => null);
        if (abort.signal.aborted) return;
        if (l) {
          this.library = l;
          this.libState = 'loaded';
          this.batch.queueLibraryAtlas(
            l.atlas,
            l.lib.atlas.width,
            l.lib.atlas.grid,
            l.lib.atlas.rows ?? l.lib.atlas.grid,
          );
          return;
        }
      }
      this.libState = 'missing';
    } finally {
      if (this.libraryAbort === abort) this.libraryAbort = null;
    }
  }

  // ── data ──

  /**
   * Unit 52: a bullet or melee hit on a breakable puffs with that object's surface: its first surface
   * response (`MapBreakable.surfaceTypes`) the library resolved to a family (response → response table slot
   * 0 → effect set → FX entity → effect). Hits without a resolved response keep the default. Runs once per
   * timeline, after both the map and the library are in.
   */
  private applyBreakableSurfaces(): void {
    const surfaces = this.library?.lib.surfaces;
    const breakables = this.ctx.map?.manifest.breakables;
    if (!this.use52 || this.surfacesFor === this.base) return;
    if (!surfaces || !breakables || !this.base.events.length) return;
    this.surfacesFor = this.base;
    this.surfaced = [];
    const byUid = new Map(breakables.map((b) => [b.entityUid, b]));
    for (const ev of this.base.events) {
      if (ev.kind !== 'impactPuff' || ev.surface || !ev.target) continue;
      for (const r of byUid.get(ev.target)?.surfaceTypes ?? []) {
        const s = surfaces[r] as Surface | undefined;
        if (s) {
          ev.surface = s;
          this.surfaced.push(ev);
          break;
        }
      }
    }
  }

  private setRound(round: RoundData | null): void {
    // the library is built in the background after the first map scene: look again for each round
    if (this.libState === 'missing' && round) void this.loadLibrary(1);
    this.base = buildFxTimeline(round);
    this.injected = [];
    this.exposure.clear();
    this.clearSceneCaches();
    this.merge();
  }

  private merge(): void {
    this.tl = this.injected.length
      ? fromEvents(
          [...this.base.events, ...this.injected].sort((a, b) => a.t - b.t || a.id - b.id),
          [],
        )
      : this.base;
    if (this.injected.length) this.tl.shots = this.base.shots;
  }

  /** Test-only: add synthetic effects (e.g. a smoke cloud in the mock round, which has none). */
  private inject(specs: FxInjectSpec[], clear = false): number {
    if (clear) this.injected = [];
    for (const s of specs) {
      const span = s.span ?? (s.kind === 'fire' || s.kind === 'volcan' ? 9 : 0);
      this.injected.push({
        id: INJECT_ID + this.injected.length,
        kind: s.kind,
        t: s.t,
        end: s.t + durationOf(s.kind, span),
        pos: [...s.pos],
        normal: s.normal,
        surface: s.surface,
        span,
        source: 'test',
        priority: 0,
      });
    }
    this.merge();
    return this.injected.length;
  }

  private clearSceneCaches(): void {
    this.ground.clear();
    this.reach.clear();
    this.sun.clear();
    this.exposure.clear();
    this.muzzles.reset();
  }

  // ── static scene queries (cached per event: time-independent, so seeking stays exact) ──

  private hasMap(): boolean {
    return !!this.ctx.map;
  }

  private groundOf(ev: FxEvent): number {
    let g = this.ground.get(ev.id);
    if (g !== undefined) return g;
    g = ev.pos[2] - 0.05;
    if (this.hasMap()) {
      const hit = this.ctx.raycast([ev.pos[0], ev.pos[1], ev.pos[2] + 0.3], [0, 0, -1], 3);
      if (hit) g = hit.point[2];
    }
    this.ground.set(ev.id, g);
    return g;
  }

  private reachOf(ev: FxEvent, i: number, dir: Vec3, len: number): number {
    if (!this.hasMap()) return 1;
    let arr = this.reach.get(ev.id);
    if (!arr) {
      arr = new Float32Array(256).fill(Number.NaN);
      this.reach.set(ev.id, arr);
    }
    if (i >= arr.length) return 1;
    let r = arr[i];
    if (Number.isNaN(r)) {
      const g = this.groundOf(ev);
      const hit = this.ctx.raycast([ev.pos[0], ev.pos[1], g + 0.5], dir, len + 0.5);
      r = hit ? Math.max(0.08, Math.min(1, (hit.distance - 0.35) / len)) : 1;
      arr[i] = r;
    }
    return r;
  }

  private sunOf(ev: FxEvent): number {
    let s = this.sun.get(ev.id);
    if (s !== undefined) return s;
    s = 0;
    if (this.hasMap()) {
      const d = this.sunReplay;
      const hit = this.ctx.raycast([ev.pos[0], ev.pos[1], ev.pos[2] + 1.2], d, 120);
      s = hit ? 0 : 1;
    }
    this.sun.set(ev.id, s);
    return s;
  }

  // ── per frame ──

  private frame(): void {
    const t0 = performance.now();
    const ctx = this.ctx;
    const t = ctx.time;
    // the game atlas replaces the texture once the procedural tiles (its cells 0–15) are painted; the
    // sprite table switches on the same frame so particle cells always match the texture
    if (this.batch.buildAtlas() && this.library) {
      setSprites(new SpriteTable(this.library.lib));
      // unit 50: the game's decoded emitters replace the estimated recipes on the same frame
      if (this.useDecoded) setDecodedRecipes(buildDecodedRecipes(this.recipeLibrary(this.library.lib)));
    }
    this.applyBreakableSurfaces();
    if (!this.ready && this.batch.atlasDone && this.libState !== 'loading' && !this.batch.libraryPending) {
      this.ready = true;
      markReady('fx');
    }
    this.env.density = QUALITY_DENSITY[ctx.settings.render.quality] ?? 1;
    if (t0 - this.lightSampled > 1000) {
      this.lightSampled = t0;
      sampleSceneLight(ctx.scene, new Set<THREE.Object3D>([ctx.world]), this.light);
      this.batch.setSceneLight(this.light);
      const d = this.threeDirToReplay(this.light.sunDir);
      this.sunReplay[0] = d.x;
      this.sunReplay[1] = d.y;
      this.sunReplay[2] = d.z;
    }

    // camera in the replay frame (sorting, light weights, inside-smoke test)
    const cam = ctx.activeCamera;
    const cp = cam.getWorldPosition(new THREE.Vector3());
    const cf = cam.getWorldDirection(new THREE.Vector3());
    const fwd = this.threeDirToReplay(cf);
    ctx.world.worldToLocal(cp);
    this.camPos[0] = cp.x;
    this.camPos[1] = cp.y;
    this.camPos[2] = cp.z;
    this.batch.camPos.copy(cp);
    this.batch.mainCamera = cam;
    this.overlay.mainCamera = cam;
    this.batch.camFwd.copy(fwd);

    activeAt(this.tl, t, this.active);
    const lights: PointLightReq[] = [];
    this.batch.begin();
    // muzzles first (a handful of particles each): the cap only ever drops the least important events
    const muzzle = this.emitMuzzles(t, lights);
    emitActive(this.active, t, this.env, this.batch);
    const activeCount: Partial<Record<FxKind, number>> = {};
    for (const ev of this.active) {
      activeCount[ev.kind] = (activeCount[ev.kind] ?? 0) + 1;
      const age = t - ev.t;
      const l = eventLight(ev, age);
      if (l) {
        const p: [number, number, number] = [ev.pos[0], ev.pos[1], this.groundOf(ev) + 0.45];
        lights.push({
          pos: p,
          color: l.spec.color,
          intensity: l.intensity,
          radius: l.spec.radius,
          weight: this.weight(l.intensity, p),
        });
      }
    }
    this.batch.end();
    this.pool.assign(lights);
    this.batch.setPointLights(this.pool.lights);
    const smoke = this.insideSmoke(t);
    const blind = this.blindNow(t);
    const veil = new THREE.Color(0.8, 0.8, 0.78)
      .multiply(this.light.sky.clone().add(this.light.ground).multiplyScalar(0.5))
      .multiplyScalar(1 / Math.PI);
    this.overlay.set(smoke, veil, blind);

    this.st = {
      active: activeCount,
      particles: this.batch.count,
      dropped: this.batch.dropped,
      lights: this.pool.active,
      muzzleFlashes: muzzle.flashes,
      wisps: muzzle.wisps,
      overlay: { smoke, blind },
      frameMs: performance.now() - t0,
      time: t,
    };
  }

  /** Test (unit 52): the staged particles with the screen position (NDC) of their two ends. */
  private records(): {
    x: number;
    y: number;
    z: number;
    w: number;
    h: number;
    tile: number;
    a: number;
    s: Vec3;
    ndc: [number, number][];
  }[] {
    const cam = this.ctx.activeCamera;
    const ndc = (x: number, y: number, z: number): [number, number] => {
      const v = this.ctx.world.localToWorld(new THREE.Vector3(x, y, z)).project(cam);
      return [Math.round(v.x * 1000) / 1000, Math.round(v.y * 1000) / 1000];
    };
    return this.batch.records().map((r) => ({
      x: r[0],
      y: r[1],
      z: r[2],
      w: r[4],
      h: r[5],
      tile: r[6],
      a: r[11],
      s: [r[12], r[13], r[14]],
      ndc: [
        ndc(r[0] - r[12] / 2, r[1] - r[13] / 2, r[2] - r[14] / 2),
        ndc(r[0] + r[12] / 2, r[1] + r[13] / 2, r[2] + r[14] / 2),
      ],
    }));
  }

  private threeDirToReplay(d: THREE.Vector3): THREE.Vector3 {
    // getWorldQuaternion updates only the world node and its parents (never the whole map below it)
    const q = this.ctx.world.getWorldQuaternion(new THREE.Quaternion()).invert();
    return d.clone().applyQuaternion(q).normalize();
  }

  private weight(intensity: number, p: Readonly<Vec3>): number {
    const c = this.camPos;
    const d2 = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2;
    return intensity / (1 + d2 / 150);
  }

  private fpvSelf(player: number): boolean {
    const ctx = this.ctx;
    return (
      player === ctx.followed &&
      (ctx.cameraMode === 'fpv' || ctx.cameraMode === 'device') &&
      ctx.view?.mode === 'pawn' &&
      ctx.view.playerIndex === player
    );
  }

  /** Muzzle flashes (current), smoke wisps (from shot-time poses) and the muzzle lights. */
  private emitMuzzles(t: number, lights: PointLightReq[]): { flashes: number; wisps: number } {
    const round = this.ctx.round;
    const snap = this.ctx.snapshot;
    if (!round || !snap) return { flashes: 0, wisps: 0 };
    let flashes = 0;
    let wisps = 0;
    // unit 52: with the game's flash mesh, fx draws the third-person flash itself, at the weapon model's
    // muzzle (where the characters system's own sprite would be) when a model is shown
    const mesh = meshMuzzleFlash();
    this.muzzles.setHidden(mesh);
    const spots = this.muzzles.collect(this.ctx.world, performance.now(), this.flashSpots);
    // unit 52: the weapon effect set's light (2.4 m, on for 6 of 120 ticks) when the library has it
    const ml = muzzleLight();
    const lightFor = Math.max(MUZZLE.flash, ml.dur);
    for (let p = 0; p < this.tl.shots.length; p++) {
      const shots = this.tl.shots[p];
      if (!shots?.length) continue;
      let i = lowerIndex(shots, t);
      if (i < 0 || t - shots[i] > MUZZLE.wisp) continue;
      const ps = snap.players[p];
      if (!ps?.present) continue;
      // first person: the viewmodel draws its own flash (unit 39); fx adds only the light, no smoke in the face
      const self = this.fpvSelf(p);
      let n = 0;
      let lit = false;
      for (; i >= 0 && n < MUZZLE.maxWisps; i--, n++) {
        const age = t - shots[i];
        if (age > MUZZLE.wisp) break;
        if (age <= lightFor && ps.alive) {
          const m = muzzleAt(round, p, t);
          if (m) {
            const exact = self ? null : nearest(spots, m.pos, 1);
            const pose: MuzzlePose = exact ? { pos: exact, fwd: m.fwd } : m;
            // a visible characters sprite is already a flash at the weapon model's muzzle: fx adds only the
            // light and wisp there, so the flash is not drawn twice (with the game's mesh, fx hides the sprite
            // and draws the mesh there instead)
            if (!self && age <= MUZZLE.flash) {
              if (
                (mesh || !exact) &&
                emitMuzzleFlash(pose, age, p * 100_003 + i, this.batch, this.camPos) < 0
              )
                return { flashes, wisps };
              flashes++;
            }
            if (!lit && age <= ml.dur) {
              lit = true;
              const lp: [number, number, number] = [pose.pos[0], pose.pos[1], pose.pos[2]];
              const k = ml.curve ? Math.max(0, keyed(ml.curve, age)) : 1 - age / ml.dur;
              const intensity = ml.peak * k;
              if (intensity > 0.01)
                lights.push({
                  pos: lp,
                  color: ml.color,
                  intensity,
                  radius: ml.radius,
                  weight: this.weight(intensity, lp),
                });
            }
          }
        }
        if (self) continue;
        const w = muzzleAt(round, p, shots[i]);
        if (w && emitMuzzleWisp(w, age, p * 100_003 + i, 0, this.batch) < 0) return { flashes, wisps };
        if (w && age >= 0.02) wisps++;
      }
    }
    return { flashes, wisps };
  }

  private cloudsNow(t: number): { ev: FxEvent; age: number; ground: number }[] {
    const out: { ev: FxEvent; age: number; ground: number }[] = [];
    for (const ev of this.active)
      if (recipeOf(ev.kind).cloud) out.push({ ev, age: t - ev.t, ground: this.groundOf(ev) });
    return out;
  }

  private insideSmoke(t: number): number {
    let d = 0;
    for (const c of this.cloudsNow(t)) d += cloudDensityAt(c.ev, c.age, this.camPos, c.ground);
    return Math.min(0.97, d * 1.15);
  }

  /**
   * Test helper: a camera pose that sees event `id` with nothing in between (raycasts around it at a few
   * distances / heights), for framing real-data screenshots. Null when the event is unknown.
   */
  viewpoint(id: number, dist = 6): { eye: Vec3; target: Vec3 } | null {
    const ev = this.tl.events.find((e) => e.id === id);
    if (!ev) return null;
    const target: Vec3 = [ev.pos[0], ev.pos[1], this.groundOf(ev) + 1];
    let best: { eye: Vec3; target: Vec3; score: number } | null = null;
    for (const d of [dist, dist * 0.7, dist * 0.45])
      for (const h of [1.1, 2.2, 0.5])
        for (let k = 0; k < 16; k++) {
          const a = (k / 16) * Math.PI * 2;
          const dir: Vec3 = [Math.cos(a), Math.sin(a), h / d];
          const len = Math.hypot(...dir);
          const n: Vec3 = [dir[0] / len, dir[1] / len, dir[2] / len];
          const reach = d * len;
          const hit = this.hasMap() ? this.ctx.raycast(target, n, reach + 0.4) : null;
          if (hit) continue;
          // prefer a floor under the eye (not hovering outside a window) and the longest clear view
          const eye: Vec3 = [target[0] + n[0] * reach, target[1] + n[1] * reach, target[2] + n[2] * reach];
          const floor = this.hasMap() ? this.ctx.raycast(eye, [0, 0, -1], 4) : null;
          const score = d + (floor ? 3 : 0) - Math.abs(h - 1.1);
          if (!best || score > best.score) best = { eye, target, score };
        }
    if (!best) return { eye: [target[0] - 2, target[1] - 2, target[2] + 0.6], target };
    return { eye: best.eye, target: best.target };
  }

  opticalDepth(a: Readonly<Vec3>, b: Readonly<Vec3>): number {
    return cloudOpticalDepth(this.cloudsNow(this.ctx.time), a, b);
  }

  /** Stun white-out for the followed player in first person (line of sight + distance + facing). */
  private blindNow(t: number): number {
    const ctx = this.ctx;
    const round = ctx.round;
    if (!round || !this.fpvSelf(ctx.followed)) return 0;
    let best = 0;
    for (const ev of this.active) {
      const spec = recipeOf(ev.kind).blind;
      if (!spec) continue;
      const key = `${ev.id}:${ctx.followed}`;
      let e = this.exposure.get(key);
      if (e === undefined) {
        e = this.exposureOf(round, ctx.followed, ev, spec);
        if (this.hasMap() || !round) this.exposure.set(key, e);
      }
      best = Math.max(best, blindAt(spec, e, t - ev.t));
    }
    return Math.min(1, best);
  }

  private exposureOf(
    round: RoundData,
    player: number,
    ev: FxEvent,
    spec: NonNullable<ReturnType<typeof recipeOf>['blind']>,
  ): number {
    const tr = round.tracks[player];
    if (!tr?.t.length || !tr.view?.t.length) return 0;
    const eye: Vec3 = [0, 0, 0];
    sampleVec3(tr.t, tr.pos, ev.t, eye);
    const stance = sampleStep(tr.view.t, tr.view.stance, ev.t) ?? 0;
    eye[2] += EYE[stance] ?? EYE[0];
    const q = sampleQuat(tr.view.t, tr.view.q, ev.t) ?? [0, 0, 0, 1];
    const fwd = quatRotate(q, [0, 1, 0]);
    const to: Vec3 = [ev.pos[0], ev.pos[1], ev.pos[2] + 0.1];
    const d = Math.hypot(to[0] - eye[0], to[1] - eye[1], to[2] - eye[2]);
    let los = true;
    if (this.hasMap() && d > 0.3) {
      const dir: Vec3 = [(to[0] - eye[0]) / d, (to[1] - eye[1]) / d, (to[2] - eye[2]) / d];
      const hit = this.ctx.raycast(eye, dir, d - 0.25);
      los = !hit;
    }
    return flashExposure(spec, eye, fwd, to, los);
  }

  private recipeLibrary(lib: FxLibrary): FxLibrary {
    return this.use52 ? lib : withoutUnit52(lib);
  }

  /**
   * Unit 52: switch its additions on / off (A/B against unit 50): renderer flags, sub-emitters and lights
   * in the decoded recipes, the mesh muzzle flash and the breakables' surfaces.
   */
  unit52(on?: boolean): { on: boolean; surfaced: Record<string, number> } {
    if (on !== undefined && on !== this.use52) {
      this.use52 = on;
      setMeshMuzzleFlash(on);
      for (const ev of this.surfaced) ev.surface = undefined;
      this.surfaced = [];
      this.surfacesFor = null;
      this.applyBreakableSurfaces();
      const lib = sprites().library ? this.library?.lib : undefined;
      if (this.useDecoded && lib) setDecodedRecipes(buildDecodedRecipes(this.recipeLibrary(lib)));
    }
    const surfaced: Record<string, number> = {};
    for (const ev of this.surfaced) surfaced[ev.surface ?? '-'] = (surfaced[ev.surface ?? '-'] ?? 0) + 1;
    return { on: this.use52, surfaced };
  }

  /** Unit 50: switch the decoded recipes on / off (A/B against unit 42's estimates) and list them. */
  decoded(on?: boolean): FxDecodedInfo {
    if (on !== undefined && on !== this.useDecoded) {
      this.useDecoded = on;
      const lib = sprites().library ? this.library?.lib : undefined;
      setDecodedRecipes(on && lib ? buildDecodedRecipes(this.recipeLibrary(lib)) : new Map());
    }
    const roles: FxDecodedInfo['roles'] = {};
    for (const [role, r] of decodedRecipes())
      roles[role] = {
        layers: r.layers.map((l) => ({
          src: l.src ?? 'estimate',
          key: l.key ?? '',
          count: l.count,
          life: [...l.life],
        })),
        ...(r.cloud ? { cloud: r.cloud } : {}),
      };
    return { on: decodedRecipes().size > 0, roles };
  }

  stats(): FxStats {
    return {
      events: this.tl.events.length,
      counts: this.tl.counts,
      atlasDone: this.batch.atlasDone,
      atlasMs: this.batch.atlasMs,
      checksum: this.batch.checksum(),
      sprites: this.spriteStats(),
      decoded: { on: decodedRecipes().size > 0, roles: [...decodedRecipes().keys()] },
      ...this.st,
    };
  }

  private spriteStats(): FxStats['sprites'] {
    const t = sprites();
    const lib = this.library?.lib;
    if (t.library && lib)
      return {
        source: 'game',
        count: lib.sprites.length,
        cells: lib.stats.cells,
        keys: lib.sprites.map((s) => s.key),
      };
    const loading = this.libState === 'loading' || this.batch.libraryPending;
    return { source: loading ? 'loading' : 'procedural', count: 0, cells: 16, keys: [] };
  }

  dispose(): void {
    this.muzzles.release();
    this.libraryAbort?.abort();
    this.libraryAbort = null;
    this.libState = 'idle';
    setSprites(new SpriteTable(null));
    setDecodedRecipes(new Map());
    for (const o of this.offs) o();
    this.offs = [];
    this.ctx.world.remove(this.batch.mesh, this.pool.group);
    this.ctx.scene.remove(this.overlay.mesh);
    this.batch.dispose();
    this.pool.dispose();
    this.overlay.dispose();
    if (live === this) live = null;
    markReady('fx', false);
  }
}

export function register(): void {
  let sys: FxSystem | null = null;
  registerSystem({
    id: 'fx',
    order: 60,
    init(ctx) {
      sys = new FxSystem(ctx);
      return () => {
        sys?.dispose();
        sys = null;
      };
    },
  });
}
