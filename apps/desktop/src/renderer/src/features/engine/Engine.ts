/**
 * Engine (unit 24): one WebGL2 renderer, a scene with the Z-up `world` group, the system loop,
 * camera-mode dispatch, raycasts, events, quality / DPR / context-loss handling and e2e stats.
 *
 * Per frame: t = playbackClock.getTime() → snapshot = scenePool.sample(round, t) (unit 104: reused objects,
 * valid until the next tick; `getSceneAt` with `snapshotPool` off) → systems.update (by order)
 * → active camera controller.update → (test camera override) → 'frame' event (map culling / LOD)
 * → lighting (adaptation, light pool, GI transforms) → render through the post chain (unit 38:
 * HDR target, SSAO, bloom, ACES, grade) or straight to the canvas on the low preset.
 * renderer.info is reset once per frame, so stats cover every pass.
 *
 * Lighting hook (unit 38): `renderer.compileAsync(root, …)` first applies `hookTree(root)`, so every
 * standard material the map system pre-compiles is built once with the GI / light-pool patch.
 *
 * Test hooks (window.__r6test.hooks): `engine` (stats), `engine.setCamera(pose|null)`,
 * `engine.bench({ frames })` (synchronous, GPU-synced frame timing), `engine.lighting` (lighting +
 * post stats), `engine.tune(params)` (look-dev overrides, see LightingRig.setTune / PostPipeline.setTune).
 */
import {
  type CameraMode,
  type ListenerPose,
  type Quat,
  quatFromYawPitch,
  quatRotate,
  type RoundData,
  type Settings,
  type Vec3,
  WORLD_ROOT_ROTATION_X,
  WORLD_ROOT_SCALE,
} from '@r6/shared';
import * as THREE from 'three';
import { getSettings, setAssetBuild, updateSettings, useSettingsStore } from '../../data';
import type { EngineStats } from '../../test/r6test';
import { markReady, registerTestHook } from '../../test/r6test';
import { loopRtpcFlagState, setLoopRtpcFlags } from '../audio/loopRtpc';
import { applyDeviceViewExperiment, deviceViewExperimentState } from '../camera/deviceView';
import { outlineFlags } from '../characters/character';
import { charCullFlags } from '../characters/cull';
import { deviceDrawFlags, deviceMergeStats, setDeviceMerge } from '../characters/deviceMerge';
import { fpItemFlags } from '../characters/fpItems';
import { fpRecoilFlags } from '../characters/fpRecoil';
import { CHAR_LOD_PX, charLodFlags, charLodQuality } from '../characters/lod';
import { charTierFlagState, resetCharTierFlags, setCharTierFlags } from '../characters/pose';
import { charCpuState, resetCharCpuFlags, setCharCpuFlags } from '../characters/poseSkip';
import { rappelFlagState, resetRappelFlags, setRappelFlags } from '../characters/rappelState';
import { animBuildFlagState, resetAnimBuildFlags, setAnimBuildFlags } from '../characters/roundLoad';
import { vmPass } from '../characters/viewmodel';
import { vmWarmFlags } from '../characters/vmWarm';
import { applyRebindExperiment, rebindExperimentState } from '../destruction/rebindFlags';
import { recordFallback } from '../diagnostics/fallbacks';
import { noteExperiment } from '../diagnostics/switches';
import { getSceneAt, ScenePool } from '../playback/scene';
import { onSeek, playbackClock, usePlayback } from '../playback/store';
import { applyStaleExperiment, staleExperimentState } from '../tactical/minimapStaleFlags';
import { overheadSwitches } from '../tactical/overheadFlags';
import {
  ADAPTIVE_TUNING,
  AdaptiveQuality,
  type AdaptiveStats,
  adaptiveTuning,
  baseOverrides,
  MINIMAP_STEP_MS,
  type PerfSummary,
  type PerfWindowSummary,
  type QualityEnv,
  type QualityOverrides,
  qualityOverrides,
  setQualityLadder,
} from './AdaptiveQuality';
import { allocFlags, setAllocFlags } from './allocFlags';
import {
  applyCameraPose,
  type CameraModeController,
  type CameraModeRegistry,
  type EngineContext,
  type EngineEvents,
  type EngineSystem,
  type RaycastHit,
} from './context';
import { type DisposeLedger, trackDisposeListeners } from './disposeLedger';
import { AuxCull, type AuxCullStats } from './EngineAuxCull';
import { ClipUse, ClipWarm, type ClipWarmStats } from './EngineClipWarm';
import { CompileLog } from './EngineCompileLog';
import { CompilePace, compilePaceFlags, gpuCaughtUp } from './EngineCompilePace';
import { cpuSwitches } from './EngineCpuSwitches';
import { drawStats, drawStatsActive } from './EngineDrawStats';
import { FrameTrace, type TraceResult } from './EngineFrameTrace';
import {
  experimentEpoch,
  FrameProfiler,
  MINIMAP_TUNING,
  minimapTuning,
  type ProfileResult,
} from './EngineProfile';
import {
  batchRoot,
  GATE_CANVAS,
  GATE_CLIP,
  type LinkingProgram,
  ProgramGate,
  type ProgramGateStats,
  representatives,
  setFinishLinked,
  whenLinked,
} from './EngineProgramGate';
import { ProgramKeep } from './EngineProgramKeep';
import {
  beginRoundCost,
  labelListener,
  recordRoundListener,
  roundCostReport,
  withListenerLabel,
} from './EngineRoundCost';
import { roundSwitches } from './EngineRoundSwitches';
import { SceneWarm } from './EngineSceneWarm';
import { installShadowVariants, ShadowVariants, shadowVariantFlags } from './EngineShadowVariants';
import {
  installSideVariants,
  type SideVariantStats,
  SideVariants,
  sideVariantFlags,
} from './EngineSideVariants';
import { clearProgramIds, primeProgramIds, programSort, programSortFlags } from './EngineSort';
import {
  installUniformCache,
  resetUniformCacheCounts,
  type UniformCacheStats,
  uniformCacheStats,
} from './EngineUniformCache';
import { InstancingVariants, mixedMaterials, type VariantStats } from './EngineVariants';
import { applyFollowExperiment, followExperimentState } from './followSwitches';
import { frameReadbackFlags, METER_QUERY_DEFAULT } from './frameReadback';
import { LightingRig, type LightingStats, setLightingRig } from './lighting';
import { BOUNCE_GPU_ALBEDO_DEFAULT, bounceFlags } from './lightingBounce';
import { lightCostSwitches } from './lightingCostSwitches';
import { setLookFlags } from './lightingLook';
import {
  GI_LOOP_DEFAULT,
  giShaderFlags,
  hookTree,
  LIT_CLONES_DEFAULT,
  lightingShaderConfig,
  lightingUniforms,
  litCloneCount,
  litCloneFlags,
  programKeyCalls,
  setGiLoop,
  setLightingShaderConfig,
  setLitClones,
} from './lightingShader';
import { chunkSubmitSwitch, installChunkSubmit } from './map/chunkSubmit';
import { cullCheckHook } from './map/cullCompare';
import { LOD_TUNING, lodTuning, type MapCuller } from './map/culling';
import { depthBatchStats, prepassBatchFlags, setPrepassBatch } from './map/depthBatch';
import {
  FOLIAGE_PREPASS_DEFAULT,
  foliagePrepassFlags,
  PREPASS_LAYER,
  prepassCount,
  setFoliagePrepass,
} from './map/foliagePrepass';
import { MAP_LOAD_TUNING, mapLoadTuning } from './mapTuning';
import { cameraPoseFlags, changeOnlyMatricesInstalled, installChangeOnlyMatrices } from './matrixUpdates';
import { memoryDefaults, pinMemorySwitch, unpinMemorySwitches } from './memoryDefaults';
import { memoryFlags, setMemoryFlags } from './memoryFlags';
import { installMemoryHooks } from './memoryStats';
import { applyPacingExperiment, clipWarmNeeded, pacingExperimentState } from './pacingFlags';
import { PostPipeline, type PostStats, postFlags } from './post/PostPipeline';
import { startKeyDiag, stopKeyDiag } from './programKeyDiag';
import { qualityOf, shadowsOn } from './quality';
import { getSystems, onSystemsChanged } from './registry';
import { canvasAttributes, RENDER_WRAP_DEFAULT, renderWrapFlags } from './renderWrapFlags';
import { applyScrubExperiment, scrubExperimentState } from './scrubSystems';
import { shadowCacheFlags } from './shadowCache';
import { ShadowWarm } from './shadowWarm';
import { registerAllSystems } from './systems';
import { equipmentCaps, setEquipmentCaps, warmFlags } from './warmFlags';
import { onWarmupLoading, registerWarmup, trackWarmup, warmupState, warmupStats } from './warmups';
import { setWasmKernels, wasmKernelState } from './wasm';

type Listener = (payload: never) => void;

/** View axes in the replay frame (forward +Y, up +Z), for `listenerPoseInto`. */
const AXIS_Y: Vec3 = [0, 1, 0];
const AXIS_Z: Vec3 = [0, 0, 1];

/** Free-camera override used by e2e / benchmarks (replay frame). */
export interface CameraOverride {
  eye: Vec3;
  /** Look-at point; or give `q` directly. */
  target?: Vec3;
  q?: Quat;
  fovDeg?: number;
  /** Orbit `target` at the eye's horizontal radius / height, one turn per `orbitPeriod` seconds. */
  orbitPeriod?: number;
}

export interface EngineStatsExt extends EngineStats {
  frameMs: number;
  fpsAvg: number;
  frames: number;
  dpr: number;
  size: { width: number; height: number };
  contextLost: boolean;
  contextRestores: number;
  programs: number;
  geometries: number;
  textures: number;
  quality: string;
  shadows: boolean;
  /** Filled by the map system (root.userData): load stats, culling stats, raycast readiness. */
  map?: unknown;
  cull?: unknown;
  raycastReady?: boolean;
  ghost?: boolean;
  lighting?: LightingStats;
  post?: PostStats;
  /** Instancing variants of shared materials (EngineVariants.ts). */
  variants?: VariantStats;
  /** Per-side variants of transparent double-sided materials (EngineSideVariants.ts). */
  sideVariants?: SideVariantStats;
  /** Culling of other views of the scene (the tactical minimap; EngineAuxCull.ts). */
  aux?: AuxCullStats;
  /** Clip-plane programs compiled ahead for objects outside the map (EngineClipWarm.ts). */
  clipWarm?: ClipWarmStats;
  programGate?: ProgramGateStats;
  programKeep?: ProgramKeep['stats'] & { enabled: boolean };
  /** Unit 99: listeners per engine event (stable across opens of a kept engine). */
  listeners?: Record<string, number>;
}

export interface BenchResult {
  frames: number;
  /** Mean ms per frame with a GPU sync (readPixels) after each frame: CPU + GPU, no overlap. */
  msPerFrameSynced: number;
  /** Mean ms per frame of CPU submit only (culling + three render call). */
  msPerFrameCpu: number;
  fpsUncapped: number;
  drawCalls: number;
  triangles: number;
}

/**
 * three warns "Trying to use N texture units while this GPU supports only 16" on every draw of a program
 * whose samplers, vertex stage included, pass the fragment-stage limit. Destruction hole variants read two
 * state textures in the vertex stage, so a full map material reaches 17–18 units; a unit index below
 * MAX_COMBINED_TEXTURE_IMAGE_UNITS is valid and the programs link and draw (a fragment stage over 16 still
 * fails to link, which three reports as an error). Only those spurious warnings are dropped.
 */
let combinedUnits = -1;
function filterTextureUnitWarnings(renderer: THREE.WebGLRenderer): void {
  const gl = renderer.getContext();
  const installed = combinedUnits >= 0;
  combinedUnits = Number(gl.getParameter(gl.MAX_COMBINED_TEXTURE_IMAGE_UNITS)) || 0;
  if (installed) return;
  const prev = THREE.getConsoleFunction();
  THREE.setConsoleFunction((type, message, ...params) => {
    const n = /Trying to use (\d+) texture units/.exec(message);
    if (type === 'warn' && n && Number(n[1]) <= combinedUnits) return;
    if (prev) prev(type, message, ...params);
    else console[type](message, ...params);
  });
}

function lookQuat(eye: Readonly<Vec3>, target: Readonly<Vec3>): Quat {
  const fx = target[0] - eye[0];
  const fy = target[1] - eye[1];
  const fz = target[2] - eye[2];
  const l = Math.hypot(fx, fy, fz) || 1;
  const yaw = Math.atan2(-fx / l, fy / l);
  const pitch = Math.asin(Math.max(-1, Math.min(1, fz / l)));
  return quatFromYawPitch(yaw, pitch);
}

