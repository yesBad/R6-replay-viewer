/**
 * Destruction system (phase 4, unit 35): breakable state from `destruction` events over the map scene's
 * breakables (contracts/destruction.ts), seek-exact in both directions.
 *
 * Per frame (systems run before the camera and the map culling): fold the round's events to the playhead
 * (runtime.ts → fold.ts), push changes to the state textures / hole atlas / culler / raycaster, advance the
 * debris clock (`r6DTime` = playback time) and show replay-entity barricades (barricades.ts), hard-breach cuts
 * and breaks of deployed reinforcements (reinforcements.ts) and breach-charge debris (chargeDebris.ts). Seeking is
 * just another fold target; a seek also refreshes the static shadow map at once (while playing, changes
 * refresh it at most once per second).
 *
 * Timeline drags (unit 101, ../engine/scrubSystems.ts): the shadow map refreshes at most once a second during
 * the drag and once when it ends; state uploads get a main-thread budget per frame (a long forward jump is
 * written over a few frames) and are written completely on the first frame after the drag. The next round's
 * variants are compiled during the current round (./nextRoundWarm.ts).
 *
 * Test hook: `__r6test.call('destruction')` → state summary at the current time (subjects, holes, pieces,
 * barricades, melee counts). Raycasts through holes: `engine.raycast` (map system).
 */
import type { DestructionEvent, RoundData, Vec3 } from '@r6/shared';
import type * as THREE from 'three';
import { VSMShadowMap, WebGLRenderTarget } from 'three';
import { prefetchMatch, prefetchRound } from '../../data';
import { gadgetInfo } from '../../data/gadgets';
import { registerTestHook } from '../../test/r6test';
import type { EngineContext } from '../engine/context';
import { whenLinked } from '../engine/EngineProgramGate';
import { getLightingRig } from '../engine/lighting';
import type { MapBreakables } from '../engine/mapLoader';
import { registerSystem } from '../engine/registry';
import { dragging, RefreshSchedule, SCRUB_UPLOAD_MS, scrubFlags } from '../engine/scrubSystems';
import { trackWarmup, warmupState } from '../engine/warmups';
import { usePlayback } from '../playback/store';
import { BarricadeHoles, barricadeHoleEvents } from './barricadeHoles';
import { BarricadeLayer, type RayFn, setBarricadeModelProvider } from './barricades';
import { BindCompile, freshItems } from './bindWarm';
import { ChargeDebris, chargeDetonations, chargeKindOfUid } from './chargeDebris';
import { compileShadowDepth, isShadowDepth, ShadowDepthWarm } from './depthWarm';
import { destructionMotion } from './motion';
import { NextRoundWarm, nextRoundOf, warmProxies } from './nextRoundWarm';
import { realBarricadeProvider } from './realBarricades';
import { rebindFlags } from './rebindFlags';
import { noteRegions, type RegionReach, regionFlags } from './regions';
import { deviceLookup, ReinforcementHoles, reinforcementIds, reinforcementPlans } from './reinforcements';
import {
  HoleRubble,
  RUBBLE_MAX,
  RUBBLE_MIN_RADIUS,
  type RubbleChunk,
  type RubbleSurface,
  rubbleChunks,
  sortRubble,
} from './rubble';
import { type BarricadeSubject, DestructionRuntime, type SubjectSummary } from './runtime';
import { compileProxies, ELEM_MODE } from './shader';

export {
  type BarricadeFrame,
  type BarricadeModel,
  type BarricadeModelProvider,
  type BarricadeModelRequest,
  setBarricadeModelProvider,
} from './barricades';

/** Longest wait (ms) of the static shadow refresh after a rebind for its shadow-pass programs (unit 110). */
const SHADOW_WARM_WAIT_MS = 3000;

const vsm = (ctx: EngineContext) => ctx.renderer.shadowMap.type === VSMShadowMap;

/** Main-thread budget per frame (ms) for fitting the next round's barricades ahead (unit 110). */
const PREFIT_MS = 2;
/** Main-thread budget per frame (ms) for laying the round's hole rubble (unit 134; a floor ray per hole side). */
const RUBBLE_MS = 2;

