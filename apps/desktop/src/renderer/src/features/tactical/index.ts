/**
 * Tactical overhead & minimap (unit 27).
 *
 * Overhead (`C`): orthographic top-down camera following the followed player, the map clipped at the
 * viewed floor's top with section caps so cut walls read as solid plan walls, everything below the floor
 * dimmed. Floor = followed player's feet z with hysteresis (auto) or manual (`[` / `]`, `\` = auto),
 * shown by a floor indicator. Zoom: PgUp/PgDn + wheel (at the cursor once panned). Drag pans (detaches
 * from the player); double-click, the Recentre button or following another player recentres.
 *
 * Markers (both views): operator discs, FOV cones, short trails, death X, defuser, drones/cameras in
 * team colours, dimmed when on another floor.
 *
 * Minimap: `<Minimap/>` (HUD slot) shows a render-target view of the real 3D map centred on the followed
 * player and rotated with their heading (see ./minimapRender.ts).
 */
import type { AssetManifest, FloorKey, MapSceneManifest, RoundData, ViewState } from '@r6/shared';
import * as THREE from 'three';
import { invoke, on } from '../../bridge';
import { bindHotkey } from '../../input/keymap';
import { markReady, registerTestHook } from '../../test/r6test';
import { sampleView } from '../camera';
import { destructionEpoch } from '../destruction';
import { destructionMotion, motionFlags } from '../destruction/motion';
import { RegionTiles } from '../destruction/regions';
import type { CameraModeController, EngineContext } from '../engine/context';
import { experimentEpoch, minimapTuning } from '../engine/EngineProfile';
import { programGateEpoch } from '../engine/EngineProgramGate';
import { afterNextFrame } from '../engine/EngineRoundCost';
import { getLightingRig } from '../engine/lighting';
import { SLAB_PREPASS_LAYER, setDepthSlab } from '../engine/map/depthBatch';
import { registerSystem } from '../engine/registry';
import { dragging, HeldValue, SCRUB_MINIMAP_MS } from '../engine/scrubSystems';
import { playback, usePlayback } from '../playback/store';
import { type CapStyle, DEFAULT_CAP_STYLE, SectionCaps } from './caps';
import {
  autoFloor,
  clipZForFloor,
  dimZForFloor,
  estimateSurfaces,
  type FloorSource,
  isBelowGround,
  resolveFloors,
  selectFloor,
  stepFloor,
} from './floors';
import { walkedMask } from './footprint';
import { MarkerLayer, type MarkerView, markerBuildFlags } from './markers';
import { MotionTiles } from './minimapMotion';
import {
  activeMinimapSink,
  MinimapRenderer,
  type MinimapSink,
  minimapHost,
  nearPlaneCut,
} from './minimapRender';
import { quarterStop, TILE_M, type TileFrame, tilePixels, tilesRescale, tileTuning } from './minimapTiles';
import { overheadFlags } from './overheadFlags';
import { OverheadOverlay } from './overlay';
import {
  clampHalfHeight,
  dragToWorld,
  metresPerPixel,
  screenToWorld,
  smoothing,
  type Vec2,
  yawOf,
  zoomAt,
} from './transforms';
import { placeTopDown, setClipPlane, setOrthoFrustum } from './view';

export type { MinimapProps } from './Minimap';
export { Minimap } from './Minimap';

/** Live overhead state (read by HUD / tests; mutated by the controller and input). */
export const overhead = {
  centre: [0, 0] as [number, number],
  halfHeight: 25,
  floor: undefined as FloorKey | undefined,
  /** Zoom target (PgUp/PgDn ease towards it). */
  targetHalfHeight: 25,
  /** Following the followed player (false once panned). */
  follow: true,
  /** Current clip height (replay z), Infinity = none. */
  clipZ: Number.POSITIVE_INFINITY,
};

const ZOOM_STEP = 1.25;

/** Marker styling per target: the full-screen overhead and the small minimap. */
interface MarkerStyle {
  iconPx: number;
  conePx: number;
  coneAlpha: number;
}
const OVERHEAD_STYLE: MarkerStyle = { iconPx: 30, conePx: 72, coneAlpha: 0.75 };
const MINIMAP_STYLE: MarkerStyle = { iconPx: 17, conePx: 30, coneAlpha: 0.45 };
/** Feet this far (m) under a basement's cut count as walking at its level (the cut is 1.6 m up). */
const WALK_BELOW_CUT = 3.2;

type Bounds = MapSceneManifest['bounds'];

/** −1 when the world root is mirrored (WORLD_ROOT_SCALE), else 1. */
function mirrorSign(ctx: EngineContext): number {
  return Math.sign(ctx.world.scale.x) || 1;
}

/**
 * The main view's adaptation in quarter stops (0 with `minimapTuning.tileAdapt` off): tiles are lit at the
 * adaptation of the frame they were drawn in, so a tile re-renders once it is off by a quarter stop.
 */
function adaptEpoch(ctx: EngineContext): number {
  // unit 115: with the rescale the tiles carry their adaptation instead (`tileAdaptation`; unit 133: also while it
  // settles, `tileTuning.settleMs`)
  const a = minimapTuning.tileAdapt && !tilesRescale() ? getLightingRig(ctx.scene)?.adapt : undefined;
  return a && a > 0 ? quarterStop(a) * 15_485_863 : 0;
}

/**
 * Unit 115: the adaptation tiles are rescaled to (`tileTuning.rescaleStops`, unit 133 `settleMs`), undefined
 * without the rescale.
 */
