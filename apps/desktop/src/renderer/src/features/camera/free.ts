/**
 * Free cam ("smoother free cam", Y11S1):
 *   W/A/S/D move along the view, X up / Z or Ctrl down, Shift ×4, Alt or the held move-slow key ×0.25 (the
 *   game's remappable "move slow", Y11S1; `settings.camera.freeCamSlowKey`, default CapsLock), mouse wheel
 *   scales the base speed (`settings.camera.freeCamSpeed`, ×0.1…×16), right-drag = mouse look with pointer
 *   lock, left-drag = mouse look without lock. Sensitivity and invert-Y come from `settings.camera`. Velocity and look are
 *   critically damped (wall-clock dt), so it works while paused.
 *
 * Space stays the frozen `playback.toggle` hotkey and Q/E switch players, so neither flies. Ctrl and Alt
 * are free since unit 147 removed Electron's default application menu (main/index.ts); while the free cam
 * is active, the browser defaults of the flight keys with Ctrl/Alt held (Ctrl+A select all, Alt alone) are
 * suppressed, and the keymap drops a modifier as soon as any event reports it up, so neither sticks.
 */
import {
  DEFAULT_FREE_CAM_SLOW_KEY,
  freeCamSlowKeyAllowed,
  lerpAngle,
  type Quat,
  quatFromYawPitch,
  quatRotate,
  type Vec3,
  type ViewState,
  yawPitchFromQuat,
} from '@r6/shared';
import { isKeyDown, isTextTarget, syncModifiers } from '../../input/keymap';
import type { EngineContext } from '../engine/context';
import type { ResettableController } from './controllers';
import { expSmoothing } from './curves';
import { followedPawnView } from './follow';
import { zoomToFov } from './fov';
import type { CameraRig, Pose } from './rig';

export const FREE_CAM = {
  /** rad per pixel at sensitivity 1. */
  lookPerPixel: 0.0025,
  pitchLimit: 1.55,
  lookTau: 0.03,
  moveTau: 0.08,
  fast: 4,
  slow: 0.25,
  wheelStep: 1.15,
  minMul: 0.1,
  maxMul: 16,
};

export interface FreeCamState {
  init: boolean;
  pos: Vec3;
  yaw: number;
  pitch: number;
  /** Look targets (mouse input lands here; yaw/pitch chase them). */
  yawT: number;
  pitchT: number;
  vel: Vec3;
  /** Wheel speed multiplier. */
  speedMul: number;
}

export function newFreeCamState(): FreeCamState {
  return {
    init: false,
    pos: [0, 0, 10],
    yaw: 0,
    pitch: -0.3,
    yawT: 0,
    pitchT: -0.3,
    vel: [0, 0, 0],
    speedMul: 1,
  };
}

export function seedFree(s: FreeCamState, pose: Pick<Pose, 'eye' | 'q'>): void {
  const yp = yawPitchFromQuat(pose.q);
  s.pos = [...pose.eye];
  s.yaw = s.yawT = yp.yaw;
  s.pitch = s.pitchT = Math.max(-FREE_CAM.pitchLimit, Math.min(FREE_CAM.pitchLimit, yp.pitch));
  s.vel = [0, 0, 0];
  s.init = true;
}

/** Apply a mouse delta (pixels) to the look targets. */
export function freeLook(
  s: FreeCamState,
  dx: number,
  dy: number,
  sensitivity: number,
  invertY: boolean,
): void {
  const k = FREE_CAM.lookPerPixel * (sensitivity > 0 ? sensitivity : 1);
  s.yawT -= dx * k;
  s.pitchT -= dy * k * (invertY ? -1 : 1);
  s.pitchT = Math.max(-FREE_CAM.pitchLimit, Math.min(FREE_CAM.pitchLimit, s.pitchT));
}

export function freeWheel(s: FreeCamState, deltaY: number): void {
  if (!deltaY) return;
  const m = s.speedMul * (deltaY < 0 ? FREE_CAM.wheelStep : 1 / FREE_CAM.wheelStep);
  s.speedMul = Math.max(FREE_CAM.minMul, Math.min(FREE_CAM.maxMul, m));
}

export interface FreeInput {
  forward: number;
  right: number;
  up: number;
  fast: boolean;
  slow: boolean;
}

