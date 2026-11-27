/**
 * Camera modes (SCAFFOLD; unit 25 owns): registers controllers for fpv, device, free, follow3p.
 * (overhead belongs to features/tactical.)
 *   fpv      — eye = feet + stance eye height (+ lean offset), orientation = view quaternion, FOV / zoom
 *   device   — viewed drone/camera pose (falls back to fpv)
 *   free     — WASD + Space/Ctrl, right-drag mouse look, Shift fast
 *   follow3p — 3 m behind / 0.6 m right of the followed player's eye, looking along the view
 */
import {
  type Quat,
  quatFromYawPitch,
  quatRotate,
  type Vec3,
  type ViewState,
  yawPitchFromQuat,
} from '@r6/shared';
import { isKeyDown } from '../../input/keymap';
import { markReady } from '../../test/r6test';
import { applyCameraPose, type CameraModeController, type EngineContext } from '../engine/context';
import { registerSystem } from '../engine/registry';

/** Eye height above feet by stance (0 stand, 1 crouch, 2 prone). Unit 03 calibrates these. */
export const EYE_HEIGHT = [1.62, 1.12, 0.36] as const;
export const LEAN_OFFSET = 0.32;

export function eyeHeight(stance: number): number {
  return EYE_HEIGHT[Math.max(0, Math.min(2, Math.round(stance)))] ?? EYE_HEIGHT[0];
}

/** Sample the followed player's view (scaffold ViewSampler: snapshot-based). */
export function sampleView(ctx: EngineContext, index = ctx.followed): ViewState | null {
  const p = ctx.snapshot?.players[index];
  if (!p) return null;
  const eye: Vec3 = [p.pos[0], p.pos[1], p.pos[2] + eyeHeight(p.stance)];
  if (p.lean) {
    const right = quatRotate(p.viewQ, [1, 0, 0]);
    const l = Math.sign(p.lean) * LEAN_OFFSET;
    eye[0] += right[0] * l;
    eye[1] += right[1] * l;
  }
  const fov = ctx.settings.camera.fovDeg / Math.max(1, p.zoom || 1);
  return {
    playerIndex: index,
    eye,
    q: [...p.viewQ] as Quat,
    fovDeg: fov,
    mode: !p.alive ? 'dead' : p.dbno ? 'dbno' : 'pawn',
    stance: p.stance,
    lean: p.lean,
    zoom: p.zoom,
    viewing: p.viewing,
    alive: p.alive,
  };
}

function setFov(ctx: EngineContext, fov: number) {
  if (Math.abs(ctx.camera.fov - fov) > 0.01) {
    ctx.camera.fov = fov;
    ctx.camera.updateProjectionMatrix();
  }
}

const fpv: CameraModeController = {
  mode: 'fpv',
  update(ctx) {
    const v = sampleView(ctx);
    if (!v) return null;
    applyCameraPose(ctx.camera, ctx.world, v.eye, v.q);
    setFov(ctx, v.fovDeg);
    return v;
  },
};

const device: CameraModeController = {
  mode: 'device',
  update(ctx) {
    const v = sampleView(ctx);
    if (!v) return null;
    const d = v.viewing ? ctx.snapshot?.devices.find((x) => x.entityId === v.viewing) : undefined;
    if (d) {
      const q = d.q ?? v.q;
      const eye: Vec3 = [d.pos[0], d.pos[1], d.pos[2] + 0.12];
      applyCameraPose(ctx.camera, ctx.world, eye, q);
      setFov(ctx, ctx.settings.camera.fovDeg);
      return { ...v, eye, q: [...q] as Quat, mode: 'device' };
    }
    applyCameraPose(ctx.camera, ctx.world, v.eye, v.q);
    setFov(ctx, v.fovDeg);
    return v;
  },
};