function tileAdaptation(ctx: EngineContext): number | undefined {
  return minimapTuning.tileAdapt && tilesRescale() ? getLightingRig(ctx.scene)?.adapt : undefined;
}

/**
 * Unit 133: whether the main view's adaptation has held its quarter stop for `tileTuning.settleMs` (the tiles off
 * by a quarter stop are drawn again only then; meanwhile their quads rescale them).
 */
class AdaptSettle {
  private q = Number.NaN;
  private since = 0;
  settled(a: number | undefined, now: number): boolean {
    if (!(a !== undefined && a > 0)) return true;
    const q = quarterStop(a);
    if (q !== this.q) {
      this.q = q;
      this.since = now;
    }
    return now - this.since >= tileTuning.settleMs;
  }
}

/** Map bounds when a MapScene is loaded. */
function boundsOf(ctx: EngineContext): Bounds | null {
  return ctx.map?.manifest.bounds ?? null;
}

/** Camera height above the clip (or the map top when unclipped). */
function eyeHeight(ctx: EngineContext, clipZ: number, fallbackZ: number): { eyeZ: number; far: number } {
  const b = boundsOf(ctx);
  const top = Number.isFinite(clipZ) ? clipZ : Math.max(b?.max[2] ?? fallbackZ + 60, fallbackZ + 10);
  const eyeZ = top + 10;
  const bottom = Math.min(b?.min[2] ?? fallbackZ - 60, fallbackZ - 20);
  return { eyeZ, far: Math.max(50, eyeZ - bottom + 20) };
}