export class Engine {
  readonly ctx: EngineContext;
  readonly lighting: LightingRig;
  readonly post: PostPipeline;
  /**
   * Settings › Graphics › Target 60 fps: quality steps from the measured CPU and GPU time (./AdaptiveQuality.ts),
   * and the frame measurements of the performance overlay.
   */
  private readonly adaptive: AdaptiveQuality;
  /** The overrides applied last, and what the CPU steps replaced (restored on release). */
  private appliedOv: QualityOverrides = baseOverrides();
  private prepassSaved: number | null = null;
  private minimapSaved: number | null = null;
  private benching = false;
  /** Per-material program stability for materials drawn instanced and not (EngineVariants.ts). */
  readonly variants: InstancingVariants;
  /** Unit 121: the shadow pass's depth materials per caster kind (./EngineShadowVariants.ts). */
  private readonly shadowKinds = new ShadowVariants();
  /** Per-side variants of transparent double-sided materials (EngineSideVariants.ts). */
  readonly sides: SideVariants;
  /** Unit 146: the renderer's `dispose` listeners on objects that outlive it, removed on dispose. */
  private readonly disposeLedger: DisposeLedger;
  private readonly applyVariants = () => this.variants.apply();
  private variantsOn = true;
  /** Hides map instances outside other views' frustums during their renders (EngineAuxCull.ts). */
  readonly aux: AuxCull;
  private auxOn = true;
  /**
   * Other views of the scene (the minimap tiles) get the lighting hook's view → replay transform of their own
   * camera, not the main camera's: GI is looked up at the replay position `r6ViewToReplay · view position`,
   * so a tile drawn top-down with the main view's transform sampled the probes somewhere else (first person:
   * mostly outside every volume, black tiles). The light clusters stay the main view's (see unit 46 doc).
   * Switch: `engine.experiment({ auxView: false })`.
   */
  private auxViewOn = true;
  private readonly v2rSaved = new THREE.Matrix4();
  /** Compiles the clip-plane programs of objects outside the map ahead of the overhead view (EngineClipWarm.ts). */
  private readonly clipWarm: ClipWarm;
  private readonly compileLog: CompileLog;
  /** Programs outlive their materials (weapon / gadget swaps rebuilt them): EngineProgramKeep.ts. */
  private readonly programKeep: ProgramKeep;
  private readonly gate: ProgramGate;
  /** Unit 94: compiles everything the scene can draw before the loading screen reveals it (EngineSceneWarm.ts). */
  private readonly sceneWarm: SceneWarm;
  /** Unit 130: `compilePrograms` one new program at a time once the map was revealed (EngineCompilePace.ts). */
  private readonly compilePace: CompilePace;
  /** Unit 130: the map the loading screen last revealed (pacing starts with its round changes). */
  private revealedMap: WeakRef<object> | null = null;
  private loadingHold = false;
  private lastTickAt = Number.NEGATIVE_INFINITY;
  /** Which materials the minimap has drawn clipped; when to draw it clipped again (EngineClipWarm.ts). */
  private readonly clipUse: ClipUse;
  private clipUseOn = true;
  private raf = 0;
  private disposed = false;
  /** Unit 99: kept for the next open while no viewport shows it (./EngineHost.ts): no frames, no resize. */
  private suspended = false;
  private lastWall = 0;
  private activeSystems: { sys: EngineSystem; cleanup?: () => void }[] = [];
  private controllers = new Map<CameraMode, CameraModeController>();
  private activeController: CameraModeController | null = null;
  /**
   * Listener lists are copy-on-write: `on` / its unsubscribe replace the array, so `emit` iterates the list as
   * it was when the event started (a listener may subscribe or unsubscribe meanwhile) without copying it.
   */
  private listeners = new Map<keyof EngineEvents, Listener[]>();
  /** `ctx.snapshot`, sampled into reused objects (unit 104, ./allocFlags.ts `snapshotPool`). */
  private readonly scenePool = new ScenePool();
  private raycaster = new THREE.Raycaster();
  private targets = new Set<THREE.Object3D>();
  /**
   * Raycasts (camera collision, aim indicators, audio occlusion, fx placement: up to dozens a frame) each
   * walked the whole world with `world.updateMatrixWorld()` (6,000+ objects on a real map: characters' bones,
   * section caps). Only the world root and the targets' subtrees (map, barricade debris) are read, and they
   * change only in the systems' update: they are brought up to date once per frame, by the first raycast after
   * the tick starts or a target is added. Same matrices. Switch: `engine.experiment({ raycastMemo: false })`.
   */
  private raycastFresh = false;
  private raycastMemoOn = true;
  /**
   * The program gate also holds back the first-person viewmodel's draws whose programs are not linked (a newly
   * followed operator's arms and weapon: up to 7.7 s frames on real Chalet), instead of blocking the frame.
   * Switch: `engine.experiment({ vmGate: false })`.
   */
  private vmGateOn = true;
  private readonly rayO = new THREE.Vector3();
  private readonly rayD = new THREE.Vector3();
  private readonly rayTargets: THREE.Object3D[] = [];
  /** Unit 104 (`frameScratch`): the raycast's intersections, hit point and result, reused by every ray. */
  private readonly rayHits: THREE.Intersection[] = [];
  private readonly rayLocal = new THREE.Vector3();
  private readonly rayHit: RaycastHit = { distance: 0, point: [0, 0, 0], object: undefined };
  /** Unit 104 (`frameScratch`): the listener pose and its scratch, reused by every `listenerPose()`. */
  private readonly pose: ListenerPose = { position: [0, 0, 0], forward: [0, 1, 0], up: [0, 0, 1] };
  private readonly poseV = new THREE.Vector3();
  private readonly poseQ = new THREE.Quaternion();
  private readonly poseInv = new THREE.Quaternion();
  private resizeObs: ResizeObserver;
  private unsubs: (() => void)[] = [];
  private fpsAcc = { frames: 0, since: 0, fps: 0, total: 0, start: 0 };
  private frameMs = 0;
  private override: CameraOverride | null = null;
  private overrideT0 = 0;
  private contextLost = false;
  private contextRestores = 0;
  private dprQuery: { mq: MediaQueryList; onChange: () => void } | null = null;
  private appliedQuality = '';
  /** `engine.experiment({ minimap })` set the minimap interval: a quality change keeps it (unit 107). */
  private minimapOverride = false;
  private appliedShadows: boolean | null = null;
  /** 1×1 linear target: compiles programs for linear targets when the post chain is off. */
  private linearKey: THREE.WebGLRenderTarget | null = null;
  /** Unit 114: the shadow pass's depth programs, compiled with every main-view compile (./shadowWarm.ts). */
  private readonly shadowWarm: ShadowWarm;
  /** Running `engine.profile` (per-pass timings), else null. */
  private prof: FrameProfiler | null = null;
  /** Running `engine.trace` (per-frame hitch record, ./EngineFrameTrace.ts), else null. */
  private trace: FrameTrace | null = null;

