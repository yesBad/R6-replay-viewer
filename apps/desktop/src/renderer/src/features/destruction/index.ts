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
import { prefetchMatch, prefetchRound } from '../../data';
import { gadgetInfo } from '../../data/gadgets';
import { registerTestHook } from '../../test/r6test';
import type { EngineContext } from '../engine/context';
import { getLightingRig } from '../engine/lighting';
import type { MapBreakables } from '../engine/mapLoader';
import { registerSystem } from '../engine/registry';
import { dragging, RefreshSchedule, SCRUB_UPLOAD_MS, scrubFlags } from '../engine/scrubSystems';
import { usePlayback } from '../playback/store';
import { BarricadeHoles, barricadeHoleEvents } from './barricadeHoles';
import { BarricadeLayer, type RayFn, setBarricadeModelProvider } from './barricades';
import { ChargeDebris, chargeDetonations, chargeKindOfUid } from './chargeDebris';
import { NextRoundWarm, nextRoundOf, warmProxies } from './nextRoundWarm';
import { realBarricadeProvider } from './realBarricades';
import { noteRegions, regionFlags } from './regions';
import { deviceLookup, ReinforcementHoles, reinforcementIds, reinforcementPlans } from './reinforcements';
import { DestructionRuntime, type SubjectSummary } from './runtime';
import { compileProxies, ELEM_MODE } from './shader';

export {
  type BarricadeFrame,
  type BarricadeModel,
  type BarricadeModelProvider,
  type BarricadeModelRequest,
  setBarricadeModelProvider,
} from './barricades';

/** Wall-clock seconds between shadow refreshes while playing. */
const SHADOW_INTERVAL = 1;

/**
 * Bumped whenever the folded destruction state changes what the map shows (holes, removed or broken
 * surfaces), including the refold after a seek. Views that cache the map (the minimap tiles) key on it.
 */
export const destructionEpoch = { value: 0 };

export function register(): void {
  let runtime: DestructionRuntime | null = null;
  let boundRoot: unknown = null;
  let boundRound: RoundData | null | undefined;
  let layer: BarricadeLayer | null = null;
  let bholes: BarricadeHoles | null = null;
  let rholes: ReinforcementHoles | null = null;
  let debris: ChargeDebris | null = null;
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
      return runtime.plannedVariants(plan);
    },
    compiled: (m) =>
      !!bound &&
      !!(bound.renderer.properties.get(m) as { currentProgram?: unknown } | undefined)?.currentProgram,
    compile: (items) => {
      const ctx = bound;
      if (!ctx || typeof ctx.renderer.compileAsync !== 'function') return Promise.resolve();
      return ctx.renderer.compileAsync(warmProxies(items), ctx.activeCamera ?? ctx.camera, ctx.scene);
    },
  });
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
        runtime?.dispose();
        runtime = null;
        boundRoot = null;
        boundRound = undefined;
        warm.bind(null);
        shadows.reset();
        bound = null;
      };
    },
    update(ctx: EngineContext) {
      const root = ctx.map?.root ?? null;
      if (root !== boundRoot) {
        runtime?.dispose();
        runtime = null;
        boundRoot = root;
        boundRound = undefined;
        const b = root?.userData.breakables as MapBreakables | undefined;
        if (b) runtime = new DestructionRuntime(b);
        stressExtra = [];
        warm.bind(null);
      }
      if (!runtime) return;
      if (boundRound !== ctx.round) {
        boundRound = ctx.round;
        reinforcementSet = reinforcementIds(ctx.round);
        runtime.bindRound(ctx.round, stressExtra, reinforcementSet);
        layer?.bind(runtime.barricades);
        bholes?.bind(barricadeHoleEvents(ctx.round, new Set(runtime.barricades.map((b) => b.entityId))));
        rholes?.bind(reinforcementPlans(ctx.round, reinforcementSet));
        debrisPending = true;
        precompile(ctx, runtime);
        warm.bind(ctx.round);
        seeked = true;
      }
      // a drag writes its state changes within a per-frame budget; the first frame after it writes the rest
      const drag = dragging();
      if (runtime.update(ctx.time, ctx.renderer, drag ? SCRUB_UPLOAD_MS : Number.POSITIVE_INFINITY) > 0) {
        // unit 115: small holes made while playing re-draw only the minimap tiles they touch (./regions.ts)
        if (!(regionFlags.on && !drag && !seeked && noteRegions(runtime))) destructionEpoch.value++;
      }
      runtime.map.gpu.setTime(ctx.time);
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
      if (runtime.takeVisibilityChange()) shadows.mark();
      if (shadows.frame(performance.now() / 1000, { seeked, playing: ctx.playing, dragging: drag })) {
        const rig = getLightingRig(ctx.scene);
        if (rig) rig.shadowDestruction = true; // breakables only (unit 112: over the cached static layer)
      }
      seeked = false;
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
   * The round's destruction variants are new programs: link them in parallel now (compileAsync) instead of
   * one by one, blocking, on their first draw (real Outback R02: 71 programs).
   */
  function precompile(ctx: EngineContext, rt: DestructionRuntime) {
    const meshes = rt.variantMeshes();
    if (!meshes.length || typeof ctx.renderer.compileAsync !== 'function') return;
    ctx.renderer
      .compileAsync(compileProxies(meshes), ctx.activeCamera ?? ctx.camera, ctx.scene)
      .catch(() => {});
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
      // changed subjects first, so the cap never hides what the round did
      list: [
        ...interesting.filter((s) => s.state !== 'intact'),
        ...interesting.filter((s) => s.state === 'intact'),
      ].slice(0, 400),
      barricades: layer?.summary() ?? [],
      barricadeHoles: bholes?.shown() ?? {},
      reinforcements: rholes?.summary(now) ?? [],
      chargeDebris: debris?.summary(now) ?? null,
    };
  }
}