export function register(): void {
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
  ortho.name = 'tactical-overhead';
  const clip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e6);
  const miniCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
  miniCam.name = 'tactical-minimap';
  const miniClip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e6);
  const tileCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
  tileCam.name = 'tactical-minimap-tile';
  const tileClip = new THREE.Plane(new THREE.Vector3(0, -1, 0), 1e6);
  /** Unit 115: per-tile destruction counts (changes while playing). */
  const regionTiles = new RegionTiles();
  /** Unit 149: per-tile phases of the broken pieces' motion. */
  const motionTiles = new MotionTiles();
  /** Unit 149 (e2e): where the minimap was last centred (replay x / y). */
  let lastMiniCentre: [number, number] | null = null;
  const adaptSettle = new AdaptSettle();
  /** Unit 133 (e2e / profiling): what tile renders cost (CPU ms, draws) and what the last one drew. */
  const tileCost = { renders: 0, ms: 0, maxMs: 0, draws: 0, maxDraws: 0, last: [] as string[] };
  /** Unit 115 (e2e / profiling): how often each part of the global tile epoch changed. */
  const epochParts = { destruction: 0, content: 0, gate: 0, experiment: 0, adapt: 0 };
  const PART_KEYS = ['destruction', 'content', 'gate', 'experiment', 'adapt'] as const;
  let lastParts: number[] = [];
  const countParts = (v: number[]) => {
    if (lastParts.length)
      for (let i = 0; i < v.length; i++) if (v[i] !== lastParts[i]) epochParts[PART_KEYS[i]]++;
    lastParts = v;
  };
  /** Identity of the round for the tile cache key (rounds are objects). */
  const roundIds = new WeakMap<object, number>();
  let nextRoundId = 1;

  let markers: MarkerLayer | null = null;
  let caps: SectionCaps | null = null;
  /** The placed gadgets' group (characters system), found among the world's direct children's children. */
  let devicesGroup: THREE.Object3D | null = null;
  let overlay: OverheadOverlay | null = null;
  const minimap = new MinimapRenderer();
  /** Floor / zoom hotkeys, bound only while the overhead is the active view. */
  let unbindKeys: (() => void) | null = null;

  let active = false;
  let snapNext = true;
  /**
   * The scene epoch the minimap tiles key on (destruction, streamed content, adaptation): during a timeline
   * drag it moves at most once a second, and catches up on the first refresh after the drag; the tiles drawn
   * during the drag are drawn again after it (unit 101, ../engine/scrubSystems.ts `HeldValue`).
   */
  const tileEpoch = new HeldValue();
  /** Wall ms of the last minimap render (drag rate limit). */
  let lastDragRender = Number.NEGATIVE_INFINITY;
  let lastFollowed = -1;
  let overheadAuto: FloorKey | undefined;
  let minimapAuto: FloorKey | undefined;
  let colorsKey = '';
  /** The round whose walked ground the caps' exterior sheet holds (`walkSeq` keys it). */
  let walkRound: RoundData | null = null;
  let walkSeq = 0;
  let srcCache: {
    manifest?: MapSceneManifest;
    mapKey?: string;
    round: RoundData | null;
    src: FloorSource;
  } | null = null;

  /** Floors (manifest or game-data) + walking surfaces estimated from this round's player tracks. */
  const floorSource = (ctx: EngineContext): FloorSource => {
    const manifest = ctx.map?.manifest;
    const mapKey = ctx.round?.mapKey ?? manifest?.mapKey;
    const round = ctx.round;
    const c = srcCache;
    if (!c || c.manifest !== manifest || c.mapKey !== mapKey || c.round !== round) {
      const src = resolveFloors(manifest?.floors, mapKey, round?.header?.worldId);
      src.surfaces = round ? estimateSurfaces(src.floors, round.tracks) : undefined;
      srcCache = { manifest, mapKey, round, src };
      return src;
    }
    return c.src;
  };

  /**
   * Section caps for viewing `floor` cut at `clipZ`. Below ground the exterior sheet dims the outdoor
   * ground, except where this round's players walked at that level (feet between `WALK_BELOW_CUT` under
   * the cut and the cut: tunnels, sunken yards).
   */
  const showCaps = (ctx: EngineContext, src: FloorSource, floor: FloorKey | undefined, clipZ: number) => {
    if (!caps) return;
    const basement = isBelowGround(floor) && Number.isFinite(clipZ);
    const round = ctx.round;
    if (basement && round) {
      if (round !== walkRound) {
        walkRound = round;
        walkSeq++;
      }
      caps.setWalked(`${walkSeq}|${clipZ.toFixed(2)}`, (fp) =>
        walkedMask(fp, round.tracks, clipZ - WALK_BELOW_CUT, clipZ),
      );
    }
    caps.show(dimZForFloor(src.floors, floor, src.surfaces), boundsOf(ctx), clipZ, basement);
  };

  const followedFeet = (ctx: EngineContext): [number, number, number] | null => {
    const p = ctx.snapshot?.players[ctx.followed];
    return p ? [p.pos[0], p.pos[1], p.pos[2]] : null;
  };

  const markerView = (
    ctx: EngineContext,
    src: FloorSource,
    floor: FloorKey | undefined,
    clipZ: number,
    mpp: number,
    style: MarkerStyle,
  ): MarkerView => ({
    floors: src.floors,
    floor,
    clipZ,
    mpp,
    followed: ctx.followed,
    ...style,
    trails: true,
    fovDeg: ctx.settings.camera.fovDeg,
  });

  // ── overhead camera mode ──
  const controller: CameraModeController = {
    mode: 'overhead',
    getCamera: () => ortho,
    activate(ctx) {
      active = true;
      snapNext = true;
      overhead.follow = true;
      ctx.renderer.clippingPlanes = [clip];
      overlay?.mount(ctx.canvas.parentElement);
      overlay?.setVisible(true);
      ctx.canvas.style.cursor = 'grab';
      unbindKeys?.();
      unbindKeys = bindKeys(ctx);
    },
    deactivate(ctx) {
      active = false;
      unbindKeys?.();
      unbindKeys = null;
      ctx.renderer.clippingPlanes = [];
      placeSlabPrepass(ortho, null);
      ctx.clipZ = Number.POSITIVE_INFINITY;
      overhead.clipZ = Number.POSITIVE_INFINITY;
      if (markers) markers.group.visible = false;
      caps?.hide();
      overlay?.setVisible(false);
      ctx.canvas.style.cursor = '';
    },
    update(ctx): ViewState | null {
      const v = sampleView(ctx);
      const feet = followedFeet(ctx);
      const src = floorSource(ctx);
      if (ctx.followed !== lastFollowed) {
        if (lastFollowed !== -1) overhead.follow = true;
        lastFollowed = ctx.followed;
      }
      // centre (glide to the followed player; snap on activate / seek)
      if (overhead.follow && feet) {
        const k = snapNext ? 1 : smoothing(ctx.dt, 9);
        overhead.centre = [
          overhead.centre[0] + (feet[0] - overhead.centre[0]) * k,
          overhead.centre[1] + (feet[1] - overhead.centre[1]) * k,
        ];
      }
      overhead.targetHalfHeight = clampHalfHeight(overhead.targetHalfHeight);
      overhead.halfHeight = snapNext
        ? overhead.targetHalfHeight
        : overhead.halfHeight + (overhead.targetHalfHeight - overhead.halfHeight) * smoothing(ctx.dt, 12);
      // floor: auto from feet z (hysteresis) or the manual selection
      if (feet) overheadAuto = autoFloor(src, feet[2] + 0.05, overheadAuto);
      const selection = usePlayback.getState().floor;
      overhead.floor = selectFloor(src.floors, selection, overheadAuto);
      const clipZ = clipZForFloor(src.floors, overhead.floor, src.surfaces);
      overhead.clipZ = clipZ;
      ctx.clipZ = clipZ;
      setClipPlane(clip, ctx.world, clipZ);
      // camera
      const aspect = ctx.size.width / Math.max(1, ctx.size.height);
      const { eyeZ, far } = eyeHeight(ctx, clipZ, feet?.[2] ?? 0);
      setOrthoFrustum(ortho, overhead.halfHeight, aspect, 0.1, far);
      placeTopDown(ortho, ctx.world, overhead.centre[0], overhead.centre[1], eyeZ, 0);
      // the floor cut: the camera's near plane where it lies on the cut (minimapTuning.overheadNearCut), else
      // the clipping plane
      const cut = minimapTuning.overheadNearCut ? nearPlaneCut(ortho, [clip]) : null;
      if (cut !== null) {
        ortho.near = cut;
        ortho.updateProjectionMatrix();
        if (ctx.renderer.clippingPlanes.length) ctx.renderer.clippingPlanes = [];
      } else if (ctx.renderer.clippingPlanes[0] !== clip) ctx.renderer.clippingPlanes = [clip];
      // the viewed floor's opaque chunks lay down depth first (unit 118, overheadFlags.overheadPrepass)
      placeSlabPrepass(
        ortho,
        overheadFlags.overheadPrepass
          ? slabOf(eyeZ, clipZ, dimZForFloor(src.floors, overhead.floor, src.surfaces))
          : null,
      );
      // markers, caps, overlay
      const mpp = metresPerPixel(overhead.halfHeight, ctx.size.height);
      markers?.update(ctx, markerView(ctx, src, overhead.floor, clipZ, mpp, OVERHEAD_STYLE));
      showCaps(ctx, src, overhead.floor, clipZ);
      overlay?.update({ floors: src.floors, floor: overhead.floor, selection, follow: overhead.follow });
      snapNext = false;
      return v;
    },
  };

  /**
   * Hide what a static minimap tile must not hold (characters, devices, effects, decals, markers, the
   * viewmodel); keep the map, the section caps, objects flagged `userData.minimapStatic` and every light (a
   * hidden light would change the programs). Returns the undo.
   */
  const hideDynamic = (ctx: EngineContext): (() => void) => {
    const hidden: THREE.Object3D[] = [];
    const keepWorld = (o: THREE.Object3D) =>
      o === ctx.map?.root || o === caps?.group || o.userData.minimapStatic === true || hasLight(o);
    // icon mode: the placed gadgets are part of the tiles (fixtures), the rest of their layer is not
    const devices = minimapTuning.icons ? findDevices(ctx) : null;
    const overlayRoot = devices?.parent ?? null;
    for (const o of ctx.world.children) {
      if (!o.visible || keepWorld(o)) continue;
      if (o !== overlayRoot || !devices) {
        hidden.push(o);
        continue;
      }
      for (const c of o.children) if (c.visible && c !== devices) hidden.push(c);
      for (const c of devices.children) if (c.visible && !isFixture(c)) hidden.push(c);
    }
    for (const o of ctx.scene.children)
      if (o.visible && o !== ctx.world && !hasLight(o) && o.userData.minimapStatic !== true) hidden.push(o);
    for (const o of hidden) o.visible = false;
    return () => {
      for (const o of hidden) o.visible = true;
    };
  };

  /** The `devices` group of the characters' overlay layer (cached while it stays in the world). */
  const findDevices = (ctx: EngineContext): THREE.Object3D | null => {
    if (devicesGroup?.parent?.parent !== ctx.world) devicesGroup = devicesOf(ctx.world);
    return devicesGroup;
  };

  /**
   * Icon mode: per-tile signature of the fixtures (placed gadgets) baked into the tiles, so the tile a gadget
   * appears, moves or breaks in re-renders (./minimapTiles.ts `tileEpoch`). Built once per minimap refresh.
   */
  const fixtureSigs = new Map<string, number>();
  const fixtureEpochs = (ctx: EngineContext): ((ix: number, iy: number) => number) | undefined => {
    if (!minimapTuning.icons) return undefined;
    fixtureSigs.clear();
    const devices = findDevices(ctx);
    const add = (o: THREE.Object3D, h: number) => {
      const p = o.position;
      // a fixture near a tile edge shows in the neighbour too
      const x0 = Math.floor((p.x - FIXTURE_MARGIN) / TILE_M);
      const x1 = Math.floor((p.x + FIXTURE_MARGIN) / TILE_M);
      const y0 = Math.floor((p.y - FIXTURE_MARGIN) / TILE_M);
      const y1 = Math.floor((p.y + FIXTURE_MARGIN) / TILE_M);
      for (let ix = x0; ix <= x1; ix++)
        for (let iy = y0; iy <= y1; iy++) {
          const k = `${ix},${iy}`;
          fixtureSigs.set(k, ((fixtureSigs.get(k) ?? 0) * 31 + h) % 1_000_000_007);
        }
    };
    for (const c of devices?.children ?? []) {
      if (!c.visible || !isFixture(c)) continue;
      if (c.name === 'barricades') {
        for (const b of c.children) if (b.visible) add(b, fixtureHash(b));
      } else add(c, fixtureHash(c));
    }
    if (!fixtureSigs.size) return undefined;
    // offset by a large constant so "no fixtures" and a signature never compare equal by accident
    return (ix, iy) => {
      const h = fixtureSigs.get(`${ix},${iy}`);
      return h === undefined ? 0 : 1e10 + h;
    };
  };

  /** The opposite of hideDynamic: hide the map and the caps (drawn from the tiles) for the dynamic pass. */
  const hideStatic = (ctx: EngineContext, mpp = 0): (() => void) => {
    const hidden: THREE.Object3D[] = [];
    // placed gadgets smaller than ~1.5 minimap pixels: hundreds of draws (real Chalet R04: 846 of the pass's
    // 1,298) for nothing visible; the markers show what matters
    if (mpp > 0) {
      const minR = 1.5 * mpp;
      for (const o of findDevices(ctx)?.children ?? []) if (o.visible && radiusOf(o) < minR) hidden.push(o);
    }
    for (const o of ctx.world.children)
      if (o.visible && (o === ctx.map?.root || o === caps?.group || o.userData.minimapStatic === true))
        hidden.push(o);
    // scene-level extras (the first-person viewmodel, screen overlays) are not part of a top-down view
    for (const o of ctx.scene.children) {
      if (!o.visible || o === ctx.world) continue;
      if (!hasLight(o)) hidden.push(o);
      // a light rig keeps its lights (programs) but not its meshes (the sky dome would cover the tiles)
      else for (const c of o.children) if (c.visible && !hasLight(c)) hidden.push(c);
    }
    for (const o of hidden) o.visible = false;
    // the background (sky) would paint over the tiles
    const bg = ctx.scene.background;
    ctx.scene.background = null;
    return () => {
      for (const o of hidden) o.visible = true;
      ctx.scene.background = bg;
    };
  };

  /** The tile cache's view of this frame (see ./minimapTiles.ts). */
  const tileFrame = (
    ctx: EngineContext,
    floor: FloorKey | undefined,
    clipZ: number,
    px: number,
  ): TileFrame => {
    const b = boundsOf(ctx);
    // tiles must not depend on the followed player's height: an unclipped view starts at the map top
    const { eyeZ, far } = eyeHeight(ctx, clipZ, (b?.max[2] ?? 0) - 10);
    const quadZ = Number.isFinite(clipZ) ? clipZ : eyeZ - 10;
    const round = ctx.round as object | null;
    let rid = 0;
    if (round) {
      rid = roundIds.get(round) ?? nextRoundId++;
      roundIds.set(round, rid);
    }
    const content = (ctx.map?.root.children.length ?? 0) * 100_003 + (caps?.twinCount ?? 0);
    // unit 115: destruction while playing, per tile (../destruction/regions.ts); an overflow counts for all
    const regions = regionTiles.take(TILE_M);
    countParts([
      destructionEpoch.value + regions.overflow,
      content,
      programGateEpoch.value,
      experimentEpoch.value,
      adaptEpoch(ctx),
    ]);
    const fixtures = fixtureEpochs(ctx);
    const destr = regions.tile;
    const adapt = tileAdaptation(ctx);
    // unit 149: pieces still flying or shrinking away in a tile (../destruction/motion.ts, ./minimapMotion.ts)
    const motion =
      motionFlags.on && motionTiles.sync(destructionMotion.log, TILE_M)
        ? (() => {
            const t = ctx.time;
            const exact = !ctx.playing && !dragging();
            return (ix: number, iy: number) => motionTiles.phase(ix, iy, t, exact);
          })()
        : undefined;
    const parts = [
      fixtures,
      destr ? (ix: number, iy: number) => destr(ix, iy) * 3 : undefined,
      motion,
    ].filter((f): f is (ix: number, iy: number) => number => f !== undefined);
    return {
      key: `${ctx.map?.root.uuid ?? 'none'}|${rid}|${mirrorSign(ctx)}`,
      layer: `${floor ?? '-'}|${clipZ}|${px}`,
      adapt,
      settled: adaptSettle.settled(adapt, performance.now()),
      holdAdapt: dragging(),
      // programGateEpoch: content the program gate held back while its programs linked is drawable now
      epoch: tileEpoch.get(
        (destructionEpoch.value + regions.overflow) * 1_000_003 +
          content +
          programGateEpoch.value * 7_919 +
          experimentEpoch.value * 104_729 +
          adaptEpoch(ctx),
        performance.now() / 1000,
        dragging(),
      ),
      tileEpoch:
        parts.length > 1
          ? (ix, iy) => {
              let e = 0;
              for (const f of parts) e += f(ix, iy);
              return e;
            }
          : parts[0],
      px,
      eyeZ,
      quadZ,
      placeCamera: (cam, cx, cy, half) => {
        setOrthoFrustum(cam, half, 1, 0.1, far);
        placeTopDown(cam, ctx.world, cx, cy, eyeZ, 0);
      },
      renderTile: (target, x0, y0, size, display) => {
        setOrthoFrustum(tileCam, size / 2, 1, 0.1, far);
        placeTopDown(tileCam, ctx.world, x0 + size / 2, y0 + size / 2, eyeZ, 0);
        setClipPlane(tileClip, ctx.world, clipZ);
        const info = ctx.renderer.info.render;
        const calls0 = info.calls;
        const t0 = performance.now();
        const drewDisplay = minimap.renderTile(
          ctx.renderer,
          ctx.scene,
          tileCam,
          Number.isFinite(clipZ) ? [tileClip] : [],
          target,
          () => hideDynamic(ctx),
          // unit 149: the section caps (unlit) apart (./minimapTiles.ts `tilesSplit`)
          display && caps ? { object: caps.group, target: display } : undefined,
        );
        const ms = performance.now() - t0;
        const draws = info.calls - calls0;
        tileCost.renders++;
        tileCost.ms += ms;
        tileCost.maxMs = Math.max(tileCost.maxMs, ms);
        tileCost.draws += draws;
        tileCost.maxDraws = Math.max(tileCost.maxDraws, draws);
        tileCost.last = drawGroups(ctx.renderer, ctx.scene);
        // unit 149: map emissive keeps a display-referred term the unlit part does not hold
        return { display: drewDisplay, residual: drewDisplay && drewEmissive(ctx.renderer, ctx.scene) };
      },
    };
  };

  // ── minimap render target ──
  const renderMinimap = (ctx: EngineContext, sink: MinimapSink, now: number) => {
    const p = ctx.snapshot?.players[ctx.followed];
    if (!p || !markers || !caps) return;
    const src = floorSource(ctx);
    minimapAuto = autoFloor(src, p.pos[2] + 0.05, minimapAuto);
    const clipZ = clipZForFloor(src.floors, minimapAuto, src.surfaces);
    const yaw = yawOf(p.viewQ);
    lastMiniCentre = [p.pos[0], p.pos[1]];
    const half = Math.max(5, sink.range);
    const { eyeZ, far } = eyeHeight(ctx, clipZ, p.pos[2]);
    setOrthoFrustum(miniCam, half, 1, 0.1, far);
    placeTopDown(miniCam, ctx.world, p.pos[0], p.pos[1], eyeZ, yaw);
    setClipPlane(miniClip, ctx.world, clipZ);
    const mpp = (2 * half) / Math.max(1, sink.size);
    markers.update(ctx, markerView(ctx, src, minimapAuto, clipZ, mpp, MINIMAP_STYLE));
    showCaps(ctx, src, minimapAuto, clipZ);
    try {
      minimap.render(
        {
          renderer: ctx.renderer,
          scene: ctx.scene,
          camera: miniCam,
          clipPlanes: Number.isFinite(clipZ) ? [miniClip] : [],
          overlay: markers.group,
          sink,
          info: { yaw, floor: minimapAuto, centre: [p.pos[0], p.pos[1]], sx: mirrorSign(ctx) },
          look: getLightingRig(ctx.scene)?.minimapLook,
          tiles: ctx.map
            ? {
                frame: tileFrame(ctx, minimapAuto, clipZ, tilePixels(1 / mpp)),
                cx: p.pos[0],
                cy: p.pos[1],
                radius: half * Math.SQRT2,
                hideStatic: () => hideStatic(ctx, mpp),
                slab: slabOf(eyeZ, clipZ, dimZForFloor(src.floors, minimapAuto, src.surfaces)),
              }
            : undefined,
        },
        now,
      );
    } finally {
      if (!active) {
        markers.group.visible = false;
        caps.hide();
      }
    }
  };

  // ── input: drag pan, wheel zoom, double-click recentre ──
  const attachInput = (ctx: EngineContext): (() => void) => {
    const el = ctx.canvas;
    const isOn = () => ctx.cameraMode === 'overhead';
    let drag: { id: number; x: number; y: number; moved: boolean } | null = null;
    const ndcOf = (e: { clientX: number; clientY: number }): Vec2 => {
      const r = el.getBoundingClientRect();
      return [
        ((e.clientX - r.left) / Math.max(1, r.width)) * 2 - 1,
        1 - ((e.clientY - r.top) / Math.max(1, r.height)) * 2,
      ];
    };
    const endDrag = () => {
      if (drag && el.hasPointerCapture?.(drag.id)) el.releasePointerCapture(drag.id);
      drag = null;
      if (isOn()) el.style.cursor = 'grab';
    };
    const down = (e: PointerEvent) => {
      if (!isOn() || (e.button !== 0 && e.button !== 1 && e.button !== 2)) return;
      drag = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
      // keep receiving moves / the release when the cursor leaves the canvas
      try {
        el.setPointerCapture?.(e.pointerId);
      } catch {
        // pointer already gone
      }
      el.style.cursor = 'grabbing';
    };
    const move = (e: PointerEvent) => {
      if (!drag || e.pointerId !== drag.id) return;
      // released outside the window (no pointerup) or the view changed mid-drag
      if (!isOn() || (e.buttons & 7) === 0) {
        endDrag();
        return;
      }
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 3) return;
      drag.moved = true;
      drag.x = e.clientX;
      drag.y = e.clientY;
      const d = dragToWorld(dx, dy, metresPerPixel(overhead.halfHeight, ctx.size.height), mirrorSign(ctx));
      overhead.follow = false;
      overhead.centre = [overhead.centre[0] + d[0], overhead.centre[1] + d[1]];
    };
    const up = (e: PointerEvent) => {
      if (drag && e.pointerId === drag.id) endDrag();
    };
    const wheel = (e: WheelEvent) => {
      if (!isOn()) return;
      const next = clampHalfHeight(overhead.targetHalfHeight * Math.exp(e.deltaY * 0.0015));
      if (!overhead.follow) {
        // zoom at the cursor (apply immediately so the anchor stays put)
        const aspect = ctx.size.width / Math.max(1, ctx.size.height);
        const anchor = screenToWorld(ndcOf(e), overhead.centre, overhead.halfHeight, aspect, mirrorSign(ctx));
        overhead.centre = zoomAt(overhead.centre, overhead.halfHeight, next, anchor);
        overhead.halfHeight = next;
      }
      overhead.targetHalfHeight = next;
    };
    const dbl = () => {
      if (isOn()) overhead.follow = true;
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
    el.addEventListener('lostpointercapture', up);
    el.addEventListener('wheel', wheel, { passive: true });
    el.addEventListener('dblclick', dbl);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      el.removeEventListener('lostpointercapture', up);
      el.removeEventListener('wheel', wheel);
      el.removeEventListener('dblclick', dbl);
      drag = null;
    };
  };

  // ── hotkeys (overhead only, so `[` `]` `\` PgUp/PgDn stay free for other views) ──
  const bindKeys = (ctx: EngineContext): (() => void) => {
    const stepTo = (dir: 1 | -1) => {
      const next = stepFloor(floorSource(ctx).floors, overhead.floor, dir);
      if (next) playback.setFloor(next);
    };
    const zoomBy = (k: number) => {
      overhead.targetHalfHeight = clampHalfHeight(overhead.targetHalfHeight * k);
    };
    const keys = [
      bindHotkey('floor.up', () => stepTo(1)),
      bindHotkey('floor.down', () => stepTo(-1)),
      bindHotkey('floor.auto', () => playback.setFloor('auto')),
      bindHotkey('zoom.in', () => zoomBy(1 / ZOOM_STEP), { repeat: true }),
      bindHotkey('zoom.out', () => zoomBy(ZOOM_STEP), { repeat: true }),
    ];
    return () => {
      for (const k of keys) k();
    };
  };

  registerSystem({
    id: 'tactical',
    order: 60,
    init(ctx) {
      markers = new MarkerLayer();
      caps = new SectionCaps();
      overlay = new OverheadOverlay({
        onFloor: (sel) => playback.setFloor(sel),
        onRecentre: () => {
          overhead.follow = true;
        },
      });
      ctx.world.add(caps.group, markers.group);
      let markerSeq = 0;
      const rebuild = (later = false) => {
        colorsKey = ctx.teamColors.join(',');
        // unit 111: on a round change the markers (canvas discs, cones, trails) are built after its frame
        const m = markers;
        const seq = ++markerSeq;
        const build = () => {
          if (seq === markerSeq && m === markers) m?.build(ctx.round, ctx.teamColors);
        };
        if (later && markerBuildFlags.defer) afterNextFrame(build);
        else build();
        overheadAuto = undefined;
        minimapAuto = undefined;
        lastFollowed = -1;
        snapNext = true;
      };
      rebuild();
      // operator icons: the manifest may only appear once the UI extraction job finishes
      let alive = true;
      let uiKey = '';
      const loadManifest = () => {
        invoke('assets:getManifest')
          .then((m: AssetManifest | null) => {
            if (alive) markers?.setManifest(m);
          })
          .catch(() => undefined);
      };
      loadManifest();
      const offs = [
        on('assets:status', (s) => {
          const key = `${s.ui.state}:${s.ui.updatedAt ?? ''}`;
          if (s.ui.state === 'done' && key !== uiKey) loadManifest();
          uiKey = key;
        }),
        ctx.on('round', () => rebuild(true)),
        ctx.on('seek', () => {
          snapNext = true;
        }),
        attachInput(ctx),
        registerTestHook('tactical', () => ({
          active,
          floor: overhead.floor,
          selection: usePlayback.getState().floor,
          clipZ: Number.isFinite(overhead.clipZ) ? overhead.clipZ : null,
          floors: floorSource(ctx).floors.map((f) => ({
            key: f.key,
            zMin: f.zMin,
            zMax: f.zMax,
            surface: floorSource(ctx).surfaces?.get(f.key),
          })),
          halfHeight: overhead.halfHeight,
          centre: overhead.centre,
          follow: overhead.follow,
          capTwins: caps?.twinCount ?? 0,
          capsShown: caps?.shown ?? 0,
          // unit 118: caps drawn through the merged cap draws, cap draws, twins added / removed by rescans
          caps: caps
            ? { merged: caps.merged, draws: caps.draws, added: caps.added, removed: caps.removed }
            : null,
          minimapFrames: minimap.frames,
          minimapTiles: {
            cached: minimap.tiles.size,
            rendered: minimap.tiles.rendered,
            renderedNew: minimap.tiles.renderedNew,
            // unit 149: tiles drawn with their unlit part apart, unlit passes, motion index rebuilds
            renderedSplit: minimap.tiles.renderedSplit,
            renderedExact: minimap.tiles.renderedExact,
            displayDraws: minimap.displayDraws,
            motionBuilds: motionTiles.builds,
            motionWindows: destructionMotion.log?.windows.size ?? 0,
            // unit 149 (e2e): the followed position the minimap was last centred on, and the motion windows
            centre: lastMiniCentre,
            motion: [...(destructionMotion.log?.windows.values() ?? [])].slice(0, 400).map((w) => ({
              t0: w.t0,
              t1: w.t1,
              cx: (w.x0 + w.x1) / 2,
              cy: (w.y0 + w.y1) / 2,
            })),
            staleWhy: { ...minimap.tiles.staleWhy },
            epochParts: { ...epochParts },
            programGateEpoch: programGateEpoch.value,
            destructionEpoch: destructionEpoch.value,
            rootChildren: ctx.map?.root.children.length ?? 0,
            capTwins: caps?.twinCount ?? 0,
            dynamicDraws: minimap.dynamicDraws,
            dynamicNames: minimap.dynamicNames,
            // unit 133: mean / max CPU ms and draws per tile render, and the last one's draws by subtree
            cost: {
              renders: tileCost.renders,
              ms: tileCost.renders ? tileCost.ms / tileCost.renders : 0,
              maxMs: tileCost.maxMs,
              draws: tileCost.renders ? tileCost.draws / tileCost.renders : 0,
              maxDraws: tileCost.maxDraws,
              last: tileCost.last,
            },
          },
          markers: markers?.debug,
          footprint: caps?.footprint
            ? { w: caps.footprint.w, h: caps.footprint.h, x0: caps.footprint.x0, y0: caps.footprint.y0 }
            : null,
          capStyle: caps ? { ...caps.style } : null,
        })),
        // A/B of the cap look (spec 91 R6_91_EXP `caps`): {ground?, exterior?, groundColor?}, reset first
        registerTestHook('tactical.capStyle', (o?: Partial<CapStyle> & { reset?: boolean }) => {
          if (!caps) return null;
          if (o?.reset) Object.assign(caps.style, DEFAULT_CAP_STYLE);
          if (typeof o?.ground === 'boolean') caps.style.ground = o.ground;
          if (typeof o?.exterior === 'number') caps.style.exterior = o.exterior;
          if (typeof o?.groundColor === 'string') caps.style.groundColor = o.groundColor;
          return { ...caps.style };
        }),
      ];
      // register the camera mode last: the engine activates it right away when it is the current mode
      offs.push(ctx.cameraModes.register(controller));
      minimapHost.set(true);
      markReady('tactical');
      return () => {
        alive = false;
        for (const o of offs) o();
        if (active) controller.deactivate?.(ctx);
        minimapHost.set(false);
        minimap.dispose();
        overlay?.unmount();
        if (markers) {
          ctx.world.remove(markers.group);
          markers.dispose();
        }
        if (caps) {
          ctx.world.remove(caps.group);
          caps.dispose();
        }
        markers = null;
        caps = null;
        overlay = null;
        srcCache = null;
        markReady('tactical', false);
      };
    },
    update(ctx) {
      if (!markers || !caps) return;
      const ck = ctx.teamColors.join(',');
      if (ck !== colorsKey) {
        colorsKey = ck;
        markers.setColors(ctx.teamColors);
      }
      // the map loads / streams in after init: incremental rescan every SCAN_EVERY frames
      caps.sync(ctx.map?.root ?? null, ctx.world, false, ctx.map?.manifest.breakables ?? null);
      const sink = activeMinimapSink();
      const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
      // a timeline drag renders the minimap at a lower rate (unit 101); the first render after it is exact
      const held = dragging() && now - lastDragRender < SCRUB_MINIMAP_MS;
      if (sink && ctx.snapshot && minimap.due(now) && !held) {
        renderMinimap(ctx, sink, now);
        lastDragRender = now;
      }
    },
  });
}