  constructor(canvas: HTMLCanvasElement) {
    // world matrices recomputed only for what moved (./matrixUpdates.ts)
    installChangeOnlyMatrices(true);
    registerAllSystems();
    const settings = getSettings();
    // unit 121 (`leanCanvas`): only full-screen quads reach the canvas when the post chain is on: no MSAA,
    // depth or alpha there (./renderWrapFlags.ts)
    const lean = renderWrapFlags.leanCanvas;
    const renderer = new THREE.WebGLRenderer({
      canvas,
      ...canvasAttributes(lean),
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
      stencil: false,
    });
    // unit 146: before anything else wraps the renderer's methods
    this.disposeLedger = trackDisposeListeners(renderer);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.info.autoReset = false;
    renderer.shadowMap.autoUpdate = false;
    // opaque draws grouped by program (./EngineSort.ts)
    renderer.setOpaqueSort(programSort(renderer) as unknown as Parameters<typeof renderer.setOpaqueSort>[0]);
    filterTextureUnitWarnings(renderer);
    const scene = new THREE.Scene();
    // memory unit: GL allocation tally (e2e only) and the `engine.memory` hook
    this.unsubs.push(installMemoryHooks(renderer, scene, registerTestHook));
    const world = new THREE.Group();
    world.name = 'world';
    world.rotation.x = WORLD_ROOT_ROTATION_X;
    world.scale.set(WORLD_ROOT_SCALE[0], WORLD_ROOT_SCALE[1], WORLD_ROOT_SCALE[2]);
    scene.add(world);
    this.lighting = new LightingRig(scene, renderer);
    setLightingRig(scene, this.lighting);
    this.post = new PostPipeline(renderer);
    this.post.canvasDepth = !lean;
    this.adaptive = new AdaptiveQuality(
      renderer.getContext() as WebGL2RenderingContext,
      () => this.qualityEnv(),
      (o) => this.applyOverrides(o),
    );
    // scene renders (main view, minimap, pick) draw instanced users of shared materials through variants
    this.variants = new InstancingVariants(scene);
    // transparent double-sided materials: one stable program per drawn side (unit 105)
    this.sides = new SideVariants();
    this.unsubs.push(installSideVariants(renderer, this.sides));
    // shadow depth materials: one stable program per caster kind (unit 121, `keyFix`)
    this.unsubs.push(installShadowVariants(renderer, this.shadowKinds));
    // other views of the scene (the minimap) skip the map instances outside their frustum; not while a
    // static shadow map refresh is pending (the shadow pass would run with them hidden)
    this.aux = new AuxCull(scene);
    // clipped programs of new world objects: through the program gate's low-priority queue (idle time)
    this.clipWarm = new ClipWarm(renderer, scene, (objs) => {
      if (!this.gate.enabled) return false;
      this.gate.enqueue(objs, GATE_CLIP);
      return true;
    });
    this.compileLog = new CompileLog(renderer);
    this.shadowWarm = new ShadowWarm(renderer);
    this.programKeep = new ProgramKeep(renderer);
    // array uniforms (effect-light slots, shadow matrices) sent only when they change (unit 106, `lightUniformCache`)
    installUniformCache(renderer);
    this.clipUse = new ClipUse();
    const render = renderer.render.bind(renderer);
    renderer.render = (obj, cam) => {
      if (obj !== scene) {
        render(obj, cam);
        return;
      }
      // unit 117: map chunks the culler left outside its view are finished for any other (map/culling.ts)
      const sm = renderer.shadowMap;
      (this.ctx.map?.root.userData.culler as MapCuller | undefined)?.prepareRender(
        cam,
        sm.enabled && (sm.autoUpdate || sm.needsUpdate),
      );
      const other = cam !== this.ctx.activeCamera;
      // other views drawn with the clipping plane draw everything (they finish the clipped programs:
      // EngineClipWarm.ts ClipUse)
      const clipped = renderer.clippingPlanes.length > 0;
      let aux = false;
      const calls = renderer.info.render.calls;
      const tris = renderer.info.render.triangles;
      if (other) {
        // what only the tactical views show (section caps) is visible now: compile its clip programs ahead
        this.clipWarm.tick(performance.now(), this.ctx.world, this.ctx.map?.root, cam, 1);
        if (clipped) this.clipWarm.stats.clippedRenders++;
        if (!this.auxOn || clipped || renderer.shadowMap.needsUpdate) this.aux.stats.skipped++;
        else aux = this.aux.apply(cam, this.ctx.map?.root);
      }
      // unit 146: the variants' `dispose` listeners on shared materials go with the engine
      if (this.variantsOn) this.disposeLedger.run(this.applyVariants);
      // the hook's view → replay transform for this camera (not for the sun-bounce relight, which writes
      // N·L only and is tuned as it is)
      const v2r = lightingUniforms.r6ViewToReplay.value;
      const ownView = other && this.auxViewOn && lightingUniforms.r6RsmMode.value === 0;
      // Target 60 fps' GI step: the main view skips the probes (a uniform: no program changes); the minimap
      // tiles keep them (they are cached)
      const giCount = lightingUniforms.r6GiCount.value;
      const giOff = !other && qualityOverrides.current.giOff;
      if (giOff) lightingUniforms.r6GiCount.value = 0;
      if (ownView) {
        this.v2rSaved.copy(v2r);
        cam.updateMatrixWorld();
        this.ctx.world.updateWorldMatrix(true, false);
        v2r.copy(this.ctx.world.matrixWorld).invert().multiply(cam.matrixWorld);
      }
      try {
        render(obj, cam);
        this.gate.flush();
        // unit 133 (`clipUseAuto`): only while a view still draws the clipped programs (./pacingFlags.ts)
        if (other && this.clipUseOn && clipWarmNeeded(minimapTuning.overheadNearCut)) {
          minimapTuning.clipNext = this.clipUse.track(
            renderer.renderLists.get(scene, 0),
            clipped,
            this.aux.hiddenNow,
            this.gate.enabled ? (o, m) => this.gate.isReady(o, m, GATE_CLIP) : undefined,
          );
          if (minimapTuning.clipNext) this.clipWarm.stats.lastNew = this.clipUse.reason;
        }
      } finally {
        if (giOff) lightingUniforms.r6GiCount.value = giCount;
        if (ownView) v2r.copy(this.v2rSaved);
        if (this.variantsOn) this.variants.restore();
        if (aux) this.aux.restore();
        if (cam !== this.ctx.activeCamera) {
          this.aux.stats.draws = renderer.info.render.calls - calls;
          this.aux.stats.triangles = renderer.info.render.triangles - tris;
        }
      }
    };
    // lighting hook before the first compile of anything the systems pre-compile (the map). Programs are
    // keyed on the target's output colour space and tone mapping and on the number of clipping planes, so
    // they are built for how the scene is really drawn: into the post chain's HDR target without clipping
    // (main view), and into a linear target with one plane (tactical minimap, overhead floor clip). A
    // canvas-only compile was thrown away and every map program compiled again, one by one and blocking,
    // on the first frames (real Outback: stalls of 34–42 s). compileAsync builds the programs before it
    // first awaits, so the target and planes only have to be set around the calls.
    // compile → wait for the exact programs it built (three's compileAsync polls each material's *current*
    // program, which the other key's compile or a render may have switched: it resolved early, and the gate
    // let items draw whose program was still linking)
    const compileNow = (
      obj: THREE.Object3D,
      cam: THREE.Camera,
      target: THREE.Object3D | null | undefined,
    ) => {
      const programs = renderer.info.programs as unknown as LinkingProgram[] | null;
      const before = programs?.length ?? 0;
      const mats = renderer.compile(obj, cam, (target ?? null) as THREE.Scene | null) as unknown as
        | Set<THREE.Material>
        | undefined;
      const wait = new Set<LinkingProgram>(programs?.slice(before) ?? []);
      for (const m of mats ?? []) {
        const p = (renderer.properties.get(m) as { currentProgram?: LinkingProgram }).currentProgram;
        if (p) wait.add(p);
      }
      // every program already linked (cached, e.g. compiled ahead by the viewmodel warm-up): no wait, so the
      // gate lets the objects draw in this very frame
      if (this.vmGateOn && [...wait].every((p) => p.isReady())) return null;
      return whenLinked(wait);
    };
    const clipKey = [new THREE.Plane(new THREE.Vector3(0, 0, -1), 0)];
    /** Compile `obj` for the main view (`plain`) and / or the clipped views; marks the gate once linked. */
    const compileKeys = (
      obj: THREE.Object3D,
      cam: THREE.Camera,
      target: THREE.Object3D | null | undefined,
      which: 'both' | 'plain' | 'clip',
    ) => {
      hookTree(obj);
      const prev = renderer.getRenderTarget();
      const prevClip = renderer.clippingPlanes;
      const out: Promise<unknown>[] = [];
      try {
        const main = this.post.sceneTarget();
        if (which !== 'clip') {
          renderer.setRenderTarget(main);
          renderer.clippingPlanes = [];
          const bits = main ? 0 : GATE_CANVAS;
          const linking = compileNow(obj, cam, target);
          if (linking) out.push(linking.then(() => this.gate.markReady(obj, bits)));
          else this.gate.markReady(obj, bits);
          // unit 114: and the shadow pass's depth programs of the casters among them (finished as they link); the
          // scene gate waits for them under the loading screen, nothing waits in play (the gate draws on the main key)
          const shadow = warmFlags.midround ? this.shadowWarm.compile(obj, cam, scene) : [];
          if (shadow.length) {
            const linked = whenLinked(shadow);
            if (warmupState.loading) void trackWarmup('shadow', linked);
          }
        }
        if (which !== 'plain') {
          this.linearKey ??= new THREE.WebGLRenderTarget(1, 1);
          renderer.setRenderTarget(main ?? this.linearKey);
          renderer.clippingPlanes = clipKey;
          const linking = compileNow(obj, cam, target);
          if (linking) out.push(linking.then(() => this.gate.markReady(obj, GATE_CLIP)));
          else this.gate.markReady(obj, GATE_CLIP);
        }
      } finally {
        renderer.clippingPlanes = prevClip;
        renderer.setRenderTarget(prev);
      }
      return out;
    };
    // unit 130: `compilePrograms` through the pace queue: the same keys and clipped handling as below, one
    // representative per compile
    this.compilePace = new CompilePace(
      () => renderer.info.programs?.length ?? 0,
      undefined,
      undefined,
      () => gpuCaughtUp(renderer.getContext() as WebGL2RenderingContext),
    );
    const paced = (
      root: THREE.Object3D,
      cam: THREE.Camera,
      mode: 'now' | 'later' | 'load' | 'never' | undefined,
    ): Promise<THREE.Object3D> => {
      hookTree(root);
      const reps = representatives(root);
      const clipped = mode === 'load' && !(warmupState.loading && warmFlags.scene) ? 'later' : mode;
      const which: 'both' | 'plain' =
        clipped === 'never' || (this.gate.enabled && (clipped === 'load' || clipped === 'later'))
          ? 'plain'
          : 'both';
      const one = (rep: THREE.Object3D) =>
        Promise.all(
          compileKeys(
            batchRoot([rep], () => new THREE.Object3D()),
            cam,
            scene,
            which,
          ),
        );
      return this.compilePace.add(reps, one).then(() => {
        if (which === 'plain' && clipped === 'load') this.sceneWarm.queueClip(representatives(root));
        else if (which === 'plain' && clipped === 'later')
          this.gate.enqueue(representatives(root), GATE_CLIP, mapLoadTuning.clipDelayMs);
        return root;
      });
    };
    renderer.compileAsync = (obj, cam, target) => {
      setFinishLinked(mapLoadTuning.finishLinked);
      if (!this.gate.enabled || !mapLoadTuning.clipLaterAll)
        return Promise.all(compileKeys(obj, cam, target, 'both')).then(() => obj);
      // the clipped programs (overhead view, minimap clip) in the background: half the programs now
      return Promise.all(compileKeys(obj, cam, target, 'plain')).then(() => {
        this.gate.enqueue(representatives(obj), GATE_CLIP);
        return obj;
      });
    };
    // program gate (EngineProgramGate.ts): main-scene render items whose program is not linked yet wait
    // (compiled in parallel) instead of blocking the frame on their first draw
    this.gate = new ProgramGate(
      (o) => {
        for (let p = o.parent; p; p = p.parent) {
          if (p === this.ctx.world) return true;
          // the first-person viewmodel (camera-attached, a scene child), but not its depth-clear /
          // projection-swap hook meshes, which must draw as a pair
          if (p.parent === scene && p.name === 'viewmodel')
            return this.vmGateOn && o.onBeforeRender === THREE.Object3D.prototype.onBeforeRender;
        }
        return false;
      },
      (root, which) => Promise.all(compileKeys(root, this.ctx.activeCamera, scene, which)),
      () => new THREE.Object3D(),
      (o) => {
        const root = this.ctx.map?.root;
        for (let p: THREE.Object3D | null = o; p; p = p.parent) if (p === root) return true;
        return false;
      },
    );
    this.sceneWarm = new SceneWarm(
      renderer,
      scene,
      world,
      () => this.ctx.map?.root,
      (root, which) => Promise.all(compileKeys(root, this.ctx.activeCamera, scene, which)),
      (objs) => this.gate.enqueue(objs, GATE_CLIP, mapLoadTuning.clipDelayMs),
    );
    // unit 94: what the scene sweep has left and the clipped programs compiled under the loading screen are
    // warm-ups it waits for; when the
    // loading screen comes or goes, a running sweep stops and the clipped programs still queued for it go to
    // the program gate's low-priority queue (as `clipped: 'later'`)
    this.unsubs.push(
      registerWarmup('scene', () => (warmFlags.scene ? this.sceneWarm.pending : 0)),
      registerWarmup('clip', () => (warmFlags.scene ? this.sceneWarm.clipPending : 0)),
      onWarmupLoading((on) => {
        this.sceneWarm.close();
        const map = this.ctx.map;
        if (!on) this.revealedMap = map ? new WeakRef(map) : null;
      }),
    );
    {
      const lists = renderer.renderLists;
      const get = lists.get.bind(lists);
      const patched = new WeakSet<object>();
      lists.get = (s: THREE.Scene, depth: number) => {
        const l = get(s, depth);
        if (s === scene && !patched.has(l)) {
          patched.add(l);
          const finish = l.finish.bind(l);
          l.finish = () => {
            finish();
            this.gate.filter(
              l,
              (renderer.getRenderTarget() === null ? GATE_CANVAS : 0) |
                (renderer.clippingPlanes.length > 0 ? GATE_CLIP : 0),
              renderWrapFlags.wrap,
            );
            // unit 121: the opaque sort's program ids, read once (./EngineSort.ts)
            const items = l.opaque as unknown as Parameters<typeof primeProgramIds>[1];
            if (renderWrapFlags.wrap && programSortFlags.on) primeProgramIds(renderer, items);
            else clearProgramIds(items);
          };
        }
        return l;
      };
    }
    // unit 116: runs of a material's map chunks in one multi-draw (./map/chunkSubmit.ts, `chunkMultiDraw`)
    this.unsubs.push(installChunkSubmit(renderer));

    const camera = new THREE.PerspectiveCamera(settings.camera.fovDeg, 16 / 9, 0.05, 2500);
    camera.layers.enable(PREPASS_LAYER); // the map's depth pre-pass (./map/foliagePrepass.ts) draws for it alone
    camera.position.set(0, 30, 30);
    camera.lookAt(0, 0, 0);
    scene.add(camera);

    const self = this;
    const registry: CameraModeRegistry = {
      register(c) {
        self.controllers.set(c.mode, c);
        return () => {
          if (self.controllers.get(c.mode) === c) self.controllers.delete(c.mode);
        };
      },
      get: (m) => self.controllers.get(m),
      get modes() {
        return [...self.controllers.keys()];
      },
    };

    const pb = usePlayback.getState();
    this.ctx = {
      canvas,
      renderer,
      scene,
      world,
      camera,
      activeCamera: camera,
      size: { width: 1, height: 1, dpr: 1 },
      round: pb.round,
      map: null,
      snapshot: null,
      time: playbackClock.getTime(),
      dt: 0,
      playing: pb.playing,
      speed: pb.speed,
      followed: pb.followed,
      cameraMode: pb.cameraMode,
      view: null,
      settings,
      teamColors: settings.ui.teamColors,
      cameraModes: registry,
      clipZ: Number.POSITIVE_INFINITY,
      compilePrograms: (root, cam, opts) => {
        setFinishLinked(mapLoadTuning.finishLinked);
        // unit 130: once the map was revealed, one new program at a time (EngineCompilePace.ts)
        if (compilePaceFlags.on && this.ctx.map && this.ctx.map === this.revealedMap?.deref())
          return paced(root, cam, opts?.clipped);
        // one object per program input: three prepares ~200 objects instead of every map mesh
        const reps = batchRoot(representatives(root), () => new THREE.Object3D());
        hookTree(root);
        if (opts?.clipped === 'never')
          return Promise.all(compileKeys(reps, cam, scene, 'plain')).then(() => root);
        // unit 94: under the loading screen, the clipped programs wait for the scene gate's sweep (after the
        // map's first frames, which need the GPU process) and compile before the reveal; otherwise as `later`
        const clipped =
          opts?.clipped === 'load' && !(warmupState.loading && warmFlags.scene) ? 'later' : opts?.clipped;
        if (clipped === 'load' && this.gate.enabled)
          return Promise.all(compileKeys(reps, cam, scene, 'plain')).then(() => {
            this.sceneWarm.queueClip(representatives(root));
            return root;
          });
        if (clipped !== 'later' || !this.gate.enabled)
          return Promise.all(compileKeys(reps, cam, scene, 'both')).then(() => root);
        return Promise.all(compileKeys(reps, cam, scene, 'plain')).then(() => {
          // after the first seconds of play: building programs also holds the GPU process (frame hitches)
          this.gate.enqueue(representatives(root), GATE_CLIP, mapLoadTuning.clipDelayMs);
          return root;
        });
      },
      // unit 130: programs a system compiles itself, paced (destruction's round variants)
      // (the main view's render state as compileKeys marks it: the post chain's target, or the canvas)
      holdPrograms: (objects, clipped) => {
        const main = this.post.sceneTarget() ? 0 : GATE_CANVAS;
        return this.gate.hold(objects, clipped ? [main, GATE_CLIP] : [main]);
      },
      raycast: (o, d, m) => this.raycast(o, d, m),
      addRaycastTarget: (obj) => {
        this.targets.add(obj);
        this.raycastFresh = false;
      },
      removeRaycastTarget: (obj) => {
        this.targets.delete(obj);
        // the reused hit (unit 104) must not keep an unloaded scene reachable
        this.rayHit.object = undefined;
      },
      listenerPose: () => this.listenerPose(),
      on: (ev, cb) => this.on(ev, cb),
      emit: (ev, payload) => this.emit(ev, payload),
    };
    this.lighting.attach(this.ctx);
    this.applySettings(settings);

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(canvas.parentElement ?? canvas);
    this.resize();
    this.watchDpr();

    const onLost = (e: Event) => {
      e.preventDefault();
      this.contextLost = true;
      console.warn('[engine] WebGL context lost');
      recordFallback('engine', 'WebGL context', 'lost (restored when the GPU allows)'); // unit 124
    };
    const onRestored = () => {
      this.contextLost = false;
      this.contextRestores++;
      this.adaptive.contextRestored();
      this.lighting.setShadows(shadowsOn(this.ctx.settings) ? qualityOf(this.ctx.settings).shadowMapSize : 0);
      this.lighting.requestRelight(); // unit 113: the relit atlas came back empty
      installUniformCache(this.ctx.renderer); // three made a new program list (unit 106)
      console.warn('[engine] WebGL context restored');
    };
    canvas.addEventListener('webglcontextlost', onLost);
    canvas.addEventListener('webglcontextrestored', onRestored);

    this.unsubs.push(
      () => canvas.removeEventListener('webglcontextlost', onLost),
      () => canvas.removeEventListener('webglcontextrestored', onRestored),
      usePlayback.subscribe((s, prev) => {
        if (s.round !== prev.round) this.setRound(s.round);
        if (s.cameraMode !== prev.cameraMode) this.setCameraMode(s.cameraMode);
        this.ctx.playing = s.playing;
        this.ctx.speed = s.speed;
        this.ctx.followed = s.followed;
      }),
      useSettingsStore.subscribe((s) => this.applySettings(s.settings)),
      onSeek((t, from) => {
        this.emit('seek', { t, from });
        this.adaptive.disturb();
      }),
      onSystemsChanged(() => this.syncSystems()),
      // a new map: back to the preset's quality, re-adapted from fresh measurements
      this.on('map', () => this.adaptive.reset()),
      this.on('round', () => this.adaptive.disturb()),
      this.on('map', () => {
        this.variants.invalidate();
        this.aux.invalidate();
        this.clipWarm.reset();
        this.clipUse.reset();
        minimapTuning.clipNext = true;
      }),
      registerTestHook('engine', () => this.stats()),
      registerTestHook('engine.setCamera', ((pose: CameraOverride | null) =>
        this.setCameraOverride(pose)) as unknown as () => unknown),
      registerTestHook('engine.bench', ((o?: { frames?: number }) =>
        this.bench(o?.frames)) as unknown as () => unknown),
      registerTestHook('engine.resetFps', () => this.resetFps()),
      registerTestHook('engine.profile', ((o?: { frames?: number }) =>
        this.profile(o?.frames)) as unknown as () => unknown),
      // per-frame hitch record over a flow: `{ start: true, longMs? }`, then `{ stop: true }` (EngineFrameTrace.ts)
      registerTestHook('engine.trace', ((o: { start?: boolean; stop?: boolean; longMs?: number }) =>
        this.traceHook(o)) as unknown as () => unknown),
      registerTestHook('engine.experiment', ((o: Record<string, unknown>) =>
        this.experiment(o)) as unknown as () => unknown),
      // unit 94: the scene gate's warm-ups (./warmups.ts), the lighting it waits for and the last scene sweep
      registerTestHook('engine.roundCost', () => roundCostReport()),
      registerTestHook('engine.warmups', () => ({
        ...warmupStats(),
        lighting: this.lighting.loadState(),
        clipQueue: this.sceneWarm.clipPending,
        programGate: { ...this.gate.stats },
        sweep: { ...this.sceneWarm.stats },
        shadow: { ...this.shadowWarm.stats },
        compilePace: {
          ...this.compilePace.stats,
          on: compilePaceFlags.on,
          revealed: !!this.revealedMap?.deref(),
        },
      })),
      registerTestHook('engine.compileLog', ((o?: { since?: number }) => ({
        created: this.compileLog.created,
        rebuilt: this.compileLog.rebuilt,
        entries: this.compileLog.since(o?.since),
        firstUses: this.compileLog.firstUses.filter((e) => e.at >= (o?.since ?? Number.NEGATIVE_INFINITY)),
      })) as unknown as () => unknown),
      registerTestHook('engine.variants', () => mixedMaterials(this.ctx.scene)),
      registerTestHook('engine.lighting', () => ({
        lighting: this.lighting.stats(),
        post: this.post.stats(),
      })),
      registerTestHook('engine.setQuality', ((q: Settings['render']['quality']) =>
        updateSettings({ render: { quality: q } }).then(
          () => this.stats().quality,
        )) as unknown as () => unknown),
      registerTestHook('engine.tune', ((p: Record<string, number>) =>
        this.tune(p)) as unknown as () => unknown),
      // scene graph size per subtree: what every scene render's updateMatrixWorld walks (unit 46 follow-up)
      registerTestHook('engine.sceneStats', () => sceneStats(this.ctx.scene)),
      // unit 106: the incremental culler against the full pass, on copies of the map's culler (map/cullCompare.ts)
      registerTestHook('engine.cullCheck', ((o?: { steps?: number; seed?: number }) =>
        cullCheckHook(this.ctx.map?.root, o)) as unknown as () => unknown),
      // instanced map groups by visible triangles at their current LODs (map/culling.ts)
      registerTestHook(
        'engine.lodTop',
        ((n?: number) =>
          (this.ctx.map?.root.userData.culler as MapCuller | undefined)?.topGroups(n) ??
          null) as unknown as () => unknown,
      ),
      // draws / triangles / GPU ms per render target and scene subtree (EngineDrawStats.ts)
      // Target 60 fps (./AdaptiveQuality.ts): state; `simulateMs` replaces the measured GPU ms at full quality
      // (null = measure again); `setting`: Settings › Graphics › Target 60 fps, through the settings store
      registerTestHook('engine.dynres', (async (o?: { simulateMs?: number | null; setting?: boolean }) => {
        if (typeof o?.setting === 'boolean')
          await updateSettings({ render: { dynamicResolution: o.setting } });
        if (o && 'simulateMs' in o) {
          const ms = o.simulateMs;
          this.adaptive.simulate = typeof ms === 'number' ? { ...this.adaptive.simulate, gpuMs: ms } : null;
          this.adaptive.disturb();
        }
        return this.adaptiveStats();
      }) as unknown as () => unknown),
      // the same with CPU and GPU: `simulate: { gpuMs?, cpuMs? } | null` (ms at full quality, scaled by the
      // engaged steps' factors), `setting`, `reset` (every step released, measurements forgotten)
      registerTestHook('engine.adaptive', (async (o?: {
        simulate?: { gpuMs?: number; cpuMs?: number } | null;
        setting?: boolean;
        reset?: boolean;
      }) => {
        if (typeof o?.setting === 'boolean')
          await updateSettings({ render: { dynamicResolution: o.setting } });
        if (o && 'simulate' in o) {
          this.adaptive.simulate = o.simulate ? { ...o.simulate } : null;
          this.adaptive.disturb();
        }
        if (o?.reset) this.adaptive.reset();
        return this.adaptiveStats();
      }) as unknown as () => unknown),
      // the performance overlay's numbers; `simulate` replaces fps / frame / CPU / GPU ms (the Target 60 fps
      // prompt's e2e), null = measure again
      registerTestHook('engine.perf', ((o?: { simulate?: Partial<PerfWindowSummary> | null }) => {
        if (o && 'simulate' in o) this.perfSim = o.simulate ? { ...o.simulate } : null;
        return this.perf();
      }) as unknown as () => unknown),
      registerTestHook('engine.drawStats', ((o?: { frames?: number; gpu?: boolean; detail?: boolean }) =>
        drawStats(this.ctx.renderer, () => this.post.sceneTarget(), o)) as unknown as () => unknown),
      // per frame: world-matrix updates by object kind and matrix multiplies by caller (sampled stacks)
      registerTestHook('engine.matrixCalls', ((o?: { frames?: number }) =>
        matrixCalls(o?.frames ?? 10)) as unknown as () => unknown),
      registerTestHook('engine.pick', ((x: number, y: number) =>
        this.pick(x, y)) as unknown as () => unknown),
      // compiled programs (name, cache key, users): what the shader compile time at map load is spent on
      // `{ sources: '<cache key part>', max }` adds the GLSL of up to `max` (1) matching programs, for timing
      // a program's compile on its own (shader compile time at map load)
      registerTestHook('engine.programs', ((opts?: { sources?: string; max?: number }) => {
        const gl = this.ctx.renderer.getContext();
        let left = opts?.max ?? 1;
        return (this.ctx.renderer.info.programs ?? []).map((p) => {
          const q = p as unknown as {
            name: string;
            cacheKey: string;
            usedTimes: number;
            vertexShader?: WebGLShader;
            fragmentShader?: WebGLShader;
          };
          const row: {
            name: string;
            cacheKey: string;
            usedTimes: number;
            vertex?: string;
            fragment?: string;
          } = { name: q.name, cacheKey: q.cacheKey, usedTimes: q.usedTimes };
          if (
            opts?.sources &&
            left > 0 &&
            q.cacheKey.includes(opts.sources) &&
            q.vertexShader &&
            q.fragmentShader
          ) {
            left--;
            row.vertex = gl.getShaderSource(q.vertexShader) ?? '';
            row.fragment = gl.getShaderSource(q.fragmentShader) ?? '';
          }
          return row;
        });
      }) as unknown as () => unknown),
    );

    this.syncSystems();
    this.setCameraMode(pb.cameraMode, true);
    this.lastWall = performance.now();
    this.fpsAcc.since = this.lastWall;
    this.fpsAcc.start = this.lastWall;
    this.raf = requestAnimationFrame(this.frame);
  }

