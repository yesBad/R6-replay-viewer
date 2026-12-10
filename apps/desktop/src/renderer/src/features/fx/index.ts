/**
 * Gameplay visual effects (phase 4, unit 42): muzzle flashes and smoke wisps, bullet impact puffs, blood
 * mist, explosions (frag, impact, nitro, claymore, breach charges, gadget blasts), smoke grenade clouds that
 * block sight like the game, Smoke's gas, stun flashes with a first-person white-out, EMP bursts, fire,
 * Thermite's charge, concussion rings and debris bursts for explosive destruction.
 *
 * Driven by replay data only (timeline.ts). Every effect is a pure function of (now − start), so scrubbing
 * either way shows the right frame. Runs on the engine 'frame' event, after the camera controller and the
 * characters system (it reads their muzzle sprites), with one instanced draw for all particles, a fixed
 * set of effect-light slots in the lighting hook (unit 63: no PointLights; each light stops at the walls
 * its nearest GI probes see, `occlusion.ts`) and one full-screen overlay. Test hooks: `fx`, `fx.inject`,
 * `fx.clear`, `fx.opticalDepth`, `fx.decoded` (unit 50), `fx.unit52` (A/B of unit 52's additions),
 * `fx.unit59` (A/B of unit 59's: lights on the map's lamp scale, the white-out curve, the smoke fade,
 * per-weapon muzzles) and `fx.unit63` (the light slots, their visibility term and its A/B switch).
 */
import {
  type FxLibrary,
  type FxMuzzleAnswer,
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
import { recordFallback } from '../diagnostics/fallbacks';
import { allocFlags } from '../engine/allocFlags';
import type { EngineContext } from '../engine/context';
import { profileMark } from '../engine/EngineProfile';
import { LAMP_GI_PER_LUX } from '../engine/lighting';
import { lightingUniforms } from '../engine/lightingShader';
import { registerSystem } from '../engine/registry';
import { warmFlags } from '../engine/warmFlags';
import { trackWarmup } from '../engine/warmups';
import { reportLibrary, reportMuzzles } from '../equipment/progress';
import { roundWeaponLoadouts } from '../optics/loadout';
import type { FxKind, Surface } from './catalog';
import { buildDecodedRecipes, decodedLight, withoutUnit52, withoutUnit59 } from './decoded';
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
  type MuzzleScale,
  meshMuzzleFlash,
  muzzleScaleOf,
  setMeshMuzzleFlash,
} from './emit';
import { FX_LIBRARY_READER_VERSION, type LoadedFxLibrary, loadFxLibrary } from './library';
import { CharacterMuzzles, muzzleAt, nearest } from './muzzle';
import {
  fragmentSamples,
  type GiView,
  giView,
  OcclusionCache,
  probeReplayPos,
  probeSamples,
  probeVisibilities,
  visibilityAt,
  volumeSpacing,
} from './occlusion';
import {
  type BlindSpec,
  type CloudSpec,
  decodedRecipes,
  type LightSpec,
  MUZZLE,
  MUZZLE_LIGHT,
  muzzleLight,
  recipeOf,
  setDecodedRecipes,
} from './recipes';
import {
  LightPool,
  ParticleBatch,
  type PointLightReq,
  programProxy,
  type SceneLight,
  ScreenOverlay,
  sampleSceneLight,
} from './render';
import { SpriteTable, setSprites, sprites } from './sprites';
import { activeAt, buildFxTimeline, durationOf, type FxEvent, type FxTimeline, fromEvents } from './timeline';

/**
 * Unit 59: a player weapon's muzzle (its muzzle table's slot for the barrel it carries). `light` null: the
 * slot's set has no light; `scale` null: no flash mesh (the suppressor).
 */
export interface WeaponMuzzle {
  table: string;
  slot: number;
  barrel?: string;
  /** The weapon's name in the replay (test output). */
  weapon?: string;
  set: string;
  light: LightSpec | null;
  scale: MuzzleScale | null;
}