/** True when the object is, or holds, a light (cached per object: light rigs do not change shape). */
const lightCache = new WeakMap<THREE.Object3D, boolean>();
/**
 * Unit 133 (profiling): the last render of `scene`'s draws (its render list: a tile render's, right after it) by
 * subtree, the two top-most names under the world, the most first.
 */
/**
 * Unit 149: whether the last render of `scene` drew an emissive material (its exposure-compensated emissive term
 * does not follow the adaptation, engine/map/shaderChunks.ts `r6EmissiveGain`).
 */
function drewEmissive(renderer: THREE.WebGLRenderer, scene: THREE.Scene): boolean {
  const list = renderer.renderLists.get(scene, 0) as unknown as Record<
    'opaque' | 'transmissive' | 'transparent',
    { material: THREE.Material }[]
  >;
  for (const items of [list.opaque, list.transmissive, list.transparent])
    for (const i of items) {
      const m = i.material as THREE.MeshStandardMaterial;
      const e = m.emissive;
      if (e && e.r + e.g + e.b > 0 && (m.emissiveIntensity ?? 1) > 0) return true;
    }
  return false;
}

function drawGroups(renderer: THREE.WebGLRenderer, scene: THREE.Scene): string[] {
  const list = renderer.renderLists.get(scene, 0) as unknown as Record<
    'opaque' | 'transmissive' | 'transparent',
    { object: THREE.Object3D }[]
  >;
  const n = new Map<string, number>();
  for (const items of [list.opaque, list.transmissive, list.transparent])
    for (const i of items) {
      let a: THREE.Object3D | null = i.object;
      let b: THREE.Object3D | null = null;
      while (a?.parent && a.parent.name !== 'world' && a.parent.type !== 'Scene') {
        b = a;
        a = a.parent;
      }
      const k = `${a?.name || a?.type}/${b ? b.name || b.type : '-'}`;
      n.set(k, (n.get(k) ?? 0) + 1);
    }
  return [...n.entries()]
    .sort((x, y) => y[1] - x[1])
    .slice(0, 10)
    .map(([k, v]) => `${v} ${k}`);
}