const follow3p: CameraModeController = {
  mode: 'follow3p',
  update(ctx) {
    const v = sampleView(ctx);
    if (!v) return null;
    const { yaw, pitch } = yawPitchFromQuat(v.q);
    const q = quatFromYawPitch(yaw, Math.max(-1.2, Math.min(1.2, pitch)));
    const back = quatRotate(q, [0.6, -3, 0.35]);
    let eye: Vec3 = [v.eye[0] + back[0], v.eye[1] + back[1], v.eye[2] + back[2]];
    const dir: Vec3 = [eye[0] - v.eye[0], eye[1] - v.eye[1], eye[2] - v.eye[2]];
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const hit = ctx.raycast(v.eye, [dir[0] / len, dir[1] / len, dir[2] / len], len);
    if (hit) {
      const k = Math.max(0.2, hit.distance - 0.2) / len;
      eye = [v.eye[0] + dir[0] * k, v.eye[1] + dir[1] * k, v.eye[2] + dir[2] * k];
    }
    applyCameraPose(ctx.camera, ctx.world, eye, q);
    setFov(ctx, ctx.settings.camera.fovDeg);
    return { ...v, eye, q };
  },
};

// ── free cam ──
const free = {
  pos: [0, 0, 10] as Vec3,
  yaw: 0,
  pitch: -0.3,
  dragging: false,
  lastX: 0,
  lastY: 0,
};

function attachMouse(ctx: EngineContext): () => void {
  const el = ctx.canvas;
  const down = (e: PointerEvent) => {
    if (e.button !== 2 && e.button !== 0) return;
    free.dragging = true;
    free.lastX = e.clientX;
    free.lastY = e.clientY;
    el.setPointerCapture(e.pointerId);
  };
  const move = (e: PointerEvent) => {
    if (!free.dragging || ctx.cameraMode !== 'free') return;
    const s = 0.004 * ctx.settings.camera.mouseSensitivity;
    free.yaw -= (e.clientX - free.lastX) * s;
    free.pitch -= (e.clientY - free.lastY) * s * (ctx.settings.camera.invertY ? -1 : 1);
    free.pitch = Math.max(-1.55, Math.min(1.55, free.pitch));
    free.lastX = e.clientX;
    free.lastY = e.clientY;
  };
  const up = (e: PointerEvent) => {
    free.dragging = false;
    if (el.hasPointerCapture(e.pointerId)) el.releasePointerCapture(e.pointerId);
  };
  const menu = (e: Event) => e.preventDefault();
  el.addEventListener('pointerdown', down);
  el.addEventListener('pointermove', move);
  el.addEventListener('pointerup', up);
  el.addEventListener('contextmenu', menu);
  return () => {
    el.removeEventListener('pointerdown', down);
    el.removeEventListener('pointermove', move);
    el.removeEventListener('pointerup', up);
    el.removeEventListener('contextmenu', menu);
  };
}

const freeCam: CameraModeController = {
  mode: 'free',
  activate(ctx, prev) {
    const v = prev ?? sampleView(ctx);
    if (v) {
      free.pos = [...v.eye];
      const yp = yawPitchFromQuat(v.q);
      free.yaw = yp.yaw;
      free.pitch = yp.pitch;
    }
  },
  update(ctx) {
    const q = quatFromYawPitch(free.yaw, free.pitch);
    const speed = ctx.settings.camera.freeCamSpeed * (isKeyDown('ShiftLeft') ? 4 : 1) * ctx.dt;
    const f = quatRotate(q, [0, 1, 0]);
    const r = quatRotate(q, [1, 0, 0]);
    const mv = (v: Vec3, k: number) => {
      free.pos[0] += v[0] * k;
      free.pos[1] += v[1] * k;
      free.pos[2] += v[2] * k;
    };
    if (isKeyDown('KeyW')) mv(f, speed);
    if (isKeyDown('KeyS')) mv(f, -speed);
    if (isKeyDown('KeyD')) mv(r, speed);
    if (isKeyDown('KeyA')) mv(r, -speed);
    if (isKeyDown('KeyX')) free.pos[2] += speed;
    if (isKeyDown('KeyZ')) free.pos[2] -= speed;
    applyCameraPose(ctx.camera, ctx.world, free.pos, q);
    setFov(ctx, ctx.settings.camera.fovDeg);
    const base = sampleView(ctx);
    return base ? { ...base, eye: [...free.pos], q, fovDeg: ctx.settings.camera.fovDeg } : null;
  },
};

export function register(): void {
  registerSystem({
    id: 'camera',
    order: 10,
    init(ctx) {
      const offs = [fpv, device, follow3p, freeCam].map((c) => ctx.cameraModes.register(c));
      const offMouse = attachMouse(ctx);
      markReady('camera');
      return () => {
        for (const o of offs) o();
        offMouse();
        markReady('camera', false);
      };
    },
  });
}