/** `fx.unit63` result: the effect-light slots and their visibility term. */
export interface Unit63Info {
  /** Visibility term on (default) or off (the lights unoccluded, as before unit 63). */
  on: boolean;
  /** Effect lights drawn at all (`lights: false`: none). */
  lights: boolean;
  /** Breaching gadgets' lights two-sided (default) or one-sided. */
  twoSided: boolean;
  /** `r6FxBias` (m). */
  bias: number;
  /** GI data with a distance atlas in use (the term needs it). */
  gi: boolean;
  /** Lights in the slots this frame. */
  slots: {
    kind?: string;
    id?: number;
    pos: Vec3;
    radius: number;
    intensity: number;
    cd?: number;
    /** GI volume and probes of the term (absent: none). */
    vol?: number;
    ring?: number;
    /** Two-sided: the first `split` probes are one side of the light's wall. */
    split?: number;
    /** The volume's probe spacing (m). */
    spacing?: Vec3;
    /** `at`: the probe's replay-frame position. */
    probes?: { w: number; sees: number; tile: [number, number]; at?: Vec3 }[];
    /** CPU visibility at the `points` asked for (same order). */
    vis?: number[];
    /** With `perProbe`: each probe's own visibility at each point (point-major), for tuning. */
    pvis?: number[][];
    /** With `perProbe: 'raw'`: each probe's distance, texel mean and mean² at each point (point-major). */
    raw?: [number, number, number][][];
    /**
     * With `perProbe: 'raw'`: the fragment end at each point (`fragmentSamples` at `cageBias`, `toward`):
     * per cage probe its trilinear weight, wrap cosine, samples towards the cage point and the light; the
     * volume's ray reach and GI bias (null: outside every volume).
     */
    fraw?: ({ reach: number; bias: number; s: number[][] } | null)[];
  }[];
  /** Lights this frame without a term although GI is on (no volume holds them, or no probe sees them). */
  unoccluded: number;
  /**
   * With `samplers`: the compiled programs by the fragment stage's active samplers (a cube shadow map per
   * effect light would add one to every lit program) and the GL limit on fragment texture units.
   */
  samplers?: {
    /** Programs by fragment-stage sampler count. */
    byCount: Record<number, number>;
    max: number;
    /** Most samplers a vertex stage uses. */
    vertexMax: number;
    /** Programs (by name) whose fragment stage uses every unit. */
    atLimit: Record<string, number>;
    programs: number;
    limit: number;
  };
}

const SAMPLER_TYPES = new Set([
  0x8b5e, // SAMPLER_2D
  0x8b5f, // SAMPLER_3D
  0x8b60, // SAMPLER_CUBE
  0x8b62, // SAMPLER_2D_SHADOW
  0x8dc1, // SAMPLER_2D_ARRAY
  0x8dc4, // SAMPLER_2D_ARRAY_SHADOW
  0x8dc5, // SAMPLER_CUBE_SHADOW
  0x8dca, // INT_SAMPLER_2D
  0x8dd2, // UNSIGNED_INT_SAMPLER_2D
]);

/** Active sampler uniforms (array sizes counted) of every compiled program. */
function samplerBudget(renderer: THREE.WebGLRenderer): NonNullable<Unit63Info['samplers']> {
  const gl = renderer.getContext();
  const byCount: Record<number, number> = {};
  const atLimit: Record<string, number> = {};
  let max = 0;
  let vertexMax = 0;
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  const programs = renderer.info.programs ?? [];
  for (const p of programs) {
    const q = p as unknown as { program?: WebGLProgram; name?: string };
    const prog = q.program;
    if (!prog) continue;
    // the fragment stage's samplers: active sampler uniforms its source declares
    const fs = (gl.getAttachedShaders(prog) ?? []).find(
      (sh) => gl.getShaderParameter(sh, gl.SHADER_TYPE) === gl.FRAGMENT_SHADER,
    );
    const src = fs ? (gl.getShaderSource(fs) ?? '') : '';
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS) as number;
    let f = 0;
    let v = 0;
    for (let i = 0; i < n; i++) {
      const u = gl.getActiveUniform(prog, i);
      if (!u || !SAMPLER_TYPES.has(u.type)) continue;
      const name = u.name.replace(/\[0\]$/, '').replace(/[.[\]]/g, '\\$&');
      if (new RegExp(`sampler\\w*\\s+${name}\\b`).test(src)) f += u.size;
      else v += u.size;
    }
    byCount[f] = (byCount[f] ?? 0) + 1;
    if (f >= limit) atLimit[q.name ?? '?'] = (atLimit[q.name ?? '?'] ?? 0) + 1;
    max = Math.max(max, f);
    vertexMax = Math.max(vertexMax, v);
  }
  return { byCount, max, vertexMax, atLimit, programs: programs.length, limit };
}

/** Kinds whose light / white-out `fx.unit59` lists. */
const UNIT59_KINDS = ['frag', 'nitro', 'breach', 'hardBreach', 'stun', 'flashPop', 'emp'] as const;

