import {
  angleBetween,
  type CameraMode,
  createMockRound,
  defaultSettings,
  MOCK_CAMERA,
  type RoundData,
  type Vec3,
} from '@r6/shared';
import * as THREE from 'three';
import { afterEach, describe, expect, it } from 'vitest';
import { installTestApi } from '../../test/r6test';
import type { CameraModeController, EngineContext, RaycastHit } from '../engine/context';
import { getSystems } from '../engine/registry';
import { getSceneAt } from '../playback/scene';
import { playback, usePlayback } from '../playback/store';
import { castStatic } from './collide';
import { createDevice, createFollow3p, createFpv, FOLLOW3P } from './controllers';
import { SECURITY_LENS } from './deviceView';
import {
  DEATH_MIN_HOLD,
  deviceFor,
  handoverTime,
  type SpectatingSpan,
  spectateTarget,
  spectatingAt,
} from './follow';
import {
  createFree,
  FREE_CAM,
  type FreeInput,
  freeLook,
  freeWheel,
  newFreeCamState,
  readFreeKeys,
  stepFree,
  suppressFlightDefault,
} from './free';
import { register, sampleView } from './index';
import { CameraRig } from './rig';
import { EYE_HEIGHT, getViewSampler } from './sampler';

const DEG = Math.PI / 180;
const round: RoundData = createMockRound(1);

type Ray = (o: Vec3, d: Vec3, max?: number) => RaycastHit | null;

function makeCtx(t: number, followed = 0, raycast: Ray = () => null): EngineContext {
  const world = new THREE.Group();
  world.rotation.x = -Math.PI / 2;
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.05, 2000);
  const registered: CameraModeController[] = [];
  const handlers = new Map<string, ((p: unknown) => void)[]>();
  const ctx = {
    canvas: document.createElement('canvas'),
    scene: new THREE.Scene(),
    world,
    camera,
    activeCamera: camera,
    size: { width: 1600, height: 900, dpr: 1 },
    round,
    map: null,
    snapshot: getSceneAt(round, t),
    time: t,
    dt: 1 / 60,
    playing: false,
    speed: 1,
    followed,
    cameraMode: 'fpv' as CameraMode,
    view: null,
    settings: defaultSettings(),
    teamColors: ['#2499FF', '#F58223'],
    cameraModes: {
      register(c: CameraModeController) {
        registered.push(c);
        return () => undefined;
      },
      get: (m: CameraMode) => registered.find((c) => c.mode === m),
      get modes() {
        return registered.map((c) => c.mode);
      },
    },
    raycast,
    addRaycastTarget: () => undefined,
    removeRaycastTarget: () => undefined,
    listenerPose: () => ({ position: [0, 0, 0], forward: [0, 1, 0], up: [0, 0, 1] }),
    on(ev: string, cb: (p: unknown) => void) {
      handlers.set(ev, [...(handlers.get(ev) ?? []), cb]);
      return () => undefined;
    },
    emit(ev: string, p: unknown) {
      for (const cb of handlers.get(ev) ?? []) cb(p);
    },
    clipZ: Number.POSITIVE_INFINITY,
  };
  return ctx as unknown as EngineContext;
}

function setTime(ctx: EngineContext, t: number) {
  ctx.time = t;
  ctx.snapshot = getSceneAt(round, t);
}

/** Camera position and forward in the replay frame. */
function cameraReplay(ctx: EngineContext): { pos: Vec3; fwd: Vec3 } {
  ctx.world.updateMatrixWorld();
  const inv = ctx.world.quaternion.clone().invert();
  const d = ctx.camera.getWorldDirection(new THREE.Vector3()).applyQuaternion(inv);
  const p = ctx.world.worldToLocal(ctx.camera.position.clone());
  return { pos: [p.x, p.y, p.z], fwd: [d.x, d.y, d.z] };
}

/** Run `frames` frames of a controller, ticking the rig like the camera system does. */
function run(ctx: EngineContext, rig: CameraRig, c: CameraModeController, frames: number, advance = 0) {
  let v = null;
  for (let i = 0; i < frames; i++) {
    rig.tick(ctx.dt);
    if (advance) setTime(ctx, ctx.time + advance);
    v = c.update(ctx);
  }
  return v;
}