/** Wall-clock seconds between shadow refreshes while playing. */
const SHADOW_INTERVAL = 1;

/**
 * Bumped whenever the folded destruction state changes what the map shows (holes, removed or broken
 * surfaces), including the refold after a seek. Views that cache the map (the minimap tiles) key on it.
 */
export const destructionEpoch = { value: 0 };

/**
 * Unit 149: what a local change can reach (./regions.ts `reachBox`): its pieces' sweep and the sun's shadow
 * direction. Undefined with `regionFlags.bounds` off (the fixed `REGION_MARGIN_M`).
 */
function regionReach(ctx: EngineContext, rt: DestructionRuntime): RegionReach | undefined {
  if (!regionFlags.bounds) return undefined;
  const sun = getLightingRig(ctx.scene)?.sunTowards();
  return { sun: sun?.shadows ? sun.dir : null, motion: (o) => rt.motion.windows.get(o) };
}

export function register(): void {
  let runtime: DestructionRuntime | null = null;
  let boundRoot: unknown = null;
  let boundRound: RoundData | null | undefined;
  let layer: BarricadeLayer | null = null;
  let bholes: BarricadeHoles | null = null;
  let rholes: ReinforcementHoles | null = null;
  let debris: ChargeDebris | null = null;
  /** Unit 134: rubble under large holes, laid a few surfaces per frame after a bind. */
  let rubble: HoleRubble | null = null;
  let rubbleQueue: RubbleSurface[] | null = null;
  let rubbleAcc: RubbleChunk[] = [];
  /** Charges of the bound round whose kind was not known yet (gadget manifests still loading). */
  let debrisPending = false;
  let reinforcementSet: Set<string> = new Set();
  /** Static shadow map refreshes for destruction changes (drag-aware, ../engine/scrubSystems.ts). */
  const shadows = new RefreshSchedule(SHADOW_INTERVAL);
  /** A discrete seek (not a drag's) since the last update: refresh the shadow map at once. */
  let seeked = false;
  /** Engine context of the bound system (for the warm-up's compile). */
  let bound: EngineContext | null = null;
  const warm = new NextRoundWarm({
    next: async (round, signal) => {
      if (!round.matchId || round.roundIndex === undefined) return null;
      const ref = nextRoundOf(await prefetchMatch(round.matchId), round);
      if (!ref) return null;
      const next = await prefetchRound(ref, signal);
      return next.header?.worldId === round.header?.worldId ? next : null;
    },
    plan: (next) => {
      if (!runtime || !bound) return null;
      const plan = runtime.planRound(next, [], reinforcementIds(next));
      const items = runtime.plannedVariants(plan);
      // unit 110: its barricades' doorway fits, a few per frame (update)
      if (rebindFlags.rebind) prefits = [...plan.barricades];
      // unit 110: and the shadow pass's depth programs of its casters
      if (depthWarm && rebindFlags.shadowWarm)
        items.push(...depthWarm.items(runtime.plannedCasters(plan), vsm(bound)));
      return items;
    },
    compiled: (m) =>
      !!bound &&
      !!(bound.renderer.properties.get(m) as { currentProgram?: unknown } | undefined)?.currentProgram,
    compile: (items) => {
      const ctx = bound;
      if (!ctx || typeof ctx.renderer.compileAsync !== 'function') return Promise.resolve();
      const camera = ctx.activeCamera ?? ctx.camera;
      const lit = items.filter((it) => !isShadowDepth(it));
      const depth = items.filter(isShadowDepth);
      return Promise.all([
        lit.length ? ctx.renderer.compileAsync(warmProxies(lit), camera, ctx.scene) : null,
        compileShadowDepth(ctx.renderer, depth, camera, ctx.scene, depthOpts()),
      ]);
    },
  });
  /** Unit 110: shadow-pass depth programs of the breakable chunks (./depthWarm.ts), per loaded map. */
  let depthWarm: ShadowDepthWarm | null = null;
  /** Unit 130: the rebind's new variants, held in the gate and compiled through the pace queue (./bindWarm.ts). */
  const pace = new BindCompile({
    compile: (items, key) => {
      const ctx = bound;
      if (!ctx?.compilePrograms) return Promise.resolve();
      return ctx.compilePrograms(warmProxies(items), ctx.activeCamera ?? ctx.camera, {
        clipped: key === 'plain' ? 'never' : 'now',
      });
    },
    hold: (objects) => bound?.holdPrograms?.(objects, true) ?? (() => undefined),
  });
  /** Unit 130: the bound map's every caster state compiled (`warmMapDepth`), once per map. */
  let mapDepthDone = false;
  /** Unit 130 stats: depth stand-ins of the map-load warm-up, and its wall ms to linked. */
  const mapDepthStats = { items: 0, ms: -1 };
  /** Unit 130: a render target standing in for the shadow map before the first shadow pass made it. */
  let fallbackTarget: WebGLRenderTarget | null = null;
  const depthOpts = () => {
    fallbackTarget ??= new WebGLRenderTarget(1, 1);
    return {
      fallback: fallbackTarget,
      waitLinked: rebindFlags.depthDirect ? whenLinked : undefined,
    };
  };
  /** Unit 110: the next round's barricades still to fit against the intact map (`BarricadeLayer.prefit`). */
  let prefits: BarricadeSubject[] = [];
  /**
   * Unit 110: the bind's shadow-pass programs still linking; this system's static shadow refresh waits for them
   * (at most `SHADOW_WARM_WAIT_MS`), so it never compiles one inside the pass.
   */
  let shadowHold: { at: number; until: number; done: boolean } | null = null;
  /** Unit 110 stats (`__r6test.call('destruction').shadowWarm`): rebinds that waited, and the last wait (ms). */
  const holdStats = { holds: 0, lastMs: 0 };
  /** TEST-ONLY synthetic events (`destruction.stress`), kept across round rebinds of the same map. */
  let stressExtra: DestructionEvent[] = [];

  registerSystem({
    id: 'destruction',
    order: 10,
    init(ctx: EngineContext) {
      // map raycasts as the map stands now (intact soft walls are door jambs too; broken ones are gone)
      const ray: RayFn = (o: Vec3, d: Vec3, far: number) => {
        const h = runtime?.map.raycaster.raycast(o, d, far);
        return h ? { distance: h.distance, point: h.point } : null;
      };
      // intact barricades are unit 36's real models (devices layer); this layer adds the break debris
      const offProvider = setBarricadeModelProvider(realBarricadeProvider(ctx.world));
      layer = new BarricadeLayer(ray);
      // bullet / melee / blast holes in the real barricade models
      bholes = new BarricadeHoles(ctx.world);
      // hard-breach cuts / breaks in the devices layer's reinforcement models
      rholes = new ReinforcementHoles(ctx.world, deviceLookup(ctx.world));
      debris = new ChargeDebris();
      ctx.world.add(debris.group);
      rubble = new HoleRubble();
      ctx.world.add(rubble.group);
      ctx.world.add(layer.group);
      ctx.addRaycastTarget(layer.group);
      bound = ctx;
      // a drag's seeks do not force a refresh (the schedule refreshes once the drag ends)
      const offSeek = ctx.on('seek', () => {
        if (!dragging()) seeked = true;
      });
      const offRound = ctx.on('round', () => {
        boundRound = undefined; // rebind on the next update
      });
      const hook = registerTestHook('destruction', () => summary(ctx));
      // TEST-ONLY: synthetic breaks / holes over every breakable (frame-rate tests on stress scenes)
      const stressHook = registerTestHook('destruction.stress', ((o?: {
        t?: number;
        breakEvery?: number;
        holeEvery?: number;
      }) =>
        import('./testing/stressBreakables').then((m) => {
          if (!runtime) return null;
          stressExtra = m.stressEvents(runtime.objects, o?.t ?? ctx.time + 0.1, o);
          runtime.bindRound(ctx.round, stressExtra, reinforcementSet);
          destructionEpoch.value++;
          layer?.bind(runtime.barricades);
          seeked = true;
          return { events: stressExtra.length };
        })) as unknown as () => unknown);
      return () => {
        offSeek();
        offRound();
        offProvider();
        hook();
        stressHook();
        if (layer) {
          ctx.removeRaycastTarget(layer.group);
          ctx.world.remove(layer.group);
          layer.dispose();
          layer = null;
        }
        bholes?.dispose();
        bholes = null;
        rholes?.dispose();
        rholes = null;
        if (debris) {
          ctx.world.remove(debris.group);
          debris.dispose();
          debris = null;
        }
        if (rubble) {
          ctx.world.remove(rubble.group);
          rubble.dispose();
          rubble = null;
        }
        rubbleQueue = null;
        rubbleAcc = [];
        runtime?.dispose();
        runtime = null;
        destructionMotion.log = null;
        boundRoot = null;
        boundRound = undefined;
        warm.bind(null);
        pace.cancel();
        shadows.reset();
        bound = null;
        fallbackTarget?.dispose();
        fallbackTarget = null;
      };
    },
    update(ctx: EngineContext) {
      const root = ctx.map?.root ?? null;
      if (root !== boundRoot) {
        runtime?.dispose();
        runtime = null;
        destructionMotion.log = null;
        boundRoot = root;
        boundRound = undefined;
        const b = root?.userData.breakables as MapBreakables | undefined;
        if (b) runtime = new DestructionRuntime(b);
        depthWarm = b ? new ShadowDepthWarm(b.gpu) : null;
        mapDepthDone = false;
        shadowHold = null;
        prefits = [];
        layer?.forgetFits();
        stressExtra = [];
        warm.bind(null);
        pace.cancel();
      }
      if (!runtime) return;
      // unit 130: every depth program the map's chunks can draw with, before the first bind
      if (!mapDepthDone) {
        mapDepthDone = true;
        warmMapDepth(ctx, runtime);
      }
      if (boundRound !== ctx.round) {
        boundRound = ctx.round;
        reinforcementSet = reinforcementIds(ctx.round);
        runtime.leanRebind = rebindFlags.rebind;
        runtime.wideBands = rebindFlags.edges;
        if (layer) layer.useFits = rebindFlags.rebind;
        prefits = [];
        runtime.bindRound(ctx.round, stressExtra, reinforcementSet);
        layer?.bind(runtime.barricades);
        bholes?.bind(barricadeHoleEvents(ctx.round, new Set(runtime.barricades.map((b) => b.entityId))));
        rholes?.bind(reinforcementPlans(ctx.round, reinforcementSet));
        debrisPending = true;
        rubbleQueue = runtime.holedSurfaces(RUBBLE_MIN_RADIUS);
        rubbleAcc = [];
        rubble?.bind([]);
        shadowHold = precompile(ctx, runtime);
        warm.bind(ctx.round);
        seeked = true;
      }
      // a drag writes its state changes within a per-frame budget; the first frame after it writes the rest
      const drag = dragging();
      if (runtime.update(ctx.time, ctx.renderer, drag ? SCRUB_UPLOAD_MS : Number.POSITIVE_INFINITY) > 0) {
        // unit 115: small holes made while playing re-draw only the minimap tiles they touch (./regions.ts)
        if (
          !(regionFlags.on && !drag && !seeked && noteRegions(runtime, undefined, regionReach(ctx, runtime)))
        )
          destructionEpoch.value++;
      }
      // unit 149: the minimap tiles read where and until when pieces fly (./motion.ts)
      destructionMotion.log = runtime.motion;
      runtime.map.gpu.setTime(ctx.time);
      // unit 134: the hole edges switch changes hole outlines (shadows, minimap) but no program
      if (runtime.map.gpu.uniforms.r6DEdges.value !== (rebindFlags.edges ? 1 : 0)) {
        runtime.map.gpu.setEdges(rebindFlags.edges);
        shadows.mark();
        destructionEpoch.value++;
      }
      const rt = runtime;
      if (layer) {
        layer.group.visible = ctx.settings.render?.showBreakables !== false;
        layer.update(ctx.time, (s) => rt.fold.states[s]);
      }
      bholes?.update(ctx.time);
      rholes?.update(ctx.time);
      if (debris) {
        if (debrisPending) bindDebris(ctx, runtime);
        debris.group.visible = ctx.settings.render?.showBreakables !== false;
        debris.update(ctx.time);
      }
      if (rubble) {
        if (rubbleQueue && !drag) layRubble(ctx, runtime);
        rubble.group.visible = rebindFlags.edges && ctx.settings.render?.showBreakables !== false;
        rubble.update(ctx.time);
      }
      if (runtime.takeVisibilityChange()) shadows.mark();
      // unit 110: the refresh after a rebind waits for its shadow-pass programs (they link meanwhile)
      if (shadowHold && (shadowHold.done || performance.now() >= shadowHold.until)) {
        holdStats.lastMs = Math.round(performance.now() - shadowHold.at);
        shadowHold = null;
      }
      if (!shadowHold) {
        if (shadows.frame(performance.now() / 1000, { seeked, playing: ctx.playing, dragging: drag })) {
          const rig = getLightingRig(ctx.scene);
          if (rig) rig.shadowDestruction = true; // breakables only (unit 112: over the cached static layer)
        }
        seeked = false;
      }
      // unit 110: the next round's barricade fits, within a small budget, never during a drag
      if (prefits.length && layer && rt.intactKnown && !drag && !usePlayback.getState().scrubbing) {
        const t0 = performance.now();
        while (prefits.length && performance.now() - t0 < PREFIT_MS) {
          const b = prefits.pop() as BarricadeSubject;
          layer.prefit(b, (o, d, far) => rt.rayIntact(o, d, far));
        }
      }
      warm.update({
        dt: ctx.dt,
        playing: ctx.playing,
        dragging: usePlayback.getState().scrubbing,
        nowMs: performance.now(),
        on: scrubFlags.nextRoundWarm,
      });
    },
  });

  /**
   * Breach-charge debris needs the charges' gadget names (manifests load with the devices layer): bind once
   * every gadget track of the round has its info, or after 20 s with what is known.
   */
  let debrisSince = 0;
  function bindDebris(ctx: EngineContext, rt: DestructionRuntime) {
    if (!debris) return;
    const now = performance.now() / 1000;
    if (!debrisSince) debrisSince = now;
    const gadgets = (ctx.round?.devices ?? []).filter((d) => d.kind === 'gadget');
    const known = gadgets.every((d) => {
      const uid = (d as { assetUid?: string }).assetUid;
      return !uid || uid === '0' || chargeKindOfUid(uid) !== undefined || gadgetInfo(uid) !== undefined;
    });
    if (!known && now - debrisSince < 20) return;
    debrisPending = false;
    debrisSince = 0;
    const floorAt = (x: number, y: number, top: number) => {
      const h = rt.map.raycaster.raycast([x, y, top], [0, 0, -1], 40, { skipElements: true });
      return h ? h.point[2] : null;
    };
    debris.bind(chargeDetonations(ctx.round), floorAt);
  }

  /**
   * Unit 134: lay the bound round's hole rubble within RUBBLE_MS per frame (floor rays against the intact map);
   * once every surface is done, bind it and compile its programs ahead of the first chunk's time.
   */
  function layRubble(ctx: EngineContext, rt: DestructionRuntime): void {
    const queue = rubbleQueue;
    if (!queue || !rubble || !rt.intactKnown) return;
    const floorAt = (x: number, y: number, top: number) => {
      const h = rt.rayIntact([x, y, top], [0, 0, -1], 40);
      return h ? h.point[2] : null;
    };
    const t0 = performance.now();
    while (queue.length && rubbleAcc.length < RUBBLE_MAX && performance.now() - t0 < RUBBLE_MS)
      rubbleAcc.push(...rubbleChunks([queue.shift() as RubbleSurface], floorAt));
    if (queue.length && rubbleAcc.length < RUBBLE_MAX) return;
    rubbleQueue = null;
    rubble.bind(sortRubble(rubbleAcc).slice(0, RUBBLE_MAX));
    rubbleAcc = [];
    const proxies = rubble.compileProxies();
    if (proxies.length && typeof ctx.renderer.compileAsync === 'function') {
      const g = compileProxies(proxies as THREE.Mesh[]);
      const p = settle(() => ctx.renderer.compileAsync(g, ctx.activeCamera ?? ctx.camera, ctx.scene));
      if (warmupState.loading)
        void trackWarmup(
          'destruction',
          p.catch(() => {}),
        );
      else p.catch(() => {});
    }
  }

  /**
   * The round's destruction variants are new programs: link them in parallel now (compileAsync) instead of
   * one by one, blocking, on their first draw (real Outback R02: 71 programs).
   */
  function precompile(ctx: EngineContext, rt: DestructionRuntime): typeof shadowHold {
    pace.cancel();
    if (typeof ctx.renderer.compileAsync !== 'function') return null;
    let meshes = rt.variantMeshes();
    const camera = ctx.activeCamera ?? ctx.camera;
    // unit 130: the variants no round compiled yet, paced, their chunks held in the gate until linked
    if (rebindFlags.pace && meshes.length && ctx.compilePrograms && ctx.holdPrograms) {
      const items = meshes.map((mesh) => ({ mesh, material: mesh.material as THREE.Material }));
      const fresh = freshItems(items, (m) => compiled(ctx, m));
      if (fresh.length) {
        const held = new Set(fresh.map((it) => it.material));
        const done = pace.start(
          fresh,
          meshes.filter((m) => held.has(m.material as THREE.Material)),
          true,
        );
        if (warmupState.loading) void trackWarmup('destruction', done);
        meshes = meshes.filter((m) => !held.has(m.material as THREE.Material));
      }
    }
    if (meshes.length)
      settle(() => ctx.renderer.compileAsync(compileProxies(meshes), camera, ctx.scene)).catch(() => {});
    // unit 110: the shadow pass's depth programs of this round's casters. All of them go through compile (a
    // program-cache hit when built before; it also catches a key that changed with the lights); the refresh is
    // held only while one is still linking.
    if (!depthWarm || !rebindFlags.shadowWarm) return null;
    const items = depthWarm.items(rt.casters(), vsm(ctx));
    if (!items.length) return null;
    const p = settle(() => compileShadowDepth(ctx.renderer, items, camera, ctx.scene, depthOpts()));
    if (items.every((it) => linked(ctx, it.material))) {
      p.catch(() => {});
      return null;
    }
    const at = performance.now();
    const hold = { at, until: at + SHADOW_WARM_WAIT_MS, done: false };
    holdStats.holds++;
    const done = () => {
      hold.done = true;
    };
    void trackWarmup('destruction', p.then(done, done));
    return hold;
  }

  /**
   * Unit 130: the depth programs of every caster state the map's chunks can take in any round
   * (`DestructionRuntime.mapCasters`): a handful of stand-ins, compiled once per map under the loading screen,
   * so no round change builds one (real Chalet R04 → R05: a holed chunk without a map made a new
   * `destruction-depth-holes` key, and the frames around its link waited 650–780 ms for the GPU process).
   */
  function warmMapDepth(ctx: EngineContext, rt: DestructionRuntime): void {
    if (!rebindFlags.mapDepth || !depthWarm || !ctx.renderer.shadowMap.enabled) return;
    const items = depthWarm.items(rt.mapCasters(), vsm(ctx));
    mapDepthStats.items = items.length;
    mapDepthStats.ms = -1;
    if (!items.length) return;
    const t0 = performance.now();
    const p = settle(() =>
      compileShadowDepth(ctx.renderer, items, ctx.activeCamera ?? ctx.camera, ctx.scene, depthOpts()),
    ).then(
      () => {
        mapDepthStats.ms = Math.round(performance.now() - t0);
      },
      () => undefined,
    );
    if (warmupState.loading) void trackWarmup('destruction', p);
  }

  /** A compile call as a promise: a synchronous throw (in three's compile) rejects it instead of escaping the tick. */
  function settle(run: () => Promise<unknown>): Promise<unknown> {
    try {
      return run();
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** three has a program for this material (built or compiled ahead; maybe still linking). */
  function compiled(ctx: EngineContext, m: THREE.Material): boolean {
    return !!(ctx.renderer.properties.get(m) as { currentProgram?: unknown } | undefined)?.currentProgram;
  }

  /** The material's current program exists and has finished linking (no stall at its first use). */
  function linked(ctx: EngineContext, m: THREE.Material): boolean {
    const prog = (
      ctx.renderer.properties.get(m) as { currentProgram?: { isReady?: () => boolean } } | undefined
    )?.currentProgram;
    return !!prog && prog.isReady?.() !== false;
  }

  function summary(ctx: EngineContext) {
    if (!runtime) return { t: ctx.time, loaded: false };
    const rt = runtime;
    const now = rt.fold.appliedTime;
    const n = rt.objects.length;
    const all: SubjectSummary[] = [];
    for (let s = 0; s < rt.fold.states.length; s++) all.push(rt.subjectSummary(s, now));
    const counts: Record<string, number> = {};
    for (const s of all) counts[s.state] = (counts[s.state] ?? 0) + 1;
    const interesting = all.filter(
      (s) => s.state !== 'intact' || s.subject >= n || !rt.objects[s.subject]?.derived,
    );
    const b = rt.map;
    let shown = 0;
    let flying = 0;
    let landed = 0;
    for (let e = 0; e < b.index.elemCount; e++) {
      if (b.index.elemPiece[e] < 0 || !b.visible[e]) continue;
      shown++;
      const r = b.gpu.elemRecord(e); // [mode, tBreak, obj, fadeAt][pivot, tLand]…
      if (r[0] !== ELEM_MODE.flying) continue;
      if (now - r[1] < r[7]) flying++;
      else landed++;
    }
    return {
      t: now,
      loaded: true,
      source: b.index.source,
      objects: n,
      subjects: rt.fold.states.length,
      elements: b.index.elemCount,
      counts,
      events: { ...rt.stats, applied: rt.fold.appliedCount, total: rt.fold.events.length },
      melee: rt.meleeAt(now),
      pieces: { shown, flying, landed },
      atlas: {
        tiles: rt.atlas.tileCount,
        overflow: rt.atlas.overflow,
        scale: rt.atlas.planScale,
        size: rt.atlas.size,
      },
      chunks: {
        destruction: b.chunks.filter((c) => !c.pieces).length,
        modes: rt.chunkModes,
        pieces: b.chunks.filter((c) => c.pieces).length,
        drawnPieces: b.chunks.filter((c) => c.pieces && !c.rt.stateHidden).length,
      },
      patch: b.gpu.patchResult,
      // unit 101: state not written yet (drag budget), shadow refreshes for destruction, next-round warm-up
      pending: rt.pendingCount,
      shadowRefreshes: shadows.count,
      warm: { ...warm.stats },
      // unit 130: the rebind's new variants compiled one per step
      pace: { ...pace.stats, running: pace.running },
      // unit 110: shadow-pass depth stand-ins compiled ahead, rebinds whose shadow refresh waited for them
      shadowWarm: {
        standIns: depthWarm?.size ?? 0,
        waiting: !!shadowHold,
        ...holdStats,
        map: { ...mapDepthStats },
      },
      // changed subjects first, so the cap never hides what the round did
      list: [
        ...interesting.filter((s) => s.state !== 'intact'),
        ...interesting.filter((s) => s.state === 'intact'),
      ].slice(0, 400),
      barricades: layer?.summary() ?? [],
      barricadeHoles: bholes?.shown() ?? {},
      reinforcements: rholes?.summary(now) ?? [],
      chargeDebris: debris?.summary(now) ?? null,
      rubble: rubble
        ? { chunks: rubble.count, shown: rubble.shown, pending: rubbleQueue?.length ?? 0 }
        : null,
    };
  }
}