/** `fx.unit59` result. */
export interface Unit59Info {
  on: boolean;
  /** Version of the library in use (0: none). */
  library: number;
  /** Viewer intensity per cd this frame (LAMP_GI_PER_LUX × exposure); 0 without map lighting. */
  lampScale: number;
  muzzles: { state: string; weapons: Record<string, Omit<WeaponMuzzle, 'light'> & { cd?: number }> };
  /** The muzzle key (`player:slot`) each present player holds now (none: the default flash). */
  held: Record<number, string>;
  /** This frame's point-light requests (events and muzzles): viewer intensity, radius, colour. */
  /** This frame's lights; `cd`: the game's candela at this moment (lights on the lamp scale). */
  frameLights: { intensity: number; radius: number; color: readonly number[]; cd?: number }[];
  lights: Record<string, { peak: number; cd?: number; radius: number }>;
  blind: Record<string, BlindSpec>;
  smoke: CloudSpec | null;
}

/** Library fetches per map load (1.5 s, 2.4 s apart); each miss is one console 404. */
const FX_LIBRARY_ATTEMPTS = 3;

export { fxForDevice, fxForName } from './catalog';
/** Unit 59: the characters system registers its third-person flash sprites here (replaces the name lookup). */
export { type FlashSpriteProvider, setFlashSpriteProvider } from './muzzle';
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