/** Wall plane x = wallX facing +X (blocks rays travelling −X). */
const wallAt =
  (wallX: number): Ray =>
  (o, d, max = 500) => {
    if (d[0] >= -1e-9) return null;
    const dist = (o[0] - wallX) / -d[0];
    if (dist < 0 || dist > max) return null;
    return { distance: dist, point: [wallX, o[1] + d[1] * dist, o[2] + d[2] * dist] };
  };

afterEach(() => playback.load(null));

describe('fpv', () => {
  it('player 0 walking +X: camera looks +X from the sampled eye', () => {
    const ctx = makeCtx(50);
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    fpv.activate?.(ctx, null);
    const v = run(ctx, rig, fpv, 1);
    const cam = cameraReplay(ctx);
    expect(angleBetween(cam.fwd, [1, 0, 0])).toBeLessThan(2.5 * DEG);
    expect(v?.mode).toBe('pawn');
    for (let k = 0; k < 3; k++) expect(cam.pos[k]).toBeCloseTo(v?.eye[k] ?? 0, 4);
    expect(cam.pos[2]).toBeCloseTo(EYE_HEIGHT[0], 2);
    expect(ctx.camera.fov).toBeCloseTo(60, 3);
  });

  it('applies the ADS FOV and the narrow-viewport correction', () => {
    const ctx = makeCtx(81.5);
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    run(ctx, rig, fpv, 1);
    expect(ctx.camera.fov).toBeCloseTo(54, 3);
    ctx.size = { width: 800, height: 600, dpr: 1 };
    run(ctx, rig, fpv, 1);
    expect(ctx.camera.fov).toBeGreaterThan(60);
  });

  it('blends a player switch, then lands exactly on the new eye', () => {
    const ctx = makeCtx(60, 0);
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    fpv.activate?.(ctx, null);
    const a = run(ctx, rig, fpv, 2);
    ctx.followed = 2;
    const target = getViewSampler(round).sample(2, 60, { fovDeg: 60, eyeSmoothingMs: 120 });
    run(ctx, rig, fpv, 3);
    const mid = cameraReplay(ctx).pos;
    const dA = Math.hypot(mid[0] - (a?.eye[0] ?? 0), mid[1] - (a?.eye[1] ?? 0));
    const dB = Math.hypot(mid[0] - (target?.eye[0] ?? 0), mid[1] - (target?.eye[1] ?? 0));
    expect(dA).toBeGreaterThan(0.01);
    expect(dB).toBeGreaterThan(0.5);
    expect(rig.blending).toBe(true);
    run(ctx, rig, fpv, 40);
    const end = cameraReplay(ctx).pos;
    for (let k = 0; k < 3; k++) expect(end[k]).toBeCloseTo(target?.eye[k] ?? 0, 3);
    expect(rig.blending).toBe(false);
  });

  it('a seek cuts instead of blending', () => {
    const ctx = makeCtx(60, 0);
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    run(ctx, rig, fpv, 2);
    ctx.followed = 2;
    rig.cut();
    fpv.reset(ctx, 'seek');
    run(ctx, rig, fpv, 1);
    expect(rig.blending).toBe(false);
  });

  it('pulls a lean back from a wall', () => {
    // player 0 leans left (0.10 m) at t=122; a wall 0.15 m to that side leaves 0.03 m after the margin
    const s = getViewSampler(round).sample(0, 122, { fovDeg: 60, eyeSmoothingMs: 120 });
    if (!s) throw new Error('no view');
    const base: Vec3 = [s.eye[0] - s.leanOffset[0], s.eye[1] - s.leanOffset[1], s.eye[2]];
    const dir = s.leanOffset.map((x) => x / Math.hypot(...s.leanOffset)) as Vec3;
    const wall: Ray = (o, d, max = 500) => {
      const along = d[0] * dir[0] + d[1] * dir[1];
      if (along < 0.9) return null;
      const dist = 0.15 - ((o[0] - base[0]) * dir[0] + (o[1] - base[1]) * dir[1]);
      return dist >= 0 && dist <= max ? { distance: dist / along, point: [0, 0, 0] } : null;
    };
    const ctx = makeCtx(122, 0, wall);
    const rig = new CameraRig();
    const v = run(ctx, rig, createFpv(rig), 1);
    const moved = Math.hypot((v?.eye[0] ?? 0) - base[0], (v?.eye[1] ?? 0) - base[1]);
    expect(moved).toBeLessThan(0.05);
    expect(moved).toBeGreaterThanOrEqual(0);
  });

  it('shows the device a dead player watches (player 9 on the security camera)', () => {
    const ctx = makeCtx(116, 9);
    const rig = new CameraRig();
    const v = run(ctx, rig, createFpv(rig), 1);
    expect(v?.mode).toBe('device');
    expect(v?.alive).toBe(false);
    // unit 128: the lens is in the camera dome, SECURITY_LENS below the mount
    expect(Math.hypot(...[0, 1, 2].map((k) => (v?.eye[k] ?? 0) - MOCK_CAMERA.pos[k]))).toBeCloseTo(
      -SECURITY_LENS[2],
      4,
    );
  });

  it('DBNO and dead views', () => {
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    const d = run(makeCtx(96, 2), rig, fpv, 1);
    expect(d?.mode).toBe('dbno');
    const dead = run(makeCtx(72, 1), rig, fpv, 1);
    expect(dead?.mode).toBe('dead');
    expect(dead?.eye[2] ?? 9).toBeLessThan(0.5);
  });
});