  // ── events ──
  on<K extends keyof EngineEvents>(ev: K, cb: (payload: EngineEvents[K]) => void): () => void {
    const fn = cb as Listener;
    if (ev === 'round') labelListener(fn); // unit 111: timed per system (./EngineRoundCost.ts)
    const list = this.listeners.get(ev) ?? [];
    // a set: the same callback twice is one listener, removed by either unsubscribe
    if (!list.includes(fn)) this.listeners.set(ev, [...list, fn]);
    return () => {
      const cur = this.listeners.get(ev);
      if (cur?.includes(fn))
        this.listeners.set(
          ev,
          cur.filter((x) => x !== fn),
        );
    };
  }

  emit<K extends keyof EngineEvents>(ev: K, payload: EngineEvents[K]): void {
    // copy-on-write lists (see `listeners`): this array never changes while it is iterated
    const list = this.listeners.get(ev);
    if (!list) return;
    const timed = ev === 'round';
    if (timed) beginRoundCost();
    for (let i = 0; i < list.length; i++) {
      const t0 = timed ? performance.now() : 0;
      try {
        (list[i] as (p: EngineEvents[K]) => void)(payload);
      } catch (e) {
        console.error(`[engine] ${ev} listener`, e);
      }
      if (timed) recordRoundListener(list[i], performance.now() - t0);
    }
  }

  // ── state ──
  private setRound(round: RoundData | null) {
    this.ctx.round = round;
    this.ctx.snapshot = null;
    this.scenePool.clear();
    // asset requests of the systems reacting to the round go to the round's game build
    setAssetBuild(round);
    this.emit('round', round);
  }

  private applySettings(s: Settings) {
    this.ctx.settings = s;
    this.ctx.teamColors = s.ui.teamColors;
    const q = qualityOf(s);
    const sh = shadowsOn(s);
    if (s.render?.quality !== this.appliedQuality) {
      this.appliedQuality = s.render?.quality ?? 'high';
      // the steps start again from the new preset
      this.adaptive.reset();
      this.lighting.setQuality(q);
      this.post.configure(q.post);
      // unit 107: the preset's character LOD scale and minimap refresh (Low: lower levels sooner, 10 Hz)
      charLodQuality.scale = q.charLod ?? 1;
      if (!this.minimapOverride) minimapTuning.interval = q.minimapInterval ?? MINIMAP_TUNING.interval;
      this.ctx.renderer.toneMappingExposure = 1;
      if (this.resizeObs) this.resize();
      this.syncPostSize();
    }
    if (sh !== this.appliedShadows) {
      this.appliedShadows = sh;
      this.adaptive.reset();
      this.lighting.setShadows(sh ? q.shadowMapSize : 0);
    } else if (sh && this.lighting.sun.shadow.mapSize.x !== this.shadowSize(q)) {
      this.lighting.setShadows(this.shadowSize(q));
    }
    // steps check what they need (the render scale, MSAA and SSAO the post chain, which low draws without)
    this.adaptive.setEnabled(!!s.render?.dynamicResolution);
  }

  /** The sun shadow map side: the preset's, capped by a Target 60 fps step. */
  private shadowSize(q = qualityOf(this.ctx.settings)): number {
    const cap = this.appliedOv.shadowMax;
    return cap > 0 ? Math.min(cap, q.shadowMapSize) : q.shadowMapSize;
  }

  /** The post preset with the Target 60 fps steps applied. */
  private postPreset(q = qualityOf(this.ctx.settings)) {
    const o = this.appliedOv;
    return { ...q.post, msaa: o.msaaOff ? 0 : q.post.msaa, ssao: o.ssaoOff ? 0 : q.post.ssao };
  }

  /** What the Target 60 fps steps can change right now (./AdaptiveQuality.ts). */
  private qualityEnv(): QualityEnv {
    const s = this.ctx.settings;
    const q = qualityOf(s);
    return {
      post: q.post.enabled && this.post.enabled,
      msaa: q.post.msaa,
      ssao: q.post.ssao,
      shadowMapSize: shadowsOn(s) ? q.shadowMapSize : 0,
      gi: lightingUniforms.r6GiCount.value > 0 && lightingShaderConfig().gi > 0,
      prepass: (this.prepassSaved ?? foliagePrepassFlags.mode) !== 0 && prepassCount() > 0,
      maxDrawDistance: s.render?.maxDrawDistance ?? 600,
      // unit 107: Low already refreshes the minimap at 10 Hz, slower than the step
      minimap:
        s.hud?.elements?.minimap !== false &&
        this.ctx.cameraMode !== 'overhead' &&
        (this.minimapSaved ?? minimapTuning.interval) < MINIMAP_STEP_MS,
    };
  }

  /**
   * Apply the Target 60 fps overrides on top of the preset: only what changed since the last call, so a reset
   * with nothing engaged leaves `engine.experiment` switches alone. A step that changes applies the preset's value
   * (post: `q.post`; pre-pass, minimap: the value before the step), over an experiment switch set meanwhile.
   */
  private applyOverrides(o: QualityOverrides): void {
    const prev = this.appliedOv;
    this.appliedOv = o;
    if (o.renderScale !== prev.renderScale) this.post.setRenderScale(o.renderScale);
    if ((o.msaaOff !== prev.msaaOff || o.ssaoOff !== prev.ssaoOff) && this.post.enabled)
      this.post.configure(this.postPreset(), { keepMeter: true });
    if (o.shadowMax !== prev.shadowMax && shadowsOn(this.ctx.settings))
      this.lighting.setShadows(this.shadowSize());
    if (o.prepassOff !== prev.prepassOff) {
      if (o.prepassOff) {
        this.prepassSaved = foliagePrepassFlags.mode;
        setFoliagePrepass(0);
      } else {
        setFoliagePrepass(this.prepassSaved ?? FOLIAGE_PREPASS_DEFAULT);
        this.prepassSaved = null;
      }
    }
    if (o.minimapMs !== prev.minimapMs) {
      if (o.minimapMs > 0) {
        this.minimapSaved ??= minimapTuning.interval;
        // never faster than the base rate (unit 107: Low's minimap refreshes at 10 Hz)
        minimapTuning.interval = Math.max(this.minimapSaved, o.minimapMs);
      } else if (this.minimapSaved !== null) {
        minimapTuning.interval = this.minimapSaved;
        this.minimapSaved = null;
      }
    }
    // giOff and drawMax are read where they apply (the render wrapper, the map system's culling)
  }