function hasLight(o: THREE.Object3D): boolean {
  const hit = lightCache.get(o);
  if (hit !== undefined) return hit;
  let found = false;
  o.traverse((c) => {
    if ((c as THREE.Light).isLight) found = true;
  });
  lightCache.set(o, found);
  return found;
}

/** Metres around a fixture's origin it may cover (a reinforcement panel, a barricade). */
const FIXTURE_MARGIN = 2.5;

/**
 * Placed gadgets drawn into the minimap tiles in icon mode (devices layer children): gadgets of kind
 * `gadget` (reinforcements, traps, shields, …: they stay where they were placed) and the replay barricades.
 * Drones, cameras and projectiles move or have their own marker icon.
 */
function isFixture(o: THREE.Object3D): boolean {
  return o.name === 'device-gadget' || o.name === 'barricades';
}

/** Identity and placement of a fixture (object id, position on a 5 cm grid, child count: a model arriving). */
function fixtureHash(o: THREE.Object3D): number {
  const p = o.position;
  const q = o.quaternion;
  let h = o.id;
  for (const v of [p.x * 20, p.y * 20, p.z * 20, q.z * 100, q.w * 100, o.children.length])
    h = (h * 31 + Math.round(v)) % 1_000_000_007;
  return h;
}

/** The `devices` group of a direct child of the world (the character overlays), if any. */
function devicesOf(world: THREE.Object3D): THREE.Object3D | null {
  for (const c of world.children) for (const d of c.children) if (d.name === 'devices') return d;
  return null;
}