describe('death → auto-follow', () => {
  const play = async (ctx: EngineContext, rig: CameraRig, from: number, to: number) => {
    const fpv = createFpv(rig);
    fpv.activate?.(ctx, null);
    setTime(ctx, from);
    while (ctx.time < to) {
      rig.tick(0.1);
      setTime(ctx, ctx.time + 0.1);
      fpv.update(ctx);
      await Promise.resolve();
    }
  };

  it('after the hold, switches to the nearest alive teammate while playing', async () => {
    playback.load(round, { followed: 1 });
    const ctx = makeCtx(69, 1);
    ctx.playing = true;
    await play(ctx, new CameraRig(), 69, 72.9);
    expect(usePlayback.getState().followed).toBe(1); // still in the 3 s hold
    await play(ctx, new CameraRig(), 72.5, 73.4);
    // seen inside the hold → hand over; team 0 alive at 73: 0, 2, 3, 4
    const next = usePlayback.getState().followed;
    expect([0, 2, 3, 4]).toContain(next);
    const snap = getSceneAt(round, 73.4);
    const me = snap.players[1].pos;
    const dist = (i: number) => Math.hypot(snap.players[i].pos[0] - me[0], snap.players[i].pos[1] - me[1]);
    for (const i of [0, 2, 3, 4]) expect(dist(next)).toBeLessThanOrEqual(dist(i) + 1e-6);
  });

  it('stays on the death cam while paused or when a long-dead player was picked by hand', async () => {
    playback.load(round, { followed: 1 });
    const paused = makeCtx(69, 1);
    await play(paused, new CameraRig(), 69, 74);
    expect(usePlayback.getState().followed).toBe(1);
    const picked = makeCtx(80, 1);
    picked.playing = true;
    await play(picked, new CameraRig(), 80, 82);
    expect(usePlayback.getState().followed).toBe(1);
  });

  it('spectate target: possession pawn first, nobody left → undefined (free cam)', () => {
    const ctx = makeCtx(73, 1);
    const pawn2 = round.tracks[2].presence[0].pawnEntityId;
    expect(spectateTarget(ctx, 1, pawn2, 5)).toBe(2);
    const snap = getSceneAt(round, 73);
    for (const p of snap.players) p.alive = false;
    expect(spectateTarget({ round, snapshot: snap }, 1, undefined, 5)).toBeUndefined();
  });

  it('uses the recorded spectating span (unit 03) for the target and the handover time', async () => {
    const r = createMockRound(1);
    // player 1 dies at 70 and starts spectating player 4 (by id) at 71.5 — not the nearest teammate
    (r.tracks[1] as (typeof r.tracks)[1] & { spectating?: SpectatingSpan[] }).spectating = [
      { start: 71.5, playerId: r.players[4].playerId },
    ];
    expect(handoverTime(r, 1, 70)).toBeCloseTo(71.5, 6);
    expect(handoverTime(r, 2, 165)).toBeCloseTo(165 + 3, 6); // no span → default hold
    expect(spectatingAt(r, 1, 72)).toBe(4);
    expect(spectatingAt(r, 1, 71)).toBeUndefined();
    // a span right at the death still shows a short death cam
    (r.tracks[1] as (typeof r.tracks)[1] & { spectating?: SpectatingSpan[] }).spectating = [
      { start: 70, playerIndex: 4, playerId: r.players[4].playerId },
    ];
    expect(handoverTime(r, 1, 70)).toBeCloseTo(70 + DEATH_MIN_HOLD, 6);

    playback.load(r, { followed: 1 });
    const ctx = makeCtx(69, 1);
    ctx.round = r;
    ctx.playing = true;
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    fpv.activate?.(ctx, null);
    for (let t = 69.5; t < 71.2; t += 0.1) {
      rig.tick(0.1);
      ctx.time = t;
      ctx.snapshot = getSceneAt(r, t);
      fpv.update(ctx);
      await Promise.resolve();
    }
    expect(usePlayback.getState().followed).toBe(4);
  });
});