/** Unit 63: gadgets that sit on the wall they breach (their light is in its plane: two-sided term). */
const WALL_KINDS: ReadonlySet<string> = new Set<FxKind>([
  'breach',
  'hardBreach',
  'breachRound',
  'pellet',
  'thermite',
]);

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
  /** Test A/B: unit 59's additions on (default) or the unit 52 behaviour. */
  private use59 = true;
  /** Unit 63: the effect lights' visibility term on (default) or off (A/B). */
  private use63 = true;
  /** Unit 63: visibility probes per light position (cleared with the GI data and the map). */
  private readonly occ = new OcclusionCache();
  /** Unit 63: GI data of the last frame (null: none, or the term is off). */
  private gi: GiView | null = null;
  /** Unit 63 (test hook): effect lights drawn at all (off: none, for the frame-cost A/B). */
  private lights63 = true;
  /** Unit 63 (test hook): breaching gadgets get the two-sided term (off: one side, for the A/B). */
  private twoSided = true;
  /** Unit 63: the camera the slots are drawn for (others, e.g. the minimap, get none). */
  private mainCamera: THREE.Camera | null = null;
  private readonly sceneBefore: THREE.Object3D['onBeforeRender'];
  /** Unit 59: muzzles of the round's player weapons by `player:slot` (empty: one flash for all). */
  private weaponMuzzles = new Map<string, WeaponMuzzle>();
  /** Unit 59: weapon entity → inventory slot (the held weapon at a shot). */
  private weaponSlots = new Map<string, number>();
  private muzzleGen = 0;
  private muzzleState: 'idle' | 'loading' | 'loaded' | 'failed' = 'idle';
  /** Test (unit 59): the last frame's light requests (the frame's own array, kept by reference). */
  private lastLights: readonly PointLightReq[] = [];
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
  /** Unit 104 (`frameScratch`): the frame's camera vectors, world rotation and smoke veil colour. */
  private readonly frameCam = new THREE.Vector3();
  private readonly frameDir = new THREE.Vector3();
  private readonly frameFwd = new THREE.Vector3();
  private readonly frameQ = new THREE.Quaternion();
  private readonly veil = new THREE.Color();
  private readonly veilSky = new THREE.Color();
  /** frameScratch: the last frame's effects by kind, in one kept object (`stats().active` copies it). */
  private readonly activeCounts: Partial<Record<FxKind, number>> = {};
  private activeKept = false;
  private readonly flashSpots: Vec3[] = [];
  private offs: (() => void)[] = [];
  /** Unit 44: game sprite library (null: none yet → procedural sprites). */
  private library: LoadedFxLibrary | null = null;
  /** 'idle' until a map is loaded (mock: never leaves it), then 'loading' → 'loaded' | 'missing'. */
  private libState: 'idle' | 'loading' | 'loaded' | 'missing' = 'idle';
  /** Launch options say R6_MOCK (undefined until known). */
  private mock: boolean | undefined = undefined;
  private libraryAbort: AbortController | null = null;
  /** Unit 59: re-fetch of an older library the main process is rebuilding. */
  private libraryUpgrade: AbortController | null = null;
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
    ctx.world.add(this.batch.mesh);
    ctx.scene.add(this.overlay.mesh);
    // unit 63: the effect-light slots are in the replay frame and the hook's view → replay transform is the
    // main camera's, so every other render of the scene (minimap, sun bounce) draws them with a count of 0
    const before = ctx.scene.onBeforeRender;
    this.sceneBefore = before;
    ctx.scene.onBeforeRender = (renderer, scene, camera, geometry, material, group) => {
      before.call(ctx.scene, renderer, scene, camera, geometry, material, group);
      lightingUniforms.r6FxCount.value =
        !this.mainCamera || camera === this.mainCamera ? this.pool.active : 0;
    };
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
        this.warmPrograms();
      }),
      ctx.on('frame', () => {
        try {
          profileMark('fx');
          this.frame();
        } catch (e) {
          console.error('[fx] frame', e);
        } finally {
          profileMark('frame-event');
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
      registerTestHook('fx.unit59', ((on?: boolean) => this.unit59(on)) as unknown as () => unknown),
      registerTestHook('fx.unit63', ((opts?: {
        on?: boolean;
        lights?: boolean;
        bias?: number;
        points?: number[][];
        samplers?: boolean;
        perProbe?: boolean | 'raw';
        twoSided?: boolean;
        cageBias?: number;
        toward?: number;
      }) => this.unit63(opts)) as unknown as () => unknown),
    );
    this.setRound(ctx.round);
    invoke('app:getLaunchOptions').then(
      (o) => {
        this.mock = !!o.mock;
        // unit 93: the procedural sprites are the mock's library: nothing for the loading screen to wait for
        if (this.mock) reportLibrary('fx', 'off');
        void this.loadLibrary();
      },
      () => {
        this.mock = true; // no launch options: stay procedural
        reportLibrary('fx', 'off');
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
          this.adoptLibrary(l);
          if (l.lib.version < FX_LIBRARY_READER_VERSION) void this.upgradeLibrary();
          return;
        }
      }
      this.libState = 'missing';
    } finally {
      if (this.libraryAbort === abort) this.libraryAbort = null;
    }
  }

  private adoptLibrary(l: LoadedFxLibrary): void {
    this.library = l;
    this.libState = 'loaded';
    // the next frame swaps the atlas, the sprite table and the decoded recipes together
    this.batch.queueLibraryAtlas(
      l.atlas,
      l.lib.atlas.width,
      l.lib.atlas.grid,
      l.lib.atlas.rows ?? l.lib.atlas.grid,
    );
  }

  /**
   * Unit 59: an older library (v3) is drawn as it is while the main process rebuilds it (it treats other
   * versions as stale). Look again a few times (5 s, then × 1.6, ≈ 2 min in all) and switch to the new
   * build when it is there. The file exists the whole time, so these fetches log no 404.
   */
  private async upgradeLibrary(): Promise<void> {
    if (this.libraryUpgrade) return;
    const abort = new AbortController();
    this.libraryUpgrade = abort;
    try {
      for (let a = 0, delay = 5000; a < 6; a++, delay *= 1.6) {
        await new Promise((r) => setTimeout(r, delay));
        if (abort.signal.aborted) return;
        const l = await loadFxLibrary(undefined, abort.signal).catch(() => null);
        if (abort.signal.aborted) return;
        if (l && l.lib.version >= FX_LIBRARY_READER_VERSION) {
          this.adoptLibrary(l);
          return;
        }
      }
    } finally {
      if (this.libraryUpgrade === abort) this.libraryUpgrade = null;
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
    void this.loadMuzzles(round);
  }

  /**
   * Unit 59: the round's weapons' muzzle tables and barrels (main process, `assets:fxMuzzles`). Mock
   * rounds and rounds without loadout attachments keep one flash for every weapon.
   */
  private async loadMuzzles(round: RoundData | null): Promise<void> {
    const gen = ++this.muzzleGen;
    this.weaponMuzzles = new Map();
    this.weaponSlots = new Map();
    const names = new Map<string, string>();
    for (const w of round?.weapons ?? []) {
      if (w.slot === undefined) continue;
      this.weaponSlots.set(w.entityId, w.slot);
      if (w.name && w.ownerPlayerIndex !== undefined) names.set(`${w.ownerPlayerIndex}:${w.slot}`, w.name);
    }
    const loadouts = roundWeaponLoadouts(round);
    const parts = [...loadouts.values()].map((w) => w.parts);
    const weapons = [...new Set(parts.map((w) => w.weapon).filter((u): u is string => !!u))];
    if (!round || !weapons.length) {
      this.muzzleState = 'idle';
      reportMuzzles(round, 'idle');
      return;
    }
    this.muzzleState = 'loading';
    // unit 93: the loading screen's Equipment stage waits for the lookup
    reportMuzzles(round, 'loading');
    const barrels = [...new Set(parts.map((w) => w.barrel).filter((u): u is string => !!u))];
    let ans: FxMuzzleAnswer | null = null;
    try {
      ans = await invoke('assets:fxMuzzles', { weapons, barrels });
    } catch (e) {
      console.warn('[fx] muzzle lookup failed', e instanceof Error ? e.message : e);
      recordFallback('fx', 'muzzle positions', 'estimated muzzle', e); // unit 124
    }
    if (gen !== this.muzzleGen) return;
    if (!ans) {
      this.muzzleState = 'failed';
      reportMuzzles(round, 'failed');
      return;
    }
    for (const [key, w] of loadouts) {
      const table = w.parts.weapon ? ans.weapons[w.parts.weapon] : null;
      if (!table) continue;
      const b = w.parts.barrel ? ans.barrels[w.parts.barrel] : null;
      const slot = b?.slot ?? 0;
      const ms = table.slots[slot] ?? table.slots[0];
      if (!ms) continue;
      this.weaponMuzzles.set(key, {
        table: table.uid,
        slot: ms.slot,
        barrel: b?.name,
        weapon: names.get(key),
        set: ms.set,
        light: ms.light ? decodedLight(ms.light, MUZZLE_LIGHT) : null,
        scale: ms.mesh ? muzzleScaleOf(ms.mesh.extent) : null,
      });
    }
    this.muzzleState = 'loaded';
    reportMuzzles(round, 'loaded');
  }

  /** Test (unit 59): the muzzle key each player holds now. */
  private heldKeys(): Record<number, string> {
    const out: Record<number, string> = {};
    const players = this.ctx.snapshot?.players ?? [];
    for (let p = 0; p < players.length; p++) {
      const held = players[p]?.weapon?.entityId;
      const slot = held !== undefined ? this.weaponSlots.get(held) : undefined;
      if (slot !== undefined && this.weaponMuzzles.has(`${p}:${slot}`)) out[p] = `${p}:${slot}`;
    }
    return out;
  }

  /** Unit 59: the muzzle of the weapon player `p` holds (undefined: the default flash). */
  private heldMuzzle(p: number): WeaponMuzzle | undefined {
    if (!this.use59 || !this.weaponMuzzles.size) return undefined;
    const held = this.ctx.snapshot?.players[p]?.weapon?.entityId;
    const slot = held !== undefined ? this.weaponSlots.get(held) : undefined;
    return slot !== undefined ? this.weaponMuzzles.get(`${p}:${slot}`) : undefined;
  }

  /**
   * Unit 59: factor from a light's estimated intensity to the game's on the map's lamp scale: candela ×
   * LAMP_GI_PER_LUX × the exposure (the engine's GI scale, which carries the adaptation). 1 without map
   * lighting (GI probes) or without the game's candela: the estimate.
   */
  private lampK(spec: LightSpec): number {
    const c = this.cdPerUnit(spec);
    return c === undefined ? 1 : c * LAMP_GI_PER_LUX * lightingUniforms.r6GiScale.value;
  }

  /** Candela per unit of the estimated intensity when `lampK` applies; undefined: the estimate. */
  private cdPerUnit(spec: LightSpec): number | undefined {
    if (!this.use59 || spec.cd === undefined || !(spec.peak > 0)) return undefined;
    return lightingUniforms.r6GiCount.value > 0 ? spec.cd / spec.peak : undefined;
  }

  /** A light request, with the game's candela when it is on the lamp scale (`fx.unit59` frame lights). */
  private lightReq(
    pos: [number, number, number],
    spec: LightSpec,
    estimate: number,
    kind: string,
    id: number,
    color: readonly [number, number, number] = spec.color,
  ): PointLightReq {
    const intensity = estimate * this.lampK(spec);
    const c = this.cdPerUnit(spec);
    // unit 121: one object per light (no spreads): `cd` only when on the lamp scale, as before
    const req: PointLightReq = {
      pos,
      color,
      intensity,
      radius: spec.radius,
      weight: this.weight(intensity, pos),
      kind,
      id,
    };
    if (c !== undefined) req.cd = estimate * c;
    return req;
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

  /**
   * Unit 114: compile the particle batch's and the screen overlay's programs while the map loads (main view now,
   * the clipped key with the scene sweep: the minimap and the overhead view render the same scene), counted by
   * the scene gate as the `fx` warm-up. Switch: `engine.experiment({ midroundWarm })`.
   */
  private warmPrograms(): void {
    const compile = this.ctx.compilePrograms;
    if (!warmFlags.midround || !compile || !this.ctx.map) return;
    const root = new THREE.Group();
    root.add(programProxy(this.batch.mesh), programProxy(this.overlay.mesh));
    let p: Promise<unknown>;
    try {
      p = compile(root, this.ctx.activeCamera ?? this.ctx.camera, { clipped: 'load' });
    } catch (e) {
      console.warn('[fx] program warm-up', e);
      return;
    }
    trackWarmup(
      'fx',
      p.catch(() => undefined),
    );
  }

  private clearSceneCaches(): void {
    this.ground.clear();
    this.reach.clear();
    this.sun.clear();
    this.exposure.clear();
    this.muzzles.reset();
    this.occ.clear();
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
    const scratch = allocFlags.frameScratch;
    const cam = ctx.activeCamera;
    const cp = cam.getWorldPosition(scratch ? this.frameCam : new THREE.Vector3());
    const cf = cam.getWorldDirection(scratch ? this.frameDir : new THREE.Vector3());
    const fwd = this.threeDirToReplay(cf, scratch ? this.frameFwd : undefined);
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
    // frameScratch: counted into the kept object (zeroed kinds are left out by `stats`)
    const activeCount: Partial<Record<FxKind, number>> = scratch ? this.activeCounts : {};
    if (scratch) for (const k in activeCount) activeCount[k as FxKind] = 0;
    for (const ev of this.active) {
      activeCount[ev.kind] = (activeCount[ev.kind] ?? 0) + 1;
      const age = t - ev.t;
      const l = eventLight(ev, age);
      const li = l ? l.intensity * this.lampK(l.spec) : 0;
      if (l && li > 0.01)
        lights.push(
          this.lightReq(
            [ev.pos[0], ev.pos[1], this.groundOf(ev) + 0.45],
            l.spec,
            l.intensity,
            ev.kind,
            ev.id,
          ),
        );
    }
    this.batch.end();
    this.lastLights = lights;
    // unit 63: each slot's light gets the GI probes that see it (its visibility term)
    const gi = this.use63 ? giView() : null;
    this.gi = gi;
    this.pool.assign(
      this.lights63 ? lights : [],
      gi ? (r) => this.occ.get(gi, r.pos, this.twoSided && WALL_KINDS.has(r.kind ?? '')) : undefined,
    );
    this.mainCamera = cam;
    lightingUniforms.r6FxCount.value = this.pool.active;
    ctx.world.updateWorldMatrix(true, false);
    this.batch.setPointLights(this.pool.slots, (v) => v.applyMatrix4(ctx.world.matrixWorld));
    const smoke = this.insideSmoke(t);
    const blind = this.blindNow(t);
    const veil = (scratch ? this.veil.setRGB(0.8, 0.8, 0.78) : new THREE.Color(0.8, 0.8, 0.78))
      .multiply(
        (scratch ? this.veilSky.copy(this.light.sky) : this.light.sky.clone())
          .add(this.light.ground)
          .multiplyScalar(0.5),
      )
      .multiplyScalar(1 / Math.PI);
    this.overlay.set(smoke, veil, blind);

    if (!scratch) {
      this.activeKept = false;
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
      return;
    }
    // frameScratch: the same stats, written into the kept object (`stats` fills `active` from `activeCounts`)
    this.activeKept = true;
    const st = this.st;
    st.particles = this.batch.count;
    st.dropped = this.batch.dropped;
    st.lights = this.pool.active;
    st.muzzleFlashes = muzzle.flashes;
    st.wisps = muzzle.wisps;
    st.overlay.smoke = smoke;
    st.overlay.blind = blind;
    st.frameMs = performance.now() - t0;
    st.time = t;
  }

  /** Effects active in the last frame, by kind (`stats().active`), from the kept counts. */
  private keptActive(): Partial<Record<FxKind, number>> {
    const out: Partial<Record<FxKind, number>> = {};
    for (const k in this.activeCounts) {
      const n = this.activeCounts[k as FxKind];
      if (n) out[k as FxKind] = n;
    }
    return out;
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

  /** `out`: write the result there (with a kept quaternion: no allocation); else a new vector. */
  private threeDirToReplay(d: THREE.Vector3, out?: THREE.Vector3): THREE.Vector3 {
    // getWorldQuaternion updates only the world node and its parents (never the whole map below it)
    const q = this.ctx.world.getWorldQuaternion(out ? this.frameQ : new THREE.Quaternion()).invert();
    return (out ? out.copy(d) : d.clone()).applyQuaternion(q).normalize();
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
    const ml0 = muzzleLight();
    for (let p = 0; p < this.tl.shots.length; p++) {
      const shots = this.tl.shots[p];
      if (!shots?.length) continue;
      let i = lowerIndex(shots, t);
      if (i < 0 || t - shots[i] > MUZZLE.wisp) continue;
      const ps = snap.players[p];
      if (!ps?.present) continue;
      // unit 59: the held weapon's muzzle (its barrel's set: light and flash mesh), else the default flash
      const wm = this.heldMuzzle(p);
      const ml = wm ? wm.light : ml0;
      const scale = wm ? wm.scale : undefined;
      const lightFor = Math.max(MUZZLE.flash, ml?.dur ?? 0);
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
            // unit 59: a suppressor's set has no flash mesh (scale null): no flash
            if (!self && age <= MUZZLE.flash && scale !== null) {
              if (
                (mesh || !exact) &&
                emitMuzzleFlash(pose, age, p * 100_003 + i, this.batch, this.camPos, scale) < 0
              )
                return { flashes, wisps };
              flashes++;
            }
            if (ml && !lit && age <= ml.dur) {
              lit = true;
              const k = ml.curve ? Math.max(0, keyed(ml.curve, age)) : 1 - age / ml.dur;
              if (ml.peak * k * this.lampK(ml) > 0.01)
                lights.push(
                  this.lightReq([pose.pos[0], pose.pos[1], pose.pos[2]], ml, ml.peak * k, 'muzzle', p),
                );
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
    const l = this.use59 ? lib : withoutUnit59(lib);
    return this.use52 ? l : withoutUnit52(l);
  }

  /**
   * Unit 59: switch its additions on / off (A/B against unit 52): effect lights on the map's lamp scale,
   * the white-out curve and radii, the smoke grenade's fade and still puffs, and per-weapon muzzles.
   */
  unit59(on?: boolean): Unit59Info {
    if (on !== undefined && on !== this.use59) {
      this.use59 = on;
      this.exposure.clear();
      const lib = sprites().library ? this.library?.lib : undefined;
      if (this.useDecoded && lib) setDecodedRecipes(buildDecodedRecipes(this.recipeLibrary(lib)));
    }
    const u = lightingUniforms;
    const weapons: Unit59Info['muzzles']['weapons'] = {};
    for (const [k, w] of this.weaponMuzzles) {
      const { light, ...rest } = w;
      weapons[k] = { ...rest, ...(light?.cd !== undefined ? { cd: light.cd } : {}) };
    }
    const lights: Unit59Info['lights'] = {};
    const blind: Unit59Info['blind'] = {};
    for (const kind of UNIT59_KINDS) {
      const r = recipeOf(kind);
      if (r.light) lights[kind] = { peak: r.light.peak, cd: r.light.cd, radius: r.light.radius };
      if (r.blind) blind[kind] = r.blind;
    }
    const m = muzzleLight();
    lights.muzzle = { peak: m.peak, cd: m.cd, radius: m.radius };
    return {
      on: this.use59,
      library: sprites().library ? (this.library?.lib.version ?? 0) : 0,
      lampScale: u.r6GiCount.value > 0 ? LAMP_GI_PER_LUX * u.r6GiScale.value : 0,
      muzzles: { state: this.muzzleState, weapons },
      held: this.heldKeys(),
      frameLights: this.lastLights.map((l) => ({
        intensity: l.intensity,
        radius: l.radius,
        color: l.color,
        ...(l.cd !== undefined ? { cd: l.cd } : {}),
      })),
      lights,
      blind,
      smoke: recipeOf('smoke').cloud ?? null,
    };
  }

  /**
   * Unit 63: the effect-light slots and their visibility term. `on` switches the term (A/B: off draws the
   * lights unoccluded, as before unit 63), `bias` sets `r6FxBias`, and `points` (replay frame: x y z, then
   * optionally the surface normal) asks for the CPU visibility of each point from each slot's light, and
   * `samplers` the compiled programs' sampler counts (the texture-unit budget a shadow map would need) and
   * `twoSided` the breaching gadgets' two-sided pick. The
   * switches (and `lights: false`, no effect lights at all, for the frame-cost A/B) take effect from the
   * next frame.
   */
  unit63(opts?: {
    on?: boolean;
    lights?: boolean;
    bias?: number;
    points?: number[][];
    samplers?: boolean;
    perProbe?: boolean | 'raw';
    twoSided?: boolean;
    /** With `perProbe: 'raw'`: the fragment end's cage offset (m, default `bias`) and its share towards the light. */
    cageBias?: number;
    toward?: number;
  }): Unit63Info {
    if (opts?.on !== undefined) this.use63 = opts.on;
    if (opts?.lights !== undefined) this.lights63 = opts.lights;
    if (opts?.twoSided !== undefined) this.twoSided = opts.twoSided;
    if (opts?.bias !== undefined && Number.isFinite(opts.bias))
      lightingUniforms.r6FxBias.value = Math.max(0, opts.bias);
    const bias = lightingUniforms.r6FxBias.value;
    const gi = giView();
    let unoccluded = 0;
    const slots: Unit63Info['slots'] = this.pool.slots.map(({ req, occ }) => {
      if (gi && this.use63 && !occ) unoccluded++;
      return {
        ...(req.kind !== undefined ? { kind: req.kind } : {}),
        ...(req.id !== undefined ? { id: req.id } : {}),
        pos: [...req.pos],
        radius: req.radius,
        intensity: req.intensity,
        ...(req.cd !== undefined ? { cd: req.cd } : {}),
        ...(occ
          ? {
              vol: occ.vol,
              ring: occ.ring,
              ...(occ.split ? { split: occ.split } : {}),
              ...(gi ? { spacing: volumeSpacing(gi, occ.vol) } : {}),
              probes: occ.probes.map((p) => ({
                w: p.w,
                sees: p.sees,
                tile: p.tile,
                ...(gi ? { at: probeReplayPos(gi, occ.vol, p.local) } : {}),
              })),
            }
          : {}),
        ...(opts?.points && occ && this.gi
          ? {
              vis: opts.points.map((p) =>
                visibilityAt(
                  this.gi as GiView,
                  occ,
                  req.pos,
                  [p[0], p[1], p[2]],
                  p.length >= 6 ? [p[3], p[4], p[5]] : null,
                  bias,
                ),
              ),
            }
          : {}),
        ...(opts?.points && opts.perProbe === 'raw' && this.gi
          ? {
              fraw: opts.points.map((p) =>
                fragmentSamples(
                  this.gi as GiView,
                  req.pos,
                  [p[0], p[1], p[2]],
                  p.length >= 6 ? [p[3], p[4], p[5]] : null,
                  opts.cageBias ?? bias,
                  opts.toward ?? 0,
                ),
              ),
            }
          : {}),
        ...(opts?.points && opts.perProbe === 'raw' && occ && this.gi
          ? {
              raw: opts.points.map((p) =>
                probeSamples(
                  this.gi as GiView,
                  occ,
                  req.pos,
                  [p[0], p[1], p[2]],
                  p.length >= 6 ? [p[3], p[4], p[5]] : null,
                  bias,
                ),
              ),
            }
          : {}),
        ...(opts?.points && opts.perProbe === true && occ && this.gi
          ? {
              pvis: opts.points.map((p) =>
                probeVisibilities(
                  this.gi as GiView,
                  occ,
                  req.pos,
                  [p[0], p[1], p[2]],
                  p.length >= 6 ? [p[3], p[4], p[5]] : null,
                  bias,
                ),
              ),
            }
          : {}),
      };
    });
    return {
      on: this.use63,
      lights: this.lights63,
      twoSided: this.twoSided,
      bias,
      gi: !!gi,
      slots,
      unoccluded,
      ...(opts?.samplers ? { samplers: samplerBudget(this.ctx.renderer) } : {}),
    };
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
      ...(this.activeKept ? { active: this.keptActive() } : {}),
      overlay: { ...this.st.overlay },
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
    this.libraryUpgrade?.abort();
    this.libraryUpgrade = null;
    this.libState = 'idle';
    setSprites(new SpriteTable(null));
    setDecodedRecipes(new Map());
    for (const o of this.offs) o();
    this.offs = [];
    this.ctx.world.remove(this.batch.mesh);
    this.ctx.scene.remove(this.overlay.mesh);
    this.ctx.scene.onBeforeRender = this.sceneBefore;
    lightingUniforms.r6FxCount.value = 0;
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