/** Bounding radius (m) of an object's subtree, cached until its child count changes (a model arriving). */
const radiusCache = new WeakMap<THREE.Object3D, { r: number; n: number }>();
const _box = new THREE.Box3();
const _sphere = new THREE.Sphere();
function radiusOf(o: THREE.Object3D): number {
  const hit = radiusCache.get(o);
  if (hit && hit.n === o.children.length) return hit.r;
  _box.setFromObject(o);
  const r = _box.isEmpty() ? 0 : _box.getBoundingSphere(_sphere).radius;
  radiusCache.set(o, { r, n: o.children.length });
  return r;
}

/**
 * The overhead camera's depth pre-pass (unit 118): the map's chunk depth batches (`SLAB_PREPASS_LAYER`), only
 * for the chunks reaching into the camera-depth `slab` (the viewed floor); null turns it off.
 */
function placeSlabPrepass(cam: THREE.Camera, slab: { near: number; far: number } | null): void {
  if (slab) cam.layers.enable(SLAB_PREPASS_LAYER);
  else cam.layers.disable(SLAB_PREPASS_LAYER);
  setDepthSlab(cam, slab);
}

/** Camera depth range from an eye at `eyeZ` looking down: the clip height to 0.3 m below the floor base. */
export function slabOf(eyeZ: number, clipZ: number, baseZ: number): { near: number; far: number } {
  return {
    near: Number.isFinite(clipZ) ? Math.max(0.1, eyeZ - clipZ) : 0.1,
    far: Number.isFinite(baseZ) ? Math.max(0.2, eyeZ - (baseZ - 0.3)) : Number.POSITIVE_INFINITY,
  };
}
