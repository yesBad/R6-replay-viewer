/**
 * Engine (SCAFFOLD; unit 24 owns internals): one WebGL2 renderer, scene with a Z-up `world` group,
 * system loop, camera-mode dispatch, raycasts, events, stats for e2e.
 *
 * Per frame: t = playbackClock.getTime() → snapshot = getSceneAt(round, t) → systems.update (by order)
 * → active camera controller.update → render.
 */
import {
  type CameraMode,
  type ListenerPose,
  quatRotate,
  type RoundData,
  type Settings,
  type Vec3,
  WORLD_ROOT_ROTATION_X,
  WORLD_ROOT_SCALE,
} from '@r6/shared';
import * as THREE from 'three';
import { getSettings, useSettingsStore } from '../../data';
import type { EngineStats } from '../../test/r6test';
import { markReady, registerTestHook } from '../../test/r6test';
import { getSceneAt } from '../playback/scene';
import { onSeek, playbackClock, usePlayback } from '../playback/store';
import type {
  CameraModeController,
  CameraModeRegistry,
  EngineContext,
  EngineEvents,
  EngineSystem,
  RaycastHit,
} from './context';
import { getSystems, onSystemsChanged } from './registry';
import { registerAllSystems } from './systems';

type Listener = (payload: never) => void;

export class Engine {
  readonly ctx: EngineContext;
  private raf = 0;
  private disposed = false;
  private lastWall = 0;
  private activeSystems: { sys: EngineSystem; cleanup?: () => void }[] = [];
  private controllers = new Map<CameraMode, CameraModeController>();
  private activeController: CameraModeController | null = null;
  private listeners = new Map<keyof EngineEvents, Set<Listener>>();
  private raycaster = new THREE.Raycaster();
  private targets = new Set<THREE.Object3D>();
  private resizeObs: ResizeObserver;
  private unsubs: (() => void)[] = [];
  private fpsAcc = { frames: 0, since: 0, fps: 0 };