describe('device', () => {
  it('drone POV while viewing, pawn eye otherwise', () => {
    const rig = new CameraRig();
    const dev = createDevice(rig);
    const v = run(makeCtx(20, 0), rig, dev, 1);
    expect(v?.mode).toBe('device');
    expect(v?.viewing).toBe(String(0xf00c3000));
    const p = run(makeCtx(60, 0), rig, dev, 1);
    expect(p?.mode).toBe('pawn');
  });

  it('device mode falls back to the last viewed camera-like device, never to other gadgets', () => {
    const snap = getSceneAt(round, 141); // player 4's frag grenade is in flight
    expect(deviceFor(snap, 4, undefined, 'force')).toBeUndefined();
    const cam = String(0xf00c3100);
    expect(deviceFor(snap, 4, undefined, 'force', [cam])?.entityId).toBe(cam);
    expect(getViewSampler(round).viewedBefore(9, 120)).toEqual([cam]);
    expect(getViewSampler(round).viewedBefore(9, 100)).toEqual([]);
  });
});

describe('review regressions', () => {
  it('a seek / new round forgets the last pose: no blend from before the jump', () => {
    const ctx = makeCtx(60, 0);
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    run(ctx, rig, fpv, 2);
    expect(rig.fresh()).not.toBeNull();
    rig.invalidate();
    expect(rig.fresh()).toBeNull();
    const f3 = createFollow3p(rig);
    f3.activate?.(ctx, null);
    expect(rig.blending).toBe(false);
  });

  it('a dead player watching cameras is not handed over in follow3p either', async () => {
    const r = createMockRound(1);
    // player 9 dies at 110; let them watch the security camera from 111
    r.tracks[9].viewing = [{ start: 111, entityId: String(0xf00c3100), viewType: 3 }];
    playback.load(r, { followed: 9 });
    const ctx = makeCtx(109.5, 9);
    ctx.round = r;
    ctx.playing = true;
    const rig = new CameraRig();
    const f3 = createFollow3p(rig);
    f3.activate?.(ctx, null);
    for (let t = 109.5; t < 117; t += 0.1) {
      rig.tick(0.1);
      ctx.time = t;
      ctx.snapshot = getSceneAt(r, t);
      f3.update(ctx);
      await Promise.resolve();
    }
    expect(usePlayback.getState().followed).toBe(9);
  });

  it('look angles hold at the end of a viewing span instead of bleeding into the next one', () => {
    const r = createMockRound(1);
    r.tracks[9].viewing = [
      { start: 114, end: 120, entityId: String(0xf00c3100) },
      { start: 120, entityId: String(0xf00c3100) },
    ];
    r.tracks[9].lookAngles = {
      t: Float32Array.from([114, 119.99, 120.01]),
      yaw: Float32Array.from([0.2, 0.2, 1.2]),
      pitch: Float32Array.from([0, 0, 0]),
    };
    const s = getViewSampler(r);
    expect(s.lookAnglesAt(9, 119.995)?.yaw).toBeCloseTo(0.2, 6);
    expect(s.lookAnglesAt(9, 120.5)?.yaw).toBeCloseTo(1.2, 6);
  });

  it('free cam re-seeds on a new round but keeps its spot across seeks', () => {
    const rig = new CameraRig();
    const free = createFree(rig, () => ({ forward: 0, right: 0, up: 0, fast: false, slow: false }));
    const ctx = makeCtx(60, 0);
    run(ctx, rig, free, 1);
    expect(free.state.init).toBe(true);
    free.reset(ctx, 'seek');
    expect(free.state.init).toBe(true);
    free.reset(ctx, 'round');
    expect(free.state.init).toBe(false);
  });
});

