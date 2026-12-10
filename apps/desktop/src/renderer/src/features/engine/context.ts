/**
 * Engine contracts (FROZEN; unit 24 owns the implementation behind them).
 *
 * The engine owns one three.js renderer/scene. Features plug in as **systems** (registerSystem) and
 * **camera mode controllers** (ctx.cameraModes.register). World content lives under `ctx.world`, a group
 * in the REPLAY FRAME (metres, Z up; `rotation.x = −π/2`), so features position objects with raw replay
 * coordinates. Use `setReplayPose(obj, pos, q)` / `applyCameraPose(camera, eye, q)` for transforms.
 */
import type {
  CameraMode,
  ListenerPose,
  MapSceneManifest,
  Quat,
  RoundData,
  SceneSnapshot,
  Settings,
  Vec3,
  ViewState,
} from '@r6/shared';
import * as THREE from 'three';
import { cameraPoseFlags } from './matrixUpdates';

/**
 * `ctx.raycast`'s result. The engine reuses one hit object (unit 104): it is valid until the next raycast, so
 * read it right away and copy what must persist (the point included).
 */
export interface RaycastHit {
  distance: number;
  /** Hit point (replay frame). */
  point: Vec3;
  object?: THREE.Object3D;
}

export interface LoadedMap {
  manifest: MapSceneManifest;
  baseUrl: string;
  /** Group (child of ctx.world) holding the map meshes. */
  root: THREE.Group;
}

export interface EngineEvents {
  round: RoundData | null;
  map: LoadedMap | null;
  cameraMode: CameraMode;
  seek: { t: number; from: number };
  resize: { width: number; height: number };
  frame: { t: number; dt: number };
}

export interface CameraModeController {
  mode: CameraMode;
  /** Camera to render with while active (default ctx.camera). */
  getCamera?(ctx: EngineContext): THREE.Camera;
  activate?(ctx: EngineContext, previous: ViewState | null): void;
  deactivate?(ctx: EngineContext): void;
  /** Per frame: position the camera and return the view (used by HUD/audio/aim). */
  update(ctx: EngineContext): ViewState | null;
}

export interface CameraModeRegistry {
  register(controller: CameraModeController): () => void;
  get(mode: CameraMode): CameraModeController | undefined;
  readonly modes: CameraMode[];
}

export interface EngineSystem {
  id: string;
  /** Lower runs first (default 100). Camera controllers run after all systems. */
  order?: number;
  init?(ctx: EngineContext): void | (() => void);
  update?(ctx: EngineContext): void;
  dispose?(ctx: EngineContext): void;
  /**
   * Unit 99: the player closed and the engine is kept for the next open (no frames until `resume`). The
   * `round` event with null came first; stop timers of your own, drop per-session test state.
   */
  suspend?(ctx: EngineContext): void;
  /** Unit 99: the engine shows a viewport again (before the next round's `round` event). */
  resume?(ctx: EngineContext): void;
}