  private adaptiveStats(): AdaptiveStats & { renderSize: [number, number]; size: [number, number] } {
    const p = this.post.stats();
    return { ...this.adaptive.stats(), renderSize: p.renderSize, size: p.size };
  }

  private setCameraMode(mode: CameraMode, force = false) {
    // suspended: the controller activates in the next viewport (resume)
    if (this.suspended) {
      this.ctx.cameraMode = mode;
      return;
    }
    if (!force && mode === this.ctx.cameraMode && this.activeController?.mode === mode) return;
    const prevView = this.ctx.view;
    this.activeController?.deactivate?.(this.ctx);
    this.ctx.cameraMode = mode;
    this.activeController = this.controllers.get(mode) ?? null;
    this.activeController?.activate?.(this.ctx, prevView);
    this.emit('cameraMode', mode);
  }

  private syncSystems() {
    const want = getSystems();
    const have = new Map(this.activeSystems.map((a) => [a.sys.id, a]));
    const next: typeof this.activeSystems = [];
    for (const sys of want) {
      const cur = have.get(sys.id);
      if (cur && cur.sys === sys) {
        next.push(cur);
        have.delete(sys.id);
        continue;
      }
      if (cur) this.teardown(cur);
      have.delete(sys.id);
      let cleanup: (() => void) | undefined;
      try {
        const r = withListenerLabel(sys.id, () => sys.init?.(this.ctx));
        if (typeof r === 'function') cleanup = r;
      } catch (e) {
        console.error(`[engine] init ${sys.id}`, e);
      }
      next.push({ sys, cleanup });
    }
    for (const rest of have.values()) this.teardown(rest);
    this.activeSystems = next;
    // controllers may have been registered by systems
    if (!this.activeController || this.controllers.get(this.ctx.cameraMode) !== this.activeController) {
      this.setCameraMode(this.ctx.cameraMode, true);
    }
  }

  private teardown(a: { sys: EngineSystem; cleanup?: () => void }) {
    try {
      a.cleanup?.();
      a.sys.dispose?.(this.ctx);
    } catch (e) {
      console.error(`[engine] dispose ${a.sys.id}`, e);
    }
  }

  private resize() {
    // suspended: the canvas is out of the page (its size is 0)
    if (this.suspended) return;
    const el = this.ctx.canvas.parentElement ?? this.ctx.canvas;
    const w = Math.max(1, el.clientWidth);
    const h = Math.max(1, el.clientHeight);
    const dpr = Math.max(0.5, Math.min(window.devicePixelRatio || 1, qualityOf(this.ctx.settings).dpr));
    const s = this.ctx.size;
    if (s.width === w && s.height === h && s.dpr === dpr) return;
    this.ctx.renderer.setPixelRatio(dpr);
    this.ctx.renderer.setSize(w, h, false);
    this.ctx.size = { width: w, height: h, dpr };
    this.ctx.camera.aspect = w / h;
    this.ctx.camera.updateProjectionMatrix();
    this.syncPostSize();
    this.emit('resize', { width: w, height: h });
  }

  private syncPostSize() {
    const v = this.ctx.renderer.getDrawingBufferSize(new THREE.Vector2());
    this.post.setSize(v.x, v.y);
  }

  /** Look-dev overrides (e2e / tuning): see LightingRig.setTune and PostPipeline.setTune. */
  tune(p: Record<string, number>): { lighting: LightingStats; post: PostStats } {
    this.lighting.setTune(p);
    this.post.setTune(p);
    return { lighting: this.lighting.stats(), post: this.post.stats() };
  }

  /** devicePixelRatio changes (window moved to another monitor) don't fire ResizeObserver. */
  private watchDpr() {
    if (typeof window.matchMedia !== 'function') return;
    this.unwatchDpr();
    const mq = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    const onChange = () => {
      if (this.disposed) return;
      this.resize();
      this.watchDpr();
    };
    mq.addEventListener?.('change', onChange);
    this.dprQuery = { mq, onChange };
  }

  private unwatchDpr() {
    if (!this.dprQuery) return;
    this.dprQuery.mq.removeEventListener?.('change', this.dprQuery.onChange);
    this.dprQuery = null;
  }

  // ── raycast ──
  private raycast(origin: Vec3, dir: Vec3, maxDist = 500): RaycastHit | null {
    if (!this.targets.size) return null;
    const w = this.ctx.world;
    if (!this.raycastMemoOn) w.updateMatrixWorld();
    else if (!this.raycastFresh) {
      // the world root and the targets' subtrees, once per frame: what the rays read (see raycastFresh)
      this.raycastFresh = true;
      w.updateWorldMatrix(true, false);
      for (const t of this.targets) {
        // the map root raycasts its own BVH from its own matrix (mapLoader.ts root.raycast) and stops three's
        // recursion: its 2,700 children are never read
        if (t.userData.raycaster) t.updateWorldMatrix(true, false);
        else {
          t.parent?.updateWorldMatrix(true, false);
          t.updateMatrixWorld();
        }
      }
    }
    const o = this.rayO.set(origin[0], origin[1], origin[2]).applyMatrix4(w.matrixWorld);
    const d = this.rayD.set(dir[0], dir[1], dir[2]).transformDirection(w.matrixWorld);
    this.raycaster.set(o, d);
    this.raycaster.far = maxDist;
    this.raycaster.firstHitOnly = true;
    this.rayTargets.length = 0;
    for (const t of this.targets) this.rayTargets.push(t);
    if (!allocFlags.frameScratch) {
      const hits = this.raycaster.intersectObjects(this.rayTargets, true);
      const h = hits[0];
      if (!h) return null;
      const local = w.worldToLocal(h.point.clone());
      return { distance: h.distance, point: [local.x, local.y, local.z], object: h.object };
    }
    // unit 104: one intersections array, point and result for every ray (RaycastHit: valid until the next ray)
    const hits = this.rayHits;
    hits.length = 0;
    this.raycaster.intersectObjects(this.rayTargets, true, hits);
    const h = hits[0];
    hits.length = 0;
    const out = this.rayHit;
    if (!h) {
      out.object = undefined;
      return null;
    }
    const local = w.worldToLocal(this.rayLocal.copy(h.point));
    out.distance = h.distance;
    out.point[0] = local.x;
    out.point[1] = local.y;
    out.point[2] = local.z;
    out.object = h.object;
    return out;
  }