/** Key codes the free cam reads (`readFreeKeys`). */
export const FREE_KEYS = {
  forward: ['KeyW'],
  back: ['KeyS'],
  left: ['KeyA'],
  right: ['KeyD'],
  up: ['KeyX'],
  down: ['KeyZ', 'ControlLeft', 'ControlRight'],
  fast: ['ShiftLeft', 'ShiftRight'],
  slow: ['AltLeft', 'AltRight'],
} as const;

const FLIGHT_CODES: ReadonlySet<string> = new Set(Object.values(FREE_KEYS).flat());

/**
 * Held free-cam keys; `slowKey` is `settings.camera.freeCamSlowKey` (invalid → the default), which slows
 * the flight like Alt does.
 */
export function readFreeKeys(slowKey?: string): FreeInput {
  const k = (codes: readonly string[]) => codes.some(isKeyDown);
  const K = FREE_KEYS;
  const slowCode = freeCamSlowKeyAllowed(slowKey) ? slowKey : DEFAULT_FREE_CAM_SLOW_KEY;
  return {
    forward: (k(K.forward) ? 1 : 0) - (k(K.back) ? 1 : 0),
    right: (k(K.right) ? 1 : 0) - (k(K.left) ? 1 : 0),
    up: (k(K.up) ? 1 : 0) - (k(K.down) ? 1 : 0),
    fast: k(K.fast),
    slow: k(K.slow) || isKeyDown(slowCode),
  };
}

const MODIFIER_FLIGHT_CODES: ReadonlySet<string> = new Set([
  ...FREE_KEYS.slow,
  'ControlLeft',
  'ControlRight',
]);

/**
 * Whether a key event's browser default has to be suppressed while the free cam flies: Ctrl and Alt
 * themselves (down and up: on Windows a lone Alt keyup enters menu mode, and the modifier flag is already
 * clear on its own keyup) and the flight keys pressed with Ctrl or Alt (Ctrl+A select all). Meta chords and
 * keys outside the flight set (Alt+F4, Ctrl+C) keep their defaults.
 */
export function suppressFlightDefault(
  e: Pick<KeyboardEvent, 'code' | 'ctrlKey' | 'altKey' | 'metaKey'>,
): boolean {
  if (e.metaKey) return false;
  if (MODIFIER_FLIGHT_CODES.has(e.code)) return true;
  return (e.ctrlKey || e.altKey) && FLIGHT_CODES.has(e.code);
}

/** Integrate one free-cam step; returns the orientation. */
export function stepFree(s: FreeCamState, input: FreeInput, baseSpeed: number, dt: number): Quat {
  const c = FREE_CAM;
  const kl = expSmoothing(dt, c.lookTau);
  s.yaw = lerpAngle(s.yaw, s.yawT, kl);
  s.pitch += (s.pitchT - s.pitch) * kl;
  const q = quatFromYawPitch(s.yaw, s.pitch);
  const f = quatRotate(q, [0, 1, 0]);
  const r: Vec3 = [Math.cos(s.yaw), Math.sin(s.yaw), 0];
  const speed = baseSpeed * s.speedMul * (input.fast ? c.fast : 1) * (input.slow ? c.slow : 1);
  const wish: Vec3 = [
    (f[0] * input.forward + r[0] * input.right) * speed,
    (f[1] * input.forward + r[1] * input.right) * speed,
    (f[2] * input.forward + input.up) * speed,
  ];
  const km = expSmoothing(dt, c.moveTau);
  for (let i = 0; i < 3; i++) {
    s.vel[i] += (wish[i] - s.vel[i]) * km;
    if (Math.abs(s.vel[i]) < 1e-4 && wish[i] === 0) s.vel[i] = 0;
    s.pos[i] += s.vel[i] * dt;
  }
  return q;
}