export interface EngineContext {
  readonly canvas: HTMLCanvasElement;
  readonly renderer: THREE.WebGLRenderer;
  readonly scene: THREE.Scene;
  /** Replay-frame root (Z up). */
  readonly world: THREE.Group;
  /** Default perspective camera. */
  readonly camera: THREE.PerspectiveCamera;
  /** Camera used to render this frame. */
  activeCamera: THREE.Camera;
  size: { width: number; height: number; dpr: number };
  round: RoundData | null;
  map: LoadedMap | null;
  /**
   * The replay at `time`. Valid until the next tick: the engine samples into reused objects (unit 104,
   * `ScenePool`), so a system copies what it keeps across frames (positions, rotations, the snapshot itself).
   */
  snapshot: SceneSnapshot | null;
  /** Playback time (s) and frame delta (wall seconds). */
  time: number;
  dt: number;
  playing: boolean;
  speed: number;
  followed: number;
  cameraMode: CameraMode;
  /** View produced by the active camera controller this frame. */
  view: ViewState | null;
  settings: Settings;
  teamColors: [string, string];
  cameraModes: CameraModeRegistry;
  /** Raycast in the replay frame against registered targets (map by default). The hit is reused: see RaycastHit. */
  raycast(origin: Vec3, dir: Vec3, maxDist?: number): RaycastHit | null;
  addRaycastTarget(obj: THREE.Object3D): void;
  removeRaycastTarget(obj: THREE.Object3D): void;
  /** The active camera as the audio listener; one reused object (unit 104), valid until the next call. */
  listenerPose(): ListenerPose;
  on<K extends keyof EngineEvents>(event: K, cb: (payload: EngineEvents[K]) => void): () => void;
  emit<K extends keyof EngineEvents>(event: K, payload: EngineEvents[K]): void;
  /** Floor clip height (replay z) for overhead views; Infinity = none. */
  clipZ: number;
  /**
   * Compile `root`'s programs before its first draw (renderer.compileAsync: main-view and clipped keys, linked
   * in parallel). `clipped: 'later'` resolves once the main-view programs are linked and compiles the clipped
   * ones (overhead view only) in the background, a few at a time while nothing on screen waits for a program.
   * `clipped: 'load'` (unit 94) also resolves once the main-view programs are linked; under the loading screen
   * the clipped ones compile with the scene gate's sweep, before the reveal (EngineSceneWarm.ts), else `later`.
   * Optional (test contexts).
   */
  compilePrograms?(
    root: THREE.Object3D,
    camera: THREE.Camera,
    /** `never`: the main view's key only (objects no clipped view draws: the first-person viewmodel). */
    opts?: { clipped?: 'now' | 'later' | 'load' | 'never' },
  ): Promise<unknown>;
  /**
   * Unit 130: hold the programs of `objects` in the program gate (the main view's key, and the clipped one with
   * `clipped`) as if their compile were in flight: they do not draw, and the gate does not compile them itself,
   * until `compilePrograms` (or `renderer.compileAsync`) of the same programs has linked them. For a system that
   * paces its own compiles. Returns the release: what is still held goes back to the gate. Optional (test
   * contexts).
   */
  holdPrograms?(objects: readonly THREE.Object3D[], clipped: boolean): () => void;
}

// ── frame helpers (replay frame ↔ three) ──

/** Rotation that maps a three camera (looks −Z, up +Y) onto replay view axes (forward +Y, up +Z). */
export const CAMERA_TO_REPLAY = new THREE.Quaternion().setFromAxisAngle(
  new THREE.Vector3(1, 0, 0),
  Math.PI / 2,
);

/** Set an object (child of ctx.world) to a replay-frame position/orientation. */
export function setReplayPose(obj: THREE.Object3D, pos: Readonly<Vec3>, q?: Readonly<Quat>): void {
  obj.position.set(pos[0], pos[1], pos[2]);
  if (q) obj.quaternion.set(q[0], q[1], q[2], q[3]);
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);

/** Place a camera (scene child, three frame) at a replay-frame eye with a replay view quaternion. */
export function applyCameraPose(
  camera: THREE.Camera,
  world: THREE.Object3D,
  eye: Readonly<Vec3>,
  q: Readonly<Quat>,
): void {
  // only the world root's own matrix is needed: `updateMatrixWorld()` walked the whole world (5,500 objects
  // on real Chalet R04, 2–4 % of the frame), which the render does again anyway
  if (cameraPoseFlags.rootOnly) world.updateWorldMatrix(true, false);
  else world.updateMatrixWorld();
  _q.set(q[0], q[1], q[2], q[3]).multiply(CAMERA_TO_REPLAY);
  _p.set(eye[0], eye[1], eye[2]);
  _m.compose(_p, _q, _s).premultiply(world.matrixWorld);
  _m.decompose(camera.position, camera.quaternion, _s.set(1, 1, 1));
  camera.updateMatrixWorld();
}

/** Replay-frame position of a three world-space point. */
export function threePointToReplay(world: THREE.Object3D, p: THREE.Vector3, out: Vec3 = [0, 0, 0]): Vec3 {
  const v = world.worldToLocal(p.clone());
  out[0] = v.x;
  out[1] = v.y;
  out[2] = v.z;
  return out;
}