  /**
   * e2e/debug: which object drew canvas pixel (x, y) (CSS px), with the real materials and clip planes.
   * Renders only that pixel and bisects the visible drawables (hiding the half that holds the front
   * surface changes the pixel).
   */
  private pick(x: number, y: number) {
    const { renderer, scene, activeCamera } = this.ctx;
    const cam = activeCamera as THREE.PerspectiveCamera | THREE.OrthographicCamera;
    const r = renderer.domElement.getBoundingClientRect();
    const rt = new THREE.WebGLRenderTarget(1, 1);
    const px = new Uint8Array(4);
    cam.setViewOffset(r.width, r.height, Math.floor(x - r.left), Math.floor(y - r.top), 1, 1);
    const read = (): string => {
      renderer.setRenderTarget(rt);
      renderer.render(scene, cam);
      renderer.readRenderTargetPixels(rt, 0, 0, 1, 1, px);
      renderer.setRenderTarget(null);
      return px.join(',');
    };
    const shown = (o: THREE.Object3D | null): boolean => !o || (o.visible && shown(o.parent));
    const drawn: THREE.Object3D[] = [];
    scene.traverse((o) => {
      if (((o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints || (o as THREE.Line).isLine) && shown(o))
        drawn.push(o);
    });
    // bisect: hiding the half that holds the front surface changes the pixel
    const base = read();
    let cand = drawn;
    while (cand.length > 1) {
      const half = cand.slice(0, cand.length >> 1);
      for (const o of half) o.visible = false;
      const changed = read() !== base;
      for (const o of half) o.visible = true;
      cand = changed ? half : cand.slice(half.length);
    }
    const hit = cand[0];
    let front = false;
    if (hit) {
      hit.visible = false;
      front = read() !== base;
      hit.visible = true;
    }
    cam.clearViewOffset();
    rt.dispose();
    if (!hit || !front) return { pixel: base, hit: null };
    const mesh = hit as THREE.Mesh;
    const m = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
      | THREE.MeshStandardMaterial
      | undefined;
    const path: string[] = [];
    for (let o: THREE.Object3D | null = hit; o && o !== scene; o = o.parent) path.push(o.name || o.type);
    const img = m?.map?.image as { width?: number; height?: number } | undefined;
    return {
      pixel: base,
      hit: {
        path: path.join(' < '),
        type: hit.type,
        userData: hit.userData,
        count: (hit as THREE.InstancedMesh).count,
        material: m && {
          type: m.type,
          name: m.name,
          color: m.color?.getHexString(),
          map: img ? `${img.width}x${img.height}` : m.map ? 'pending' : undefined,
          emissive: m.emissive?.getHexString(),
          emissiveMap: !!m.emissiveMap,
          side: m.side,
          alphaTest: m.alphaTest,
          transparent: m.transparent,
          userData: m.userData,
        },
      },
    };
  }

  private listenerPose(): ListenerPose {
    if (allocFlags.frameScratch) return this.listenerPoseInto(this.pose);
    const v = this.ctx.view;
    if (v) {
      return { position: [...v.eye], forward: quatRotate(v.q, [0, 1, 0]), up: quatRotate(v.q, [0, 0, 1]) };
    }
    // derive from the active camera (three frame → replay frame)
    const cam = this.ctx.activeCamera;
    const w = this.ctx.world;
    const p = w.worldToLocal(cam.getWorldPosition(new THREE.Vector3()));
    const inv = w.getWorldQuaternion(new THREE.Quaternion()).invert();
    const f = new THREE.Vector3(0, 0, -1)
      .applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()))
      .applyQuaternion(inv);
    const u = new THREE.Vector3(0, 1, 0)
      .applyQuaternion(cam.getWorldQuaternion(new THREE.Quaternion()))
      .applyQuaternion(inv);
    return { position: [p.x, p.y, p.z], forward: [f.x, f.y, f.z], up: [u.x, u.y, u.z] };
  }

  /**
   * Unit 104: `listenerPose` written into `out` with no allocation (the same values: the view's eye and axes, or
   * the active camera's in the replay frame). The result is valid until the next call.
   */
  private listenerPoseInto(out: ListenerPose): ListenerPose {
    const v = this.ctx.view;
    const p = out.position;
    const f = out.forward;
    const u = out.up;
    if (v) {
      p[0] = v.eye[0];
      p[1] = v.eye[1];
      p[2] = v.eye[2];
      quatRotate(v.q, AXIS_Y, f);
      quatRotate(v.q, AXIS_Z, u);
      return out;
    }
    const cam = this.ctx.activeCamera;
    const w = this.ctx.world;
    const q = cam.getWorldQuaternion(this.poseQ);
    const inv = w.getWorldQuaternion(this.poseInv).invert();
    const pp = w.worldToLocal(cam.getWorldPosition(this.poseV));
    p[0] = pp.x;
    p[1] = pp.y;
    p[2] = pp.z;
    const ff = this.poseV.set(0, 0, -1).applyQuaternion(q).applyQuaternion(inv);
    f[0] = ff.x;
    f[1] = ff.y;
    f[2] = ff.z;
    const uu = this.poseV.set(0, 1, 0).applyQuaternion(q).applyQuaternion(inv);
    u[0] = uu.x;
    u[1] = uu.y;
    u[2] = uu.z;
    return out;
  }

  // ── camera override (tests / benchmarks) ──
  setCameraOverride(pose: CameraOverride | null): EngineStats['camera'] | null {
    this.override = pose ? { ...pose } : null;
    this.overrideT0 = performance.now();
    if (!pose) return null;
    this.applyOverride(this.overrideT0);
    const cam = this.ctx.camera;
    return {
      position: cam.position.toArray() as [number, number, number],
      quaternion: cam.quaternion.toArray() as [number, number, number, number],
    };
  }

  private applyOverride(now: number) {
    const o = this.override;
    if (!o) return;
    let eye: Vec3 = [...o.eye];
    if (o.orbitPeriod && o.target) {
      const r = Math.hypot(o.eye[0] - o.target[0], o.eye[1] - o.target[1]);
      const a0 = Math.atan2(o.eye[1] - o.target[1], o.eye[0] - o.target[0]);
      const a = a0 + (((now - this.overrideT0) / 1000) * 2 * Math.PI) / o.orbitPeriod;
      eye = [o.target[0] + r * Math.cos(a), o.target[1] + r * Math.sin(a), o.eye[2]];
    }
    const q = o.q ?? (o.target ? lookQuat(eye, o.target) : ([0, 0, 0, 1] as Quat));
    const cam = this.ctx.camera;
    applyCameraPose(cam, this.ctx.world, eye, q);
    const fov = o.fovDeg ?? this.ctx.settings.camera.fovDeg;
    if (Math.abs(cam.fov - fov) > 0.01) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }
    this.ctx.activeCamera = cam;
  }

  // ── loop ──
  private frame = (now: number) => {
    if (this.disposed || this.suspended) return;
    this.raf = requestAnimationFrame(this.frame);
    if (this.loadingHold && now - this.lastTickAt < mapLoadTuning.holdMs) return;
    this.lastTickAt = now;
    this.tick(now);
  };

  /** The loading screen covers the scene while the map loads: tick at a low rate (mapLoadTuning.holdMs). */
  setLoadingHold(on: boolean): void {
    if (this.loadingHold && !on) this.adaptive.disturb();
    this.loadingHold = on;
  }

  /** One full frame (systems → camera → frame event → render). */
  private tick(now: number, sync = false) {
    const ctx = this.ctx;
    const t0 = performance.now();
    this.raycastFresh = false;
    this.compileLog.frame(t0, -1);
    const trace = this.trace;
    const prof = this.prof ?? trace?.profiler ?? null;
    if (trace) trace.beginFrame(now);
    else prof?.beginFrame(now);
    // read-backs whose GPU work is done, before this frame queues anything (./frameReadback.ts)
    prof?.mark('readback');
    if (!this.contextLost) this.post.pollReadbacks();
    // the GPU work of this tick (minimap, shadows, scene, post) for Target 60 fps and the overlay; stands aside
    // while a profile or draw attribution runs its own timer queries
    if (!this.contextLost) this.adaptive.begin(!this.prof && !drawStatsActive.on);
    prof?.mark('snapshot');
    ctx.dt = Math.min(0.1, Math.max(0, (now - this.lastWall) / 1000));
    this.lastWall = now;
    ctx.time = playbackClock.getTime();
    // valid until the next tick (unit 104): systems copy what they keep
    const round = ctx.round;
    if (round && allocFlags.snapshotPool) {
      this.scenePool.poison = allocFlags.snapshotPoison;
      ctx.snapshot = this.scenePool.sample(round, ctx.time);
    } else ctx.snapshot = round ? getSceneAt(round, ctx.time) : null;
    for (const a of this.activeSystems) {
      try {
        prof?.mark(`sys:${a.sys.id}`);
        a.sys.update?.(ctx);
      } catch (e) {
        console.error(`[engine] update ${a.sys.id}`, e);
      }
    }
    const c = this.activeController;
    prof?.mark('camera');
    try {
      ctx.view = c ? c.update(ctx) : null;
      ctx.activeCamera = c?.getCamera?.(ctx) ?? ctx.camera;
    } catch (e) {
      console.error('[engine] camera update', e);
    }
    if (this.override) this.applyOverride(now);
    prof?.mark('frame-event');
    this.emit('frame', { t: ctx.time, dt: ctx.dt });
    prof?.mark('lighting');
    this.lighting.update(ctx.activeCamera, ctx.dt, this.post.enabled ? this.post.meter() : null);
    ctx.renderer.info.reset();
    if (this.post.enabled) this.post.exposure = this.lighting.exposure;
    else ctx.renderer.toneMappingExposure = this.lighting.exposure;
    if (!this.contextLost) this.post.render(ctx.scene, ctx.activeCamera, this.lighting.adapt, prof);
    prof?.close();
    if (!this.contextLost) this.adaptive.end();
    if (!this.contextLost) this.clipWarm.tick(now, ctx.world, ctx.map?.root, ctx.activeCamera);
    if (sync && !this.contextLost) {
      const gl = ctx.renderer.getContext();
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    }
    this.frameMs = performance.now() - t0;
    // the loading screen's slow ticks and the bench's back-to-back frames are no measure of playback
    if (!this.loadingHold && !this.benching && !this.contextLost) this.adaptive.frame(now, this.frameMs);
    trace?.endFrame(this.frameMs);
    this.compileLog.frame(performance.now(), this.frameMs);
    this.programKeep.tick();
    const f = this.fpsAcc;
    f.frames++;
    f.total++;
    if (now - f.since >= 1000) {
      f.fps = (f.frames * 1000) / (now - f.since);
      f.frames = 0;
      f.since = now;
    }
    if (!readyMarked) {
      readyMarked = true;
      markReady('engine');
    }
  }

  /** Render `frames` frames back to back (no vsync), with and without a GPU sync per frame. */
  async bench(frames = 120): Promise<BenchResult> {
    cancelAnimationFrame(this.raf);
    this.benching = true;
    const n = Math.max(1, Math.min(2000, frames));
    // warm-up (program/texture uploads)
    for (let i = 0; i < 5; i++) this.tick(performance.now(), true);
    let t = performance.now();
    for (let i = 0; i < n; i++) this.tick(performance.now(), true);
    const synced = (performance.now() - t) / n;
    t = performance.now();
    let cpu = 0;
    for (let i = 0; i < n; i++) {
      this.tick(performance.now(), false);
      cpu += this.frameMs;
    }
    this.tick(performance.now(), true);
    this.benching = false;
    this.adaptive.disturb();
    const info = this.ctx.renderer.info.render;
    const res: BenchResult = {
      frames: n,
      msPerFrameSynced: synced,
      msPerFrameCpu: cpu / n,
      fpsUncapped: 1000 / synced,
      drawCalls: info.calls,
      triangles: info.triangles,
    };
    if (!this.disposed && !this.suspended) {
      this.lastWall = performance.now();
      this.resetFps(); // the uncapped bench frames must not count towards fps / fpsAvg
      this.raf = requestAnimationFrame(this.frame);
    }
    return res;
  }

  /** Per-pass timings over `frames` real (rAF) frames: see EngineProfile.ts. */
  async profile(frames = 240): Promise<
    ProfileResult & {
      drawCalls: number;
      triangles: number;
      programKeysPerFrame: number;
      keyNames: string[];
      drawNames: string[];
      programSwitchesPerFrame: number;
      aux: AuxCullStats;
      clipWarm: ClipWarmStats;
      programGate: ProgramGateStats;
      uniformCache: UniformCacheStats;
    }
  > {
    if (this.prof || this.trace) throw new Error('profile already running');
    const p = new FrameProfiler(this.ctx.renderer.getContext() as WebGL2RenderingContext);
    p.start();
    this.prof = p;
    const n = Math.max(1, Math.min(5000, frames));
    const keys0 = programKeyCalls.n;
    programKeyCalls.names = new Map();
    // unit 121: why each derivation happened (./programKeyDiag.ts)
    startKeyDiag(this.ctx.renderer, this.ctx.scene);
    resetUniformCacheCounts();
    // program switches (every one refreshes all of the program's uniforms in `setProgram`)
    const state = this.ctx.renderer.state;
    const useProgram = state.useProgram;
    let switches = 0;
    state.useProgram = (program: WebGLProgram) => {
      const changed = useProgram.call(state, program);
      if (changed) switches++;
      return changed;
    };
    try {
      while (p.frames < n && !this.disposed && !this.suspended)
        await new Promise((r) => requestAnimationFrame(r));
    } finally {
      this.prof = null;
      state.useProgram = useProgram;
      stopKeyDiag();
    }
    const keyCalls = (programKeyCalls.n - keys0) / Math.max(1, p.frames);
    const keyNames = [...(programKeyCalls.names ?? new Map()).entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([k, v]) => `${k} ×${v}`);
    programKeyCalls.names = null;
    // unit 106: array-uniform uploads skipped / sent per frame (lightUniformCache), over the profiled frames only
    const uniformCache = uniformCacheStats(Math.max(1, p.frames));
    const res = await p.finish();
    const info = this.ctx.renderer.info.render;
    return {
      ...res,
      drawNames: drawHistogram(this.ctx.renderer, this.ctx.scene),
      programSwitchesPerFrame: Math.round(switches / Math.max(1, p.frames)),
      drawCalls: info.calls,
      triangles: info.triangles,
      programKeysPerFrame: Math.round(keyCalls),
      keyNames,
      aux: { ...this.aux.stats },
      clipWarm: { ...this.clipWarm.stats },
      programGate: { ...this.gate.stats, enabled: this.gate.enabled, pending: this.gate.pending },
      uniformCache,
    };
  }

  /** `engine.trace`: start a per-frame hitch record, or stop it and return it (./EngineFrameTrace.ts). */
  private traceHook(o: { start?: boolean; stop?: boolean; longMs?: number }): TraceResult | boolean | null {
    if (o.start) {
      if (this.prof || this.trace) throw new Error('profile already running');
      const r = this.ctx.renderer;
      this.trace = new FrameTrace(
        r.getContext() as WebGL2RenderingContext,
        {
          programs: () => r.info.programs?.length ?? 0,
          textures: () => r.info.memory.textures,
          geometries: () => r.info.memory.geometries,
        },
        o.longMs ?? 50,
      );
      this.trace.start();
      return true;
    }
    if (o.stop) {
      const t = this.trace;
      this.trace = null;
      return t ? t.stop() : null;
    }
    return null;
  }

  /** Sky env map / lighting shader config switched off by `experiment` (restored by `reset`). */
  private savedEnv: THREE.Texture | null | undefined;
  private savedShader: ReturnType<typeof lightingShaderConfig> | null = null;

  /**
   * e2e / profiling switches (unit 46): post preset fields, minimap interval (ms; 0 = off), near-plane
   * floor cut, ClipUse, instancing variants, aux cull, sky env map, lighting shader config, shadows,
   * the viewmodel's own near plane (`vmNear`), first-person items (`fpItems`, unit 58), the first-person kick
   * and aimed hold (`fpRecoil`, characters/fpRecoil.ts, unit 126) and change-only
   * matrix updates (`changeOnlyMatrices`, ./matrixUpdates.ts), character culling as one sphere (`charCull`,
   * characters/cull.ts), character LODs by projected size (`charLod`: boolean or `{ on, px }`,
   * characters/lod.ts), the character pose skip (`charPoseCull`, `charAnimRate`, `boneUploadDirty`,
   * characters/poseSkip.ts), one outline mesh per character (`outlineMerge`, characters/character.ts), the
   * minimap without its live 3D pass (`minimapIcons`, tactical/index.ts) and without its pixel read-back
   * (`minimapDraw`, tactical/minimapRender.ts), minimap tiles re-rendered as the adaptation moves
   * (`tileAdapt`, tactical/index.ts), opaque draws grouped by program (`programSort`,
   * ./EngineSort.ts), the exposure meter read back at the start of a frame (`frameReadback`,
   * ./frameReadback.ts), other views' own GI transform (`auxView`), camera poses that update only the
   * world root (`cameraRootOnly`, ./matrixUpdates.ts), the look-parity switches (`look: { meter,
   * diffuseEnergy }`, ./lightingLook.ts), the game's LOD switch distances (`gameLod`: scale, 0 = the builder's
   * heuristic; `gameLodOrtho`: extra scale in the ortho overhead / minimap; map/culling.ts), the GI volumes' world-box test (`giBounds`, lightingShader.ts), the overhead's
   * near-plane floor cut (`overheadNearCut`, tactical/index.ts), the per-frame allocation switches (`snapshotPool`,
   * `frameScratch`, `snapshotPoison`: ./allocFlags.ts, unit 104), the chunk pre-pass through a few batch meshes
   * (`prepassBatch`, map/depthBatch.ts), per-side variants of transparent double-sided materials (`sideVariants`,
   * ./EngineSideVariants.ts), device models merged per material (`deviceMerge`, characters/deviceMerge.ts), the
   * rappel poses, ropes and first-person eye (`rappel`, characters/rappelState.ts, unit 127), animated operators
   * at every quality preset (`charTiers`, characters/pose.ts, unit 136), the loops shaped by game parameters
   * (`soundRtpc`, audio/loopRtpc.ts, unit 131), clones of lit materials lit too (`litClones`,
   * ./lightingShader.ts, unit 151); `reset`

   * restores all. Returns the resulting state.
   */
  experiment(o: Record<string, unknown>): Record<string, unknown> {
    noteExperiment(o); // unit 124: the report lists switches set since the last reset
    const q = qualityOf(this.ctx.settings);
    experimentEpoch.value++;
    const cpu = cpuSwitches(o); // unit 106: lightUniformCache, cullGrid, scanEvents (./EngineCpuSwitches.ts)
    const chunkMultiDraw = chunkSubmitSwitch(o); // unit 116 (./map/chunkSubmit.ts)
    const ovh = overheadSwitches(o); // unit 118: capMerge, overheadPrepass (tactical/overheadFlags.ts)
    const lightCost = lightCostSwitches(o); // unit 119: lightCost, giGammaSkip, skyLate (./lightingCostSwitches.ts)
    const round111 = roundSwitches(o); // unit 111: outlineShare, roundViewKeep (./EngineRoundSwitches.ts)
    if (o.reset) {
      // the steps first: they restore what they replaced (pre-pass, minimap interval) before the defaults below
      this.adaptive.simulate = null;
      this.adaptive.reset();
      Object.assign(adaptiveTuning, ADAPTIVE_TUNING);
      setQualityLadder(null);
      this.adaptive.setEnabled(!!this.ctx.settings.render?.dynamicResolution);
      this.post.configure(q.post);
      this.post.setRenderScale(1);
      Object.assign(minimapTuning, MINIMAP_TUNING);
      minimapTuning.interval = q.minimapInterval ?? MINIMAP_TUNING.interval; // the preset's (unit 107)
      this.minimapOverride = false;
      this.variantsOn = true;
      this.gate.enabled = true;
      // the map worker and the pre-pass batch: this machine's defaults (off on memory-tight PCs, ./memoryDefaults.ts)
      unpinMemorySwitches();
      Object.assign(mapLoadTuning, MAP_LOAD_TUNING, { worker: memoryDefaults.current.mapWorker });
      Object.assign(lodTuning, LOD_TUNING);
      lightingUniforms.r6GiBounds.value = 0;
      setGiLoop(GI_LOOP_DEFAULT);
      setLitClones(LIT_CLONES_DEFAULT); // unit 151
      setFoliagePrepass(FOLIAGE_PREPASS_DEFAULT);
      setPrepassBatch(memoryDefaults.current.prepassBatch);
      sideVariantFlags.on = true;
      shadowCacheFlags.on = true; // unit 112
      setDeviceMerge(true);
      this.clipUseOn = true;
      this.auxOn = true;
      this.auxViewOn = true;
      this.raycastMemoOn = true;
      this.vmGateOn = true;
      this.programKeep.setEnabled(true);
      postFlags.noClip = true;
      warmFlags.decals = true;
      warmFlags.gadgets = true;
      warmFlags.equipment = true;
      warmFlags.equipmentClip = true;
      setEquipmentCaps(null);
      warmFlags.scene = true;
      warmFlags.midround = true;
      if (this.savedShader) setLightingShaderConfig(this.savedShader);
      this.savedShader = null;
      vmPass.ownNear = true;
      vmWarmFlags.on = true;
      fpItemFlags.items = true;
      fpRecoilFlags.on = true;
      charCullFlags.on = true;
      charLodFlags.on = true;
      charLodFlags.px = [...CHAR_LOD_PX];
      resetCharCpuFlags();
      resetRappelFlags(); // unit 127
      resetAnimBuildFlags(); // unit 145
      resetCharTierFlags(); // unit 136
      setWasmKernels({ reset: true }); // unit 122
      outlineFlags.merge = true;
      programSortFlags.on = true;
      programSortFlags.occluderFirst = false;
      frameReadbackFlags.on = true;
      frameReadbackFlags.query = METER_QUERY_DEFAULT;
      if (bounceFlags.gpuAlbedo !== BOUNCE_GPU_ALBEDO_DEFAULT) {
        bounceFlags.gpuAlbedo = BOUNCE_GPU_ALBEDO_DEFAULT;
        this.lighting.requestRelight();
      }
      cameraPoseFlags.rootOnly = true;
      installChangeOnlyMatrices(true);
      setLookFlags(null);
      this.setRenderWrap(RENDER_WRAP_DEFAULT);
      shadowVariantFlags.on = true;
      compilePaceFlags.on = true;

      setMemoryFlags({ reset: true });
      setAllocFlags({ reset: true });
      applyScrubExperiment({ reset: true });
      applyRebindExperiment({ reset: true });
      applyFollowExperiment({ reset: true });
      applyDeviceViewExperiment({ reset: true }); // units 128, 152
      if (this.ctx.renderer.shadowMap.enabled !== shadowsOn(this.ctx.settings))
        this.lighting.setShadows(shadowsOn(this.ctx.settings) ? q.shadowMapSize : 0);
      o = { env: true };
    }
    const post = o.post as Partial<typeof q.post> | undefined;
    if (post) this.post.configure({ ...q.post, ...post });
    if (typeof o.renderWrap === 'boolean') this.setRenderWrap(o.renderWrap); // unit 121
    if (typeof o.keyFix === 'boolean') {
      // unit 121
      shadowVariantFlags.on = o.keyFix;
    }
    if (typeof o.dynres === 'boolean') this.adaptive.setEnabled(o.dynres);
    // Target 60 fps: `{ ladder: [step ids] | null, tuning: {…} }` (./AdaptiveQuality.ts)
    const ad = o.adaptive as
      | { ladder?: string[] | null; tuning?: Partial<typeof ADAPTIVE_TUNING> }
      | undefined;
    if (ad && typeof ad === 'object') {
      if ('ladder' in ad) setQualityLadder(Array.isArray(ad.ladder) ? ad.ladder : null);
      if (ad.tuning) Object.assign(adaptiveTuning, ad.tuning);
      this.adaptive.reset();
    }
    if (typeof o.renderScale === 'number') this.post.setRenderScale(o.renderScale);
    if (typeof o.minimap === 'number') {
      minimapTuning.interval = o.minimap;
      this.minimapOverride = true;
    }
    if (typeof o.nearCut === 'boolean') minimapTuning.nearCut = o.nearCut;
    if (typeof o.overheadNearCut === 'boolean') minimapTuning.overheadNearCut = o.overheadNearCut;
    if (typeof o.minimapTiles === 'boolean') minimapTuning.tiles = o.minimapTiles;
    if (typeof o.minimapIcons === 'boolean') minimapTuning.icons = o.minimapIcons;
    if (typeof o.minimapDraw === 'boolean') minimapTuning.draw = o.minimapDraw;
    if (typeof o.tileAdapt === 'boolean') minimapTuning.tileAdapt = o.tileAdapt;
    if (typeof o.charCull === 'boolean') charCullFlags.on = o.charCull;
    if (typeof o.charLod === 'boolean') charLodFlags.on = o.charLod;
    else if (o.charLod && typeof o.charLod === 'object') {
      const c = o.charLod as { on?: unknown; px?: unknown };
      if (typeof c.on === 'boolean') charLodFlags.on = c.on;
      if (Array.isArray(c.px) && c.px.every((x) => typeof x === 'number')) charLodFlags.px = [...c.px];
    }
    if (typeof o.outlineMerge === 'boolean') outlineFlags.merge = o.outlineMerge;
    setWasmKernels(o); // unit 122: wasmKernels (./wasm/index.ts)
    setCharCpuFlags(o); // unit 103: charPoseCull, charAnimRate, boneUploadDirty (characters/poseSkip.ts)
    setRappelFlags(o); // unit 127: rappel (characters/rappelState.ts)
    setAnimBuildFlags(o); // unit 145: animBuildLibrary (characters/roundLoad.ts)
    setCharTierFlags(o); // unit 136: charTiers (characters/pose.ts)
    setLoopRtpcFlags(o); // unit 131: soundRtpc (audio/loopRtpc.ts)
    if (typeof o.programSort === 'boolean') programSortFlags.on = o.programSort;
    if (typeof o.occluderFirst === 'boolean') programSortFlags.occluderFirst = o.occluderFirst;
    if (typeof o.frameReadback === 'boolean') frameReadbackFlags.on = o.frameReadback;
    if (typeof o.meterQuery === 'boolean') frameReadbackFlags.query = o.meterQuery;
    // unit 113: the switch takes effect at the next relight; one is queued when it changes
    const gpuAlbedo = typeof o.bounceGpuAlbedo === 'boolean' ? o.bounceGpuAlbedo : bounceFlags.gpuAlbedo;
    if (gpuAlbedo !== bounceFlags.gpuAlbedo) {
      bounceFlags.gpuAlbedo = gpuAlbedo;
      this.lighting.requestRelight();
    }
    if (typeof o.cameraRootOnly === 'boolean') cameraPoseFlags.rootOnly = o.cameraRootOnly;
    if (typeof o.clipUse === 'boolean') {
      this.clipUseOn = o.clipUse;
      if (!o.clipUse) minimapTuning.clipNext = false;
    }
    if (typeof o.variants === 'boolean') this.variantsOn = o.variants;
    if (typeof o.programGate === 'boolean') this.gate.enabled = o.programGate;
    if (typeof o.compilePace === 'boolean') compilePaceFlags.on = o.compilePace;
    if (o.mapLoad && typeof o.mapLoad === 'object') {
      Object.assign(mapLoadTuning, o.mapLoad);
      if ('worker' in o.mapLoad) pinMemorySwitch('mapWorker');
    }
    if (typeof o.gameLod === 'number') lodTuning.game = o.gameLod;
    if (typeof o.gameLodOrtho === 'number') lodTuning.ortho = o.gameLodOrtho;
    if (typeof o.giBounds === 'boolean') lightingUniforms.r6GiBounds.value = o.giBounds ? 1 : 0;
    if (typeof o.giLoop === 'number' || typeof o.giLoop === 'boolean') setGiLoop(Number(o.giLoop));
    // unit 151: clones of lit materials get the lighting hook (./lightingShader.ts `litCloneFlags`)
    if (typeof o.litClones === 'boolean') setLitClones(o.litClones);
    if (typeof o.foliagePrepass === 'boolean') setFoliagePrepass(o.foliagePrepass ? 1 : 0);
    else if (typeof o.foliagePrepass === 'number') setFoliagePrepass(o.foliagePrepass);
    if (typeof o.prepassBatch === 'boolean') {
      setPrepassBatch(o.prepassBatch);
      pinMemorySwitch('prepassBatch');
    }
    if (typeof o.sideVariants === 'boolean') sideVariantFlags.on = o.sideVariants;
    if (typeof o.shadowCache === 'boolean') shadowCacheFlags.on = o.shadowCache; // unit 112 (./shadowCache.ts)
    if (typeof o.deviceMerge === 'boolean') setDeviceMerge(o.deviceMerge);
    if (typeof o.aux === 'boolean') this.auxOn = o.aux;
    if (typeof o.auxView === 'boolean') this.auxViewOn = o.auxView;
    if (typeof o.raycastMemo === 'boolean') this.raycastMemoOn = o.raycastMemo;
    if (typeof o.vmGate === 'boolean') this.vmGateOn = o.vmGate;
    if (typeof o.programKeep === 'boolean') this.programKeep.setEnabled(o.programKeep);
    if (typeof o.postNoClip === 'boolean') postFlags.noClip = o.postNoClip;
    if (typeof o.decalWarm === 'boolean') warmFlags.decals = o.decalWarm;
    if (typeof o.gadgetWarm === 'boolean') warmFlags.gadgets = o.gadgetWarm;
    if (typeof o.equipmentWarm === 'boolean') warmFlags.equipment = o.equipmentWarm;
    if (typeof o.equipmentClip === 'boolean') warmFlags.equipmentClip = o.equipmentClip;
    if (o.equipmentCaps !== undefined) setEquipmentCaps(o.equipmentCaps);
    if (typeof o.sceneWarm === 'boolean') warmFlags.scene = o.sceneWarm;
    if (typeof o.midroundWarm === 'boolean') warmFlags.midround = o.midroundWarm;
    if (typeof o.env === 'boolean') {
      const sc = this.ctx.scene;
      if (!o.env && this.savedEnv === undefined) {
        this.savedEnv = sc.environment;
        sc.environment = null;
      } else if (o.env && this.savedEnv !== undefined) {
        sc.environment = this.savedEnv;
        this.savedEnv = undefined;
      }
    }
    const ls = o.lighting as { gi?: 0 | 1 | 2; lights?: number } | undefined;
    if (ls) {
      this.savedShader ??= { ...lightingShaderConfig() };
      setLightingShaderConfig({ ...lightingShaderConfig(), ...ls });
    }
    if (typeof o.shadows === 'boolean') this.lighting.setShadows(o.shadows ? q.shadowMapSize : 0);
    if (typeof o.vmNear === 'boolean') vmPass.ownNear = o.vmNear;
    if (typeof o.vmWarm === 'boolean') vmWarmFlags.on = o.vmWarm;
    if (typeof o.fpItems === 'boolean') fpItemFlags.items = o.fpItems;
    if (typeof o.fpRecoil === 'boolean') fpRecoilFlags.on = o.fpRecoil;
    const look = setLookFlags((o.look as Record<string, unknown> | undefined) ?? {});

    if (o.memory) setMemoryFlags(o.memory as Parameters<typeof setMemoryFlags>[0]);
    const alloc = setAllocFlags(o);
    applyScrubExperiment(o);
    applyRebindExperiment(o);
    applyFollowExperiment(o); // unit 115: tilePace, tileRescale, tileRegions, vmCache (./followSwitches.ts)
    applyPacingExperiment(o); // unit 133: tileSettle, clipUseAuto (./pacingFlags.ts)
    applyStaleExperiment(o); // unit 149: tileMotion, tileBounds, tileSplit (../tactical/minimapStaleFlags.ts)
    // unit 128: the device POV model (lens offsets, Black Eye / gadget camera gimbal); false = unit 25's.
    // Unit 152: droneLookYaw, deviceLens, deviceHeads (../camera/deviceView.ts)
    applyDeviceViewExperiment(o);
    if (typeof o.changeOnlyMatrices === 'boolean') {
      installChangeOnlyMatrices(o.changeOnlyMatrices);
      this.ctx.scene.updateMatrixWorld(true);
    }
    return {
      post: this.post.stats(),
      dynres: this.adaptive.stats(),
      minimap: { ...minimapTuning, clipUse: this.clipUseOn },
      pacing: pacingExperimentState(),
      stale: staleExperimentState(),
      variants: this.variantsOn,
      programGate: this.gate.enabled,
      compilePace: compilePaceFlags.on,
      mapLoad: { ...mapLoadTuning },
      memoryDefaults: { ...memoryDefaults.current, facts: { ...memoryDefaults.facts } },
      gameLod: lodTuning.game,
      gameLodOrtho: lodTuning.ortho,
      giBounds: lightingUniforms.r6GiBounds.value > 0.5,
      giLoop: giShaderFlags.loop,
      litClones: litCloneFlags.on,
      litCloneCopies: litCloneCount(),
      foliagePrepass: { mode: foliagePrepassFlags.mode, meshes: prepassCount() },
      prepassBatch: { on: prepassBatchFlags.on, ...depthBatchStats() },
      chunkMultiDraw,
      sideVariants: sideVariantFlags.on,
      shadowCache: {
        on: shadowCacheFlags.on,
        ...this.lighting.shadowCache.stats,
        ...this.lighting.shadowStats,
      },
      deviceMerge: { on: deviceDrawFlags.merge, ...deviceMergeStats() },
      aux: this.auxOn,
      auxView: this.auxViewOn,
      raycastMemo: this.raycastMemoOn,
      vmGate: this.vmGateOn,
      programKeep: this.programKeep.enabled,
      postNoClip: postFlags.noClip,
      decalWarm: warmFlags.decals,
      gadgetWarm: warmFlags.gadgets,
      equipmentWarm: warmFlags.equipment,
      equipmentClip: warmFlags.equipmentClip,
      equipmentCaps: { ...equipmentCaps },
      sceneWarm: warmFlags.scene,
      midroundWarm: warmFlags.midround,
      env: !!this.ctx.scene.environment,
      lighting: lightingShaderConfig(),
      shadows: this.ctx.renderer.shadowMap.enabled,
      vmNear: vmPass.ownNear,
      vmWarm: vmWarmFlags.on,
      fpItems: fpItemFlags.items,
      fpRecoil: fpRecoilFlags.on,
      charCull: charCullFlags.on,
      charLod: { on: charLodFlags.on, px: [...charLodFlags.px] },
      ...charCpuState(),
      ...rappelFlagState(),
      ...animBuildFlagState(),
      ...charTierFlagState(),
      ...loopRtpcFlagState(),
      wasmKernels: wasmKernelState(),
      outlineMerge: outlineFlags.merge,
      programSort: programSortFlags.on,
      occluderFirst: programSortFlags.occluderFirst,
      frameReadback: frameReadbackFlags.on,
      meterQuery: frameReadbackFlags.query,
      bounceGpuAlbedo: bounceFlags.gpuAlbedo,
      cameraRootOnly: cameraPoseFlags.rootOnly,
      changeOnlyMatrices: changeOnlyMatricesInstalled(),
      look,
      snapshotPool: alloc.snapshotPool,
      frameScratch: alloc.frameScratch,
      snapshotPoison: alloc.snapshotPoison,
      renderWrap: renderWrapFlags.wrap,
      keyFix: {
        on: shadowVariantFlags.on,
        shadowKinds: { ...this.shadowKinds.stats },
      },
      leanCanvas: !this.post.canvasDepth,

      memory: { ...memoryFlags },
      ...cpu,
      ...ovh,
      ...lightCost,
      ...round111,
      ...scrubExperimentState(),
      ...rebindExperimentState(),
      ...followExperimentState(),
      ...deviceViewExperimentState(),
    };
  }

  /** Unit 121 (`renderWrap`, ./renderWrapFlags.ts): the cheaper render-wrapper paths on or off. */
  private setRenderWrap(on: boolean): void {
    renderWrapFlags.wrap = on;
    this.post.singleClear = on;
    this.clipWarm.memo = on;
  }

  stats(): EngineStatsExt {
    const cam = this.ctx.activeCamera;
    const r = this.ctx.renderer;
    const info = r.info.render;
    const root = this.ctx.map?.root;
    const ud = (root?.userData ?? {}) as Record<string, unknown>;
    const now = performance.now();
    const f = this.fpsAcc;
    return {
      cameraMode: this.ctx.cameraMode,
      drawCalls: info.calls,
      triangles: info.triangles,
      fps: f.fps,
      fpsAvg: (f.total * 1000) / Math.max(1, now - f.start),
      frames: f.total,
      frameMs: this.frameMs,
      mapLoaded: !!this.ctx.map,
      camera: {
        position: cam.position.toArray() as [number, number, number],
        quaternion: cam.quaternion.toArray() as [number, number, number, number],
      },
      dpr: this.ctx.size.dpr,
      size: { width: this.ctx.size.width, height: this.ctx.size.height },
      contextLost: this.contextLost,
      contextRestores: this.contextRestores,
      programs: r.info.programs?.length ?? 0,
      geometries: r.info.memory.geometries,
      textures: r.info.memory.textures,
      quality: this.ctx.settings.render?.quality ?? 'high',
      shadows: r.shadowMap.enabled,
      map: ud.stats,
      cull: (ud.culler as { stats?: unknown } | undefined)?.stats,
      raycastReady: (ud.raycaster as { ready?: boolean } | undefined)?.ready,
      ghost: !!this.ctx.scene.userData.ghost,
      lighting: this.lighting.stats(),
      post: this.post.stats(),
      variants: { ...this.variants.stats },
      sideVariants: { ...this.sides.stats },
      aux: { ...this.aux.stats },
      clipWarm: { ...this.clipWarm.stats },
      programGate: { ...this.gate.stats, enabled: this.gate.enabled, pending: this.gate.pending },
      programKeep: { ...this.programKeep.stats, enabled: this.programKeep.enabled },
      listeners: this.listenerCounts(),
    };
  }

  /** e2e: replaces the overlay's measured numbers (`engine.perf({ simulate })`). */
  private perfSim: Partial<PerfWindowSummary & { displayHz: number | null }> | null = null;

  /**
   * The performance overlay's numbers (unit 102): fps and frame / CPU / GPU ms over the last 2 s, the last
   * frame's draws and triangles, the 3D render scale and the Target 60 fps steps. Cheap; meant for a few calls
   * a second. Frames are measured only while something watches (`watchPerf`) or Target 60 fps is on.
   */
  perf(): PerfSummary {
    const w = { ...this.adaptive.window.summary(performance.now()), ...this.perfSim };
    const info = this.ctx.renderer.info.render;
    const a = this.adaptive;
    return {
      ...w,
      draws: info.calls,
      triangles: info.triangles,
      renderScale: this.post.enabled ? this.post.renderScale : 1,
      timer: a.timerAvailable,
      target: a.enabled,
      bound: a.currentBound,
      steps: [...a.engaged],
      // a simulation (e2e) gives its own display rate, or none
      displayHz: this.perfSim ? (this.perfSim.displayHz ?? null) : a.refresh.hz,
    };
  }

  /** Material × kind combinations whose programs the gate is waiting for (the loading screen waits for 0). */
  pendingPrograms(): number {
    return this.gate.pending;
  }

  /**
   * Unit 94: compile every program the scene can draw and upload its textures (EngineSceneWarm.ts), counted
   * as the `scene` warm-up (./warmups.ts) the loading screen waits for. Asked by the scene gate once the map,
   * its lighting and the operators are in; a call while a sweep runs sweeps once more after it.
   */
  warmScene(): Promise<void> {
    if (!warmFlags.scene || !this.gate.enabled || this.contextLost) {
      // no sweep this load: the clipped programs queued for it go as `later`
      this.sceneWarm.release();
      return Promise.resolve();
    }
    return this.sceneWarm.sweep();
  }

  /** Reset the fps window (e2e measures a clean interval). */
  resetFps(): void {
    const now = performance.now();
    Object.assign(this.fpsAcc, { frames: 0, since: now, total: 0, start: now });
  }

  /** The GL context is lost and not restored (a kept engine in this state is rebuilt: ./EngineHost.ts). */
  isContextLost(): boolean {
    return this.contextLost;
  }

  /** Listeners per engine event (e2e: nothing leaks across opens). */
  listenerCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [k, list] of this.listeners) out[k] = list.length; // copy-on-write arrays (unit 104)
    return out;
  }

  /**
   * Unit 99: no viewport shows the engine (the player closed; ./EngineHost.ts keeps it for the next open). The
   * loop stops (no rAF), the resize observer lets go of the old container, the camera controller deactivates
   * (it re-activates in the next container: the overhead's floor list mounts there), the test camera and the
   * loading hold are cleared, and systems with a `suspend` hook stop their own timers (audio). The scene, the
   * map, the programs and the loaded operators stay.
   */
  suspend(): void {
    if (this.disposed || this.suspended) return;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.resizeObs.disconnect();
    this.override = null;
    this.loadingHold = false;
    try {
      this.activeController?.deactivate?.(this.ctx);
    } catch (e) {
      console.error('[engine] camera deactivate', e);
    }
    this.activeController = null;
    for (const a of this.activeSystems) {
      try {
        a.sys.suspend?.(this.ctx);
      } catch (e) {
        console.error(`[engine] suspend ${a.sys.id}`, e);
      }
    }
    this.suspended = true;
    readyMarked = false;
    markReady('engine', false);
  }

  /** Unit 99: show the kept engine again, in the container its canvas was moved to. */
  resume(): void {
    if (this.disposed || !this.suspended) return;
    this.suspended = false;
    const c = this.ctx.canvas;
    this.resizeObs.observe(c.parentElement ?? c);
    this.resize();
    this.watchDpr();
    for (const a of this.activeSystems) {
      try {
        a.sys.resume?.(this.ctx);
      } catch (e) {
        console.error(`[engine] resume ${a.sys.id}`, e);
      }
    }
    this.setCameraMode(this.ctx.cameraMode, true);
    this.lastWall = performance.now();
    this.resetFps();
    this.raf = requestAnimationFrame(this.frame);
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    // module state the steps changed (pre-pass, minimap interval, draw distance) goes back for the next engine
    this.adaptive.setEnabled(false);
    this.adaptive.reset();
    this.resizeObs.disconnect();
    this.unwatchDpr();
    for (const u of this.unsubs) u();
    this.sceneWarm.dispose();
    this.activeController?.deactivate?.(this.ctx);
    for (const a of this.activeSystems) this.teardown(a);
    this.activeSystems = [];
    this.listeners.clear();
    this.variants.dispose();
    this.aux.dispose();
    this.lighting.dispose();
    this.post.dispose();
    this.adaptive.dispose();
    this.programKeep.dispose();
    this.linearKey?.dispose();
    this.shadowWarm.dispose();
    setLightingRig(this.ctx.scene, null);
    this.ctx.renderer.dispose();
    // unit 146: objects that outlive the engine (module-level materials, cached textures) no longer hold it
    if (memoryFlags.releaseRendererListeners) this.disposeLedger.release();
    readyMarked = false;
    markReady('engine', false);
  }
}