/** Pointer / wheel input on the engine canvas, active only in free mode. */
function attachInput(ctx: EngineContext, s: FreeCamState): () => void {
  const el = ctx.canvas;
  let dragging = false;
  let lastX = 0;
  let lastY = 0;
  const locked = () => typeof document !== 'undefined' && document.pointerLockElement === el;
  const down = (e: PointerEvent) => {
    if (ctx.cameraMode !== 'free' || (e.button !== 0 && e.button !== 2)) return;
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    try {
      el.setPointerCapture(e.pointerId);
    } catch {
      /* synthetic events */
    }
    if (e.button === 2 && typeof el.requestPointerLock === 'function') {
      try {
        const r = el.requestPointerLock() as unknown;
        if (r && typeof (r as Promise<void>).catch === 'function')
          (r as Promise<void>).catch(() => undefined);
      } catch {
        /* pointer lock unavailable: plain drag */
      }
    }
  };
  const move = (e: PointerEvent) => {
    // no button held: the drag ended where this canvas could not see it (unit 99: it left the page)
    if (dragging && (e.buttons & 3) === 0 && !locked()) dragging = false;
    if (!dragging || ctx.cameraMode !== 'free') return;
    const dx = locked() ? e.movementX : e.clientX - lastX;
    const dy = locked() ? e.movementY : e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    freeLook(s, dx, dy, ctx.settings.camera.mouseSensitivity, ctx.settings.camera.invertY);
  };
  const up = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    try {
      if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    if (locked()) document.exitPointerLock();
  };
  const wheel = (e: WheelEvent) => {
    if (ctx.cameraMode !== 'free') return;
    e.preventDefault();
    freeWheel(s, e.deltaY);
  };
  const menu = (e: Event) => e.preventDefault();
  const key = (e: KeyboardEvent) => {
    if (ctx.cameraMode !== 'free' || isTextTarget(e.target)) return;
    if (suppressFlightDefault(e)) e.preventDefault();
  };
  // pointer events carry the live modifier state too: a Ctrl/Alt released outside the page stops flying
  const mods = (e: PointerEvent) => syncModifiers(e);
  const win = typeof window !== 'undefined' ? window : null;
  win?.addEventListener('keydown', key);
  win?.addEventListener('keyup', key);
  win?.addEventListener('pointerdown', mods, true);
  win?.addEventListener('pointermove', mods, true);
  el.addEventListener('pointerdown', down);
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  el.addEventListener('wheel', wheel, { passive: false });
  el.addEventListener('contextmenu', menu);
  return () => {
    el.removeEventListener('pointerdown', down);
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('pointercancel', up);
    el.removeEventListener('wheel', wheel);
    el.removeEventListener('contextmenu', menu);
    win?.removeEventListener('keydown', key);
    win?.removeEventListener('keyup', key);
    win?.removeEventListener('pointerdown', mods, true);
    win?.removeEventListener('pointermove', mods, true);
    if (locked()) document.exitPointerLock();
  };
}

/** Start pose when there is nothing to continue from: behind and above the followed player. */
function seedBehind(ctx: EngineContext, s: FreeCamState): boolean {
  const v = followedPawnView(ctx);
  if (!v) return false;
  const { yaw } = yawPitchFromQuat(v.q);
  const f: Vec3 = [-Math.sin(yaw), Math.cos(yaw), 0];
  const eye: Vec3 = [v.eye[0] - f[0] * 4, v.eye[1] - f[1] * 4, v.eye[2] + 2];
  seedFree(s, { eye, q: quatFromYawPitch(yaw, -0.4) });
  return true;
}

export function createFree(
  rig: CameraRig,
  readKeys: (slowKey?: string) => FreeInput = readFreeKeys,
): ResettableController & { state: FreeCamState; attach(ctx: EngineContext): () => void } {
  const s = newFreeCamState();
  return {
    mode: 'free',
    state: s,
    attach: (ctx) => attachInput(ctx, s),
    activate() {
      // continue from what one of our perspective controllers drew last frame; coming from overhead
      // (or at start-up) seed lazily behind the followed player instead of inside their head
      const from = rig.fresh();
      if (from) seedFree(s, from);
      else s.init = false;
      rig.cut();
    },
    reset(_ctx, reason) {
      s.vel = [0, 0, 0];
      // a seek keeps the free cam where the user put it; a new round (other map) starts over
      if (reason === 'round') s.init = false;
    },
    update(ctx): ViewState | null {
      if (!s.init) seedBehind(ctx, s);
      const q = stepFree(
        s,
        readKeys(ctx.settings.camera.freeCamSlowKey),
        ctx.settings.camera.freeCamSpeed,
        ctx.dt,
      );
      const fov = zoomToFov(ctx.settings.camera.fovDeg, 1);
      const p = rig.apply(ctx, { eye: [...s.pos], q, fovDeg: fov });
      // the followed player's metadata (HUD) with the free-cam pose (audio listener)
      const base = followedPawnView(ctx);
      if (!base) {
        return {
          playerIndex: ctx.followed,
          eye: p.eye,
          q: p.q,
          fovDeg: p.fovDeg,
          mode: 'pawn',
          stance: 0,
          lean: 0,
          zoom: 1,
          alive: true,
        };
      }
      return { ...base, eye: p.eye, q: p.q, fovDeg: p.fovDeg };
    },
  };
}