describe('follow3p', () => {
  it('sits behind the right shoulder and aims where the player aims', () => {
    const ctx = makeCtx(57, 0);
    const rig = new CameraRig();
    const f = createFollow3p(rig);
    const v = run(ctx, rig, f, 1);
    const eye = getViewSampler(round).sample(0, 57, { fovDeg: 60, eyeSmoothingMs: 120 })?.eye ?? [0, 0, 0];
    const cam = cameraReplay(ctx);
    // facing +X: behind = −X, right = −Y
    expect(cam.pos[0]).toBeCloseTo(eye[0] - FOLLOW3P.boom, 1);
    expect(cam.pos[1]).toBeCloseTo(-FOLLOW3P.shoulder, 1);
    expect(cam.pos[2]).toBeCloseTo(eye[2] + FOLLOW3P.lift, 1);
    expect(angleBetween(cam.fwd, [1, 0, 0])).toBeLessThan(3 * DEG);
    expect(v?.playerIndex).toBe(0);
  });

  it('pulls the boom in front of a wall instantly and eases back out', () => {
    const rig = new CameraRig();
    const f = createFollow3p(rig);
    const free = makeCtx(57, 0);
    run(free, rig, f, 1);
    const eyeX = getViewSampler(round).sample(0, 57, { fovDeg: 60, eyeSmoothingMs: 120 })?.eye[0] ?? 0;
    const ctx = makeCtx(57, 0, wallAt(eyeX - 1));
    run(ctx, rig, f, 1);
    expect(cameraReplay(ctx).pos[0]).toBeGreaterThanOrEqual(eyeX - 1 + FOLLOW3P.margin - 1e-3);
    // wall gone → the boom eases out (not a jump)
    ctx.raycast = () => null;
    run(ctx, rig, f, 1);
    const x1 = cameraReplay(ctx).pos[0];
    expect(x1).toBeGreaterThan(eyeX - FOLLOW3P.boom + 0.5);
    run(ctx, rig, f, 120);
    expect(cameraReplay(ctx).pos[0]).toBeCloseTo(eyeX - FOLLOW3P.boom, 1);
  });

  it('ignores character meshes in camera collisions', () => {
    const pawn = new THREE.Object3D();
    pawn.userData.playerIndex = 3;
    let calls = 0;
    const ray: Ray = (_o, _d, max = 500) => {
      calls++;
      if (calls === 1) return { distance: 0.5, point: [0, 0, 0], object: pawn };
      return 2 <= max ? { distance: 2, point: [0, 0, 0] } : null;
    };
    const hit = castStatic({ raycast: ray }, [0, 0, 0], [1, 0, 0], 10);
    expect(hit?.distance).toBeCloseTo(2.52, 5);
  });
});