let readyMarked = false;

/**
 * Draws of the last render of `scene` (the main view: other views of it render earlier in the frame) per
 * subtree: the two top-most names under the world / scene (profiling).
 */
function drawHistogram(renderer: THREE.WebGLRenderer, scene: THREE.Scene): string[] {
  const list = renderer.renderLists.get(scene, 0) as unknown as Record<
    'opaque' | 'transmissive' | 'transparent',
    { object: THREE.Object3D; geometry: THREE.BufferGeometry; material: THREE.Material }[]
  >;
  const groups = new Map<string, { n: number; objects: Set<THREE.Object3D>; pairs: Set<string> }>();
  for (const i of [...list.opaque, ...list.transmissive, ...list.transparent]) {
    const parts: THREE.Object3D[] = [];
    for (let c: THREE.Object3D | null = i.object; c?.parent; c = c.parent) {
      parts.unshift(c);
      if (c.parent.name === 'world' || c.parent.type === 'Scene') break;
    }
    // the devices layer one level deeper (device kinds, barricades)
    const depth = parts[1]?.name === 'devices' ? 3 : 2;
    const k = parts
      .slice(0, depth)
      .map((o) => o.name || o.type)
      .join('/');
    let g = groups.get(k);
    if (!g) {
      g = { n: 0, objects: new Set(), pairs: new Set() };
      groups.set(k, g);
    }
    g.n++;
    // the object under the group (a device, a pawn) and the geometry × material pairs: instancing potential
    if (parts[depth]) g.objects.add(parts[depth]);
    g.pairs.add(`${i.geometry.id}:${i.material.id}`);
  }
  return [...groups.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 16)
    .map(([k, g]) => `${g.n} ${k} (${g.objects.size} obj, ${g.pairs.size} geo×mat)`);
}