  constructor(canvas: HTMLCanvasElement) {
    registerAllSystems();
    const renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      powerPreference: 'high-performance',
      preserveDrawingBuffer: false,
    });
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0c0f16);
    const world = new THREE.Group();
    world.name = 'world';
    world.rotation.x = WORLD_ROOT_ROTATION_X;
    world.scale.set(WORLD_ROOT_SCALE[0], WORLD_ROOT_SCALE[1], WORLD_ROOT_SCALE[2]);
    scene.add(world);
    // Baseline lighting (unit 24 replaces with Siege-like rig).
    scene.add(new THREE.HemisphereLight(0xdfe8ff, 0x2a2622, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(40, 80, 30);
    scene.add(sun);

    const settings = getSettings();
    const camera = new THREE.PerspectiveCamera(settings.camera.fovDeg, 16 / 9, 0.05, 2000);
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
      raycast: (o, d, m) => this.raycast(o, d, m),
      addRaycastTarget: (obj) => void this.targets.add(obj),
      removeRaycastTarget: (obj) => void this.targets.delete(obj),
      listenerPose: () => this.listenerPose(),
      on: (ev, cb) => this.on(ev, cb),
      emit: (ev, payload) => this.emit(ev, payload),
    };

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(canvas.parentElement ?? canvas);
    this.resize();

    this.unsubs.push(
      usePlayback.subscribe((s, prev) => {
        if (s.round !== prev.round) this.setRound(s.round);
        if (s.cameraMode !== prev.cameraMode) this.setCameraMode(s.cameraMode);
        this.ctx.playing = s.playing;
        this.ctx.speed = s.speed;
        this.ctx.followed = s.followed;
      }),
      useSettingsStore.subscribe((s) => this.applySettings(s.settings)),
      onSeek((t, from) => this.emit('seek', { t, from })),
      onSystemsChanged(() => this.syncSystems()),
      registerTestHook('engine', () => this.stats()),
    );

    this.syncSystems();
    this.setCameraMode(pb.cameraMode, true);
    this.lastWall = performance.now();
    this.raf = requestAnimationFrame(this.frame);
  }

  // ── events ──
  on<K extends keyof EngineEvents>(ev: K, cb: (payload: EngineEvents[K]) => void): () => void {
    let set = this.listeners.get(ev);
    if (!set) {
      set = new Set();
      this.listeners.set(ev, set);
    }
    set.add(cb as Listener);
    return () => set.delete(cb as Listener);
  }

  emit<K extends keyof EngineEvents>(ev: K, payload: EngineEvents[K]): void {
    const set = this.listeners.get(ev);
    if (!set) return;
    for (const cb of [...set]) {
      try {
        (cb as (p: EngineEvents[K]) => void)(payload);
      } catch (e) {
        console.error(`[engine] ${ev} listener`, e);
      }
    }
  }

  // ── state ──
  private setRound(round: RoundData | null) {
    this.ctx.round = round;
    this.ctx.snapshot = null;
    this.emit('round', round);
  }

  private applySettings(s: Settings) {
    this.ctx.settings = s;
    this.ctx.teamColors = s.ui.teamColors;
  }

  private setCameraMode(mode: CameraMode, force = false) {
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
        const r = sys.init?.(this.ctx);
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
    const el = this.ctx.canvas.parentElement ?? this.ctx.canvas;
    const w = Math.max(1, el.clientWidth);
    const h = Math.max(1, el.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.ctx.renderer.setPixelRatio(dpr);
    this.ctx.renderer.setSize(w, h, false);
    this.ctx.size = { width: w, height: h, dpr };
    this.ctx.camera.aspect = w / h;
    this.ctx.camera.updateProjectionMatrix();
    this.emit('resize', { width: w, height: h });
  }

  // ── raycast ──
  private raycast(origin: Vec3, dir: Vec3, maxDist = 500): RaycastHit | null {
    if (!this.targets.size) return null;
    const w = this.ctx.world;
    w.updateMatrixWorld();
    const o = new THREE.Vector3(...origin).applyMatrix4(w.matrixWorld);
    const d = new THREE.Vector3(...dir).transformDirection(w.matrixWorld);
    this.raycaster.set(o, d);
    this.raycaster.far = maxDist;
    const hits = this.raycaster.intersectObjects([...this.targets], true);
    const h = hits[0];
    if (!h) return null;
    const local = w.worldToLocal(h.point.clone());
    return { distance: h.distance, point: [local.x, local.y, local.z], object: h.object };
  }

  private listenerPose(): ListenerPose {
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

  // ── loop ──
  private frame = (now: number) => {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.frame);
    const ctx = this.ctx;
    ctx.dt = Math.min(0.1, (now - this.lastWall) / 1000);
    this.lastWall = now;
    ctx.time = playbackClock.getTime();
    ctx.snapshot = ctx.round ? getSceneAt(ctx.round, ctx.time) : null;
    for (const a of this.activeSystems) {
      try {
        a.sys.update?.(ctx);
      } catch (e) {
        console.error(`[engine] update ${a.sys.id}`, e);
      }
    }
    const c = this.activeController;
    try {
      ctx.view = c ? c.update(ctx) : null;
      ctx.activeCamera = c?.getCamera?.(ctx) ?? ctx.camera;
    } catch (e) {
      console.error('[engine] camera update', e);
    }
    this.emit('frame', { t: ctx.time, dt: ctx.dt });
    ctx.renderer.render(ctx.scene, ctx.activeCamera);
    const f = this.fpsAcc;
    f.frames++;
    if (now - f.since > 1000) {
      f.fps = (f.frames * 1000) / (now - f.since);
      f.frames = 0;
      f.since = now;
    }
    if (!readyMarked) {
      readyMarked = true;
      markReady('engine');
    }
  };

  stats(): EngineStats {
    const cam = this.ctx.activeCamera;
    const info = this.ctx.renderer.info.render;
    return {
      cameraMode: this.ctx.cameraMode,
      drawCalls: info.calls,
      triangles: info.triangles,
      fps: this.fpsAcc.fps,
      mapLoaded: !!this.ctx.map,
      camera: {
        position: cam.position.toArray() as [number, number, number],
        quaternion: cam.quaternion.toArray() as [number, number, number, number],
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    this.resizeObs.disconnect();
    for (const u of this.unsubs) u();
    this.activeController?.deactivate?.(this.ctx);
    for (const a of this.activeSystems) this.teardown(a);
    this.activeSystems = [];
    this.listeners.clear();
    this.ctx.renderer.dispose();
    readyMarked = false;
    markReady('engine', false);
  }
}

let readyMarked = false;