describe('free cam', () => {
  const still: FreeInput = { forward: 0, right: 0, up: 0, fast: false, slow: false };

  it('continues from the previous view and flies along the view with WASD/X/Z', () => {
    const ctx = makeCtx(50, 0);
    const rig = new CameraRig();
    const fpv = createFpv(rig);
    const fp = run(ctx, rig, fpv, 1);
    let input = still;
    const free = createFree(rig, () => input);
    free.activate?.(ctx, fp);
    expect(free.state.pos).toEqual(fp?.eye);
    input = { ...still, forward: 1 };
    run(ctx, rig, free, 60);
    const moved = free.state.pos[0] - (fp?.eye[0] ?? 0);
    const speed = ctx.settings.camera.freeCamSpeed;
    expect(moved).toBeGreaterThan(speed * 0.85);
    expect(moved).toBeLessThan(speed * 1.01);
    input = { ...still, up: 1, fast: true };
    const z0 = free.state.pos[2];
    run(ctx, rig, free, 60);
    expect(free.state.pos[2] - z0).toBeGreaterThan(speed * FREE_CAM.fast * 0.85);
    expect(cameraReplay(ctx).pos[2]).toBeCloseTo(free.state.pos[2], 4);
  });

  it('move slow flies at a quarter speed and reads the configured key', () => {
    const ctx = makeCtx(50, 0);
    const rig = new CameraRig();
    let input = { ...still, forward: 1 };
    const keys: (string | undefined)[] = [];
    const free = createFree(rig, (slowKey) => {
      keys.push(slowKey);
      return input;
    });
    free.activate?.(ctx, run(ctx, rig, createFpv(rig), 1));
    const x0 = free.state.pos[0];
    run(ctx, rig, free, 60);
    const normal = free.state.pos[0] - x0;
    free.state.vel = [0, 0, 0];
    input = { ...still, forward: 1, slow: true };
    const x1 = free.state.pos[0];
    run(ctx, rig, free, 60);
    expect((free.state.pos[0] - x1) / normal).toBeCloseTo(FREE_CAM.slow, 1);
    expect(keys.at(-1)).toBe(ctx.settings.camera.freeCamSlowKey);
  });

  it('mouse look honours sensitivity and invert-Y; the wheel scales speed', () => {
    const rig = new CameraRig();
    const free = createFree(rig, () => still);
    const s = free.state;
    freeLook(s, 100, 0, 1, false);
    expect(s.yawT).toBeCloseTo(-100 * FREE_CAM.lookPerPixel, 9);
    freeLook(s, 0, 100, 2, false);
    expect(s.pitchT).toBeCloseTo(-0.3 - 200 * FREE_CAM.lookPerPixel, 9);
    freeLook(s, 0, 100, 2, true);
    expect(s.pitchT).toBeCloseTo(-0.3, 9);
    freeLook(s, 0, -1e6, 1, false);
    expect(s.pitchT).toBeCloseTo(FREE_CAM.pitchLimit, 9);
    freeWheel(s, -120);
    expect(s.speedMul).toBeCloseTo(FREE_CAM.wheelStep, 9);
    for (let i = 0; i < 100; i++) freeWheel(s, 120);
    expect(s.speedMul).toBe(FREE_CAM.minMul);
  });

  it('reads movement keys from the global keymap', () => {
    readFreeKeys(); // the keymap installs its window listener lazily
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ShiftLeft' }));
    expect(readFreeKeys()).toMatchObject({ forward: 1, fast: true });
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'ShiftLeft' }));
    expect(readFreeKeys()).toMatchObject({ forward: 0, fast: false });
    // move slow: the configured key, the default for an empty or refused one (a move key never slows)
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'CapsLock' }));
    expect(readFreeKeys().slow).toBe(true);
    expect(readFreeKeys('KeyW').slow).toBe(true);
    expect(readFreeKeys('KeyG').slow).toBe(false);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'CapsLock' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyG' }));
    expect(readFreeKeys('KeyG').slow).toBe(true);
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyG' }));
  });

  it('Ctrl flies down like Z, Alt is the 0.25× slow mode (unit 147)', () => {
    readFreeKeys();
    const key = (type: string, code: string, mods: KeyboardEventInit = {}) =>
      window.dispatchEvent(new KeyboardEvent(type, { code, ...mods }));
    key('keydown', 'ControlLeft', { ctrlKey: true });
    expect(readFreeKeys()).toMatchObject({ up: -1, slow: false });
    key('keydown', 'KeyX', { ctrlKey: true });
    expect(readFreeKeys().up).toBe(0);
    key('keyup', 'KeyX', { ctrlKey: true });
    key('keyup', 'ControlLeft');
    key('keydown', 'ControlRight', { ctrlKey: true });
    expect(readFreeKeys().up).toBe(-1);
    key('keyup', 'ControlRight');
    key('keydown', 'AltLeft', { altKey: true });
    key('keydown', 'KeyW', { altKey: true });
    expect(readFreeKeys()).toMatchObject({ forward: 1, up: 0, slow: true });
    key('keyup', 'AltLeft');
    expect(readFreeKeys()).toMatchObject({ forward: 1, slow: false });
    key('keyup', 'KeyW');

    const a = newFreeCamState();
    const b = newFreeCamState();
    a.init = b.init = true;
    for (let i = 0; i < 120; i++) {
      stepFree(a, { forward: 1, right: 0, up: 0, fast: false, slow: false }, 4, 1 / 60);
      stepFree(b, { forward: 1, right: 0, up: 0, fast: false, slow: true }, 4, 1 / 60);
    }
    const dist = (s: typeof a) => Math.hypot(s.pos[0], s.pos[1], s.pos[2] - 10);
    expect(dist(b) / dist(a)).toBeCloseTo(FREE_CAM.slow, 2);
  });

  it('a modifier whose keyup was lost does not stick', () => {
    readFreeKeys();
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'ControlLeft', ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'AltRight', altKey: true, ctrlKey: true }));
    expect(readFreeKeys()).toMatchObject({ up: -1, slow: true });
    // the keyups went elsewhere (Alt+Tab, an OS shortcut): the next event reports both modifiers up
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyW' }));
    expect(readFreeKeys()).toMatchObject({ forward: 1, up: 0, slow: false });
    window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyW' }));
    // and window blur releases everything
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'AltLeft', altKey: true }));
    window.dispatchEvent(new Event('blur'));
    expect(readFreeKeys().slow).toBe(false);
  });

  it('suppresses browser defaults only for flight keys with Ctrl / Alt', () => {
    const ev = (code: string, m: { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean } = {}) => ({
      code,
      ctrlKey: !!m.ctrlKey,
      altKey: !!m.altKey,
      metaKey: !!m.metaKey,
    });
    expect(suppressFlightDefault(ev('AltLeft', { altKey: true }))).toBe(true);
    expect(suppressFlightDefault(ev('ControlLeft', { ctrlKey: true }))).toBe(true);
    // the modifier's own keyup has its flag clear already
    expect(suppressFlightDefault(ev('AltLeft'))).toBe(true);
    expect(suppressFlightDefault(ev('ControlRight'))).toBe(true);
    expect(suppressFlightDefault(ev('ShiftLeft'))).toBe(false);
    expect(suppressFlightDefault(ev('KeyA', { ctrlKey: true }))).toBe(true);
    expect(suppressFlightDefault(ev('KeyD', { altKey: true }))).toBe(true);
    expect(suppressFlightDefault(ev('KeyW'))).toBe(false);
    expect(suppressFlightDefault(ev('F4', { altKey: true }))).toBe(false);
    expect(suppressFlightDefault(ev('KeyC', { ctrlKey: true }))).toBe(false);
    expect(suppressFlightDefault(ev('KeyA', { ctrlKey: true, metaKey: true }))).toBe(false);
  });

  it('seeds behind the followed player when there is nothing to continue from', () => {
    const ctx = makeCtx(60, 0);
    const rig = new CameraRig();
    const free = createFree(rig, () => still);
    free.activate?.(ctx, null);
    run(ctx, rig, free, 1);
    const eye = getViewSampler(round).sample(0, 60, { fovDeg: 60, eyeSmoothingMs: 120 })?.eye ?? [0, 0, 0];
    expect(free.state.pos[0]).toBeLessThan(eye[0] - 2);
    expect(free.state.pos[2]).toBeGreaterThan(eye[2] + 1);
  });
});

describe('register / sampleView', () => {
  it('registers the four controllers and a test hook', () => {
    installTestApi();
    register();
    const sys = getSystems().find((s) => s.id === 'camera');
    const ctx = makeCtx(60, 0);
    const off = sys?.init?.(ctx);
    expect(ctx.cameraModes.modes.sort()).toEqual(['device', 'follow3p', 'fpv', 'free']);
    const fpv = ctx.cameraModes.get('fpv');
    sys?.update?.(ctx);
    ctx.view = fpv?.update(ctx) ?? null;
    const hook = window.__r6test?.call('camera') as { mode: string; view: { mode: string } | null };
    expect(hook.mode).toBe('fpv');
    expect(hook.view?.mode).toBe('pawn');
    if (typeof off === 'function') off();
  });

  it('sampleView is the pawn view (no device POV) for tactical', () => {
    const ctx = makeCtx(20, 0);
    const v = sampleView(ctx);
    expect(v?.mode).toBe('pawn');
    expect(v?.viewing).toBe(String(0xf00c3000));
    expect(sampleView(makeCtx(97, 0), 2)?.mode).toBe('dbno');
  });
});