/** Objects per subtree (scene and world children): all, with matrixAutoUpdate, and meshes. */
function sceneStats(scene: THREE.Scene): Record<string, { objects: number; auto: number; meshes: number }> {
  const out: Record<string, { objects: number; auto: number; meshes: number }> = {};
  const count = (label: string, root: THREE.Object3D) => {
    const row = { objects: 0, auto: 0, meshes: 0 };
    root.traverse((o) => {
      row.objects++;
      if (o.matrixAutoUpdate) row.auto++;
      if ((o as THREE.Mesh).isMesh) row.meshes++;
    });
    out[label] = row;
  };
  count('scene', scene);
  for (const c of scene.children) {
    if (c.name === 'world') for (const w of c.children) count(`world/${w.name || w.type}#${w.id}`, w);
    else count(`${c.name || c.type}#${c.id}`, c);
  }
  return out;
}

/** Count `updateMatrixWorld` (by object type and whether it multiplied) and `multiplyMatrices` (by caller). */
async function matrixCalls(frames: number) {
  const o3 = THREE.Object3D.prototype;
  const m4 = THREE.Matrix4.prototype;
  const umw = o3.updateMatrixWorld;
  const mm = m4.multiplyMatrices;
  const worlds = new Map<string, number>();
  const callers = new Map<string, number>();
  let mmCalls = 0;
  o3.updateMatrixWorld = function (this: THREE.Object3D, force?: boolean) {
    const k = `${this.type}${force || this.matrixWorldNeedsUpdate || this.matrixAutoUpdate ? '' : ' (clean)'}${force ? ' forced' : ''}`;
    worlds.set(k, (worlds.get(k) ?? 0) + 1);
    return umw.call(this, force);
  };
  m4.multiplyMatrices = function (this: THREE.Matrix4, a: THREE.Matrix4, b: THREE.Matrix4) {
    mmCalls++;
    if (mmCalls % 97 === 0) {
      const st = (new Error().stack ?? '')
        .split('\n')
        .slice(2, 4)
        .map((l) => l.trim().replace(/\(.*\/assets\//, '('))
        .join(' < ');
      callers.set(st, (callers.get(st) ?? 0) + 97);
    }
    return mm.call(this, a, b);
  };
  try {
    for (let i = 0; i < frames; i++) await new Promise((r) => requestAnimationFrame(r));
  } finally {
    o3.updateMatrixWorld = umw;
    m4.multiplyMatrices = mm;
  }
  const top = (m: Map<string, number>) =>
    [...m.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([k, v]) => `${Math.round(v / frames)} ${k}`);
  return {
    frames,
    multiplyPerFrame: Math.round(mmCalls / frames),
    worlds: top(worlds),
    callers: top(callers),
  };
}
