import {
  angleBetween,
  createMockRound,
  MOCK_CAMERA,
  type Quat,
  quatFromYawPitch,
  quatRotate,
  type RoundData,
  type Vec3,
  yawPitchFromQuat,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { getSceneAt } from '../playback/scene';
import {
  clearDeviceLenses,
  DRONE_LENS,
  deviceViewFlags,
  registerDeviceLens,
  SECURITY_LENS,
} from './deviceView';
import { deviceFor, lifeOf } from './follow';
import { horizontalFov, viewportFov, zoomToFov } from './fov';
import {
  CAMERA_TUNING,
  EYE_HEIGHT,
  eyeHeight,
  LEAN_DROP,
  LEAN_OFFSET,
  LEAN_OFFSETS,
  leanKeys,
  ViewSampler,
} from './sampler';

const OPTS = { fovDeg: 60, eyeSmoothingMs: 120 };
const DEG = Math.PI / 180;
const fwd = (q: readonly number[]): Vec3 => quatRotate(q as [number, number, number, number], [0, 1, 0]);
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

describe('ViewSampler — mock round', () => {
  const round = createMockRound(1);
  const s = new ViewSampler(round);

  it('player 0 walking +X facing +X: camera forward ≈ +X, eye moves +X at standing height', () => {
    for (let t = 47; t <= 53; t += 0.37) {
      const v = s.sample(0, t, OPTS);
      expect(v).not.toBeNull();
      if (!v) continue;
      expect(angleBetween(fwd(v.q), [1, 0, 0])).toBeLessThan(2.5 * DEG);
      expect(v.eye[1]).toBeCloseTo(0, 3);
      expect(v.eye[2]).toBeCloseTo(EYE_HEIGHT[0], 2);
      expect(v.mode).toBe('pawn');
    }
    const a = s.sample(0, 48, OPTS);
    const b = s.sample(0, 52, OPTS);
    expect((b?.eye[0] ?? 0) - (a?.eye[0] ?? 0)).toBeCloseTo(12, 1); // 3 m/s
  });

  it('uses the unit 03 eye-height calibration', () => {
    expect([...EYE_HEIGHT]).toEqual([1.64, 1.23, 0.66]);
  });

  it('eye height follows stance with smooth transitions (prone player 9, crouched player 3)', () => {
    const feet9 = s.feetAt(9, 90) ?? [0, 0, 0];
    expect((s.sample(9, 79, OPTS)?.eye[2] ?? 0) - feet9[2]).toBeCloseTo(EYE_HEIGHT[0], 2);
    expect((s.sample(9, 90, OPTS)?.eye[2] ?? 0) - feet9[2]).toBeCloseTo(EYE_HEIGHT[2], 2);
    const mid = (s.sample(9, 80.4, OPTS)?.eye[2] ?? 0) - feet9[2];
    expect(mid).toBeLessThan(EYE_HEIGHT[0] - 0.1);
    expect(mid).toBeGreaterThan(EYE_HEIGHT[2] + 0.1);
    // continuity: no step larger than 3 cm per 10 ms through the stand → prone → stand transitions
    for (const t0 of [79.5, 99.5]) {
      let prev = s.sample(9, t0, OPTS)?.eye[2] ?? 0;
      for (let t = t0 + 0.01; t < t0 + 1.5; t += 0.01) {
        const z = s.sample(9, t, OPTS)?.eye[2] ?? 0;
        expect(Math.abs(z - prev)).toBeLessThan(0.03);
        prev = z;
      }
    }
    const v3 = s.sample(3, 153, OPTS);
    expect((v3?.eye[2] ?? 0) - (v3?.feet[2] ?? 0)).toBeCloseTo(EYE_HEIGHT[1], 2);
    expect(v3?.stance).toBe(1);
    expect(eyeHeight(1)).toBe(EYE_HEIGHT[1]);
    expect(eyeHeight(7)).toBe(EYE_HEIGHT[2]);
  });

  it('FOV follows ADS zoom (tan model) and the base vertical FOV', () => {
    expect(s.sample(0, 60, OPTS)?.fovDeg).toBeCloseTo(60, 3);
    // player 0 aims (zoom 0.9) during the 1.5 s before the kill at 82
    const ads = s.sample(0, 81.5, OPTS);
    expect(ads?.zoom).toBeCloseTo(0.9, 3);
    expect(ads?.fovDeg).toBeCloseTo(zoomToFov(60, 0.9), 3);
    // unit 03: FOV = base × zoom (base already vertical)
    expect(zoomToFov(60, 0.9)).toBeCloseTo(54, 6);
    expect(zoomToFov(60, 0.42)).toBeCloseTo(25.2, 6);
    expect(zoomToFov(90, 1)).toBe(90);
    // switchable alternatives
    expect(zoomToFov(60, 0.42, 'tan')).toBeCloseTo(27.26, 1);
    expect(zoomToFov(60, 0.42, 'linear-h')).toBeCloseTo(22.18, 1);
    expect(s.sample(0, 81.5, { ...OPTS, fovDeg: 90 })?.fovDeg).toBeCloseTo(81, 3);
    // the transition is smoothed, not a step
    const edge = s.sample(0, 80.5, OPTS)?.fovDeg ?? 0;
    expect(edge).toBeGreaterThan(zoomToFov(60, 0.9) + 0.5);
    expect(edge).toBeLessThan(59.5);
  });

  it('viewport FOV: Hor+ at ≥16:9, keeps the 16:9 horizontal view on narrower windows', () => {
    expect(viewportFov(60, 21 / 9)).toBe(60);
    expect(viewportFov(60, 16 / 9)).toBe(60);
    const v = viewportFov(60, 4 / 3);
    expect(v).toBeGreaterThan(60);
    expect(horizontalFov(v, 4 / 3)).toBeCloseTo(horizontalFov(60, 16 / 9), 6);
    expect(horizontalFov(60, 16 / 9)).toBeCloseTo(91.49, 1);
  });

  it('DBNO: low eye while down, back to standing after the revive', () => {
    const down = s.sample(2, 97, OPTS);
    expect(down?.mode).toBe('dbno');
    expect((down?.eye[2] ?? 0) - (down?.feet[2] ?? 0)).toBeCloseTo(CAMERA_TUNING.dbnoEye, 2);
    const going = s.sample(2, 95.2, OPTS);
    expect(going?.eyeHeight ?? 0).toBeLessThan(EYE_HEIGHT[0] - 0.1);
    expect(going?.eyeHeight ?? 0).toBeGreaterThan(CAMERA_TUNING.dbnoEye + 0.1);
    const up = s.sample(2, 103, OPTS);
    expect(up?.mode).toBe('pawn');
    expect(up?.eyeHeight ?? 0).toBeCloseTo(EYE_HEIGHT[0], 2);
    expect(s.lifeAt(2, 97)).toEqual({ alive: true, dbno: true });
  });

  it('death: killcam-style hold drops to the floor and turns to the killer', () => {
    // player 1 is killed at t=70 by player 5
    expect(s.death(1)).toEqual({ t: 70, killer: 5 });
    const atDeath = s.sample(1, 70.01, OPTS);
    expect(atDeath?.mode).toBe('dead');
    expect(atDeath?.alive).toBe(false);
    expect(atDeath?.eye[2] ?? 0).toBeGreaterThan(1.4);
    const v = s.sample(1, 72, OPTS);
    expect(v?.mode).toBe('dead');
    expect(v?.deadFor).toBeCloseTo(2, 5);
    expect((v?.eye[2] ?? 0) - (v?.feet[2] ?? 0)).toBeCloseTo(CAMERA_TUNING.deathEye, 2);
    const killer = s.rawEye(5, 72) ?? [0, 0, 0];
    const e = v?.eye ?? [0, 0, 0];
    const toKiller: Vec3 = [killer[0] - e[0], killer[1] - e[1], killer[2] - e[2]];
    expect(angleBetween(fwd(v?.q ?? [0, 0, 0, 1]), toKiller)).toBeLessThan(1 * DEG);
    // the death spot is frozen even though the pawn track continues for 3.5 s
    expect(s.sample(1, 73, OPTS)?.eye[0]).toBeCloseTo(e[0], 6);
    // snapshot life state agrees with the event-derived one
    const life = lifeOf(getSceneAt(round, 72), 1);
    expect(life?.alive).toBe(false);
    expect(s.sample(1, 72, OPTS, life)?.eye).toEqual(v?.eye);
  });

  const rollOf = (q: [number, number, number, number]) => {
    const up = quatRotate(q, [0, 0, 1]);
    const { yaw } = yawPitchFromQuat(q);
    return Math.asin(up[0] * Math.cos(yaw) + up[1] * Math.sin(yaw));
  };
  const rightOf = (q: [number, number, number, number]): Vec3 => {
    const { yaw } = yawPitchFromQuat(q);
    return [Math.cos(yaw), Math.sin(yaw), 0];
  };

  it('lean: map-calibrated offsets along the view right vector (standing 0.20 m, 5 cm lower)', () => {
    // classic mapping (0 is the common value in the mock): value 1 = left, 2 = right
    const left = s.sample(0, 122, OPTS); // player 0, value 1, 120–125.5
    expect(left?.leanAmount).toBeCloseTo(-1, 3);
    const q = left?.q ?? [0, 0, 0, 1];
    expect(dot(left?.leanOffset ?? [0, 0, 0], rightOf(q))).toBeCloseTo(-LEAN_OFFSETS.left, 3);
    expect(Math.abs(dot(left?.leanOffset ?? [0, 0, 0], fwd(q)))).toBeLessThan(0.01);
    const right = s.sample(5, 68, OPTS); // player 5, value 2, 65–72
    expect(right?.leanAmount).toBeCloseTo(1, 3);
    expect(dot(right?.leanOffset ?? [0, 0, 0], rightOf(right?.q ?? [0, 0, 0, 1]))).toBeCloseTo(
      LEAN_OFFSETS.right,
      3,
    );
    expect(LEAN_OFFSET).toBeCloseTo(0.2, 6);
    // standing full lean also lowers the eye by LEAN_DROP[0]
    expect(left?.leanOffset[2] ?? 0).toBeCloseTo(-LEAN_DROP[0], 3);
    expect(left?.eye[2] ?? 0).toBeCloseTo((left?.feet[2] ?? 0) + (left?.eyeHeight ?? 0) - LEAN_DROP[0], 3);
    expect(s.sample(0, 118, OPTS)?.leanAmount).toBeCloseTo(0, 6);
    // the mock quaternion already carries a roll: kept, not doubled
    expect(rollOf(q)).toBeCloseTo(0.11, 2);
  });

  it('lean: roll is synthesised (the replay quaternion has none), + = right', () => {
    const r = createMockRound(1);
    for (const i of [0, 5]) {
      const view = r.tracks[i].view;
      if (!view) throw new Error('no view');
      for (let k = 0; k < view.t.length; k++) {
        const q = Array.from(view.q.subarray(k * 4, k * 4 + 4)) as [number, number, number, number];
        const yp = yawPitchFromQuat(q);
        view.q.set(quatFromYawPitch(yp.yaw, yp.pitch), k * 4);
      }
    }
    const sm = new ViewSampler(r);
    expect(rollOf(sm.sample(0, 122, OPTS)?.q ?? [0, 0, 0, 1])).toBeCloseTo(-CAMERA_TUNING.leanRoll, 3);
    expect(rollOf(sm.sample(5, 68, OPTS)?.q ?? [0, 0, 0, 1])).toBeCloseTo(CAMERA_TUNING.leanRoll, 3);
    expect(rollOf(sm.sample(0, 118, OPTS)?.q ?? [0, 0, 0, 1])).toBeCloseTo(0, 3);
    // eased in, not stepped
    const mid = rollOf(sm.sample(0, 120.06, OPTS)?.q ?? [0, 0, 0, 1]);
    expect(mid).toBeLessThan(-0.01);
    expect(mid).toBeGreaterThan(-CAMERA_TUNING.leanRoll + 0.01);
  });

  it('lean: classic mapping by default (verified on real replays); auto/off still available', () => {
    const t = Float32Array.from({ length: 300 }, (_, i) => i / 28.6);
    // 0 rare, 1/2 alternating: real leaning while aiming → applied by default, 'auto' hedges it away
    const adsLike = Uint8Array.from({ length: 300 }, (_, i) => (Math.floor(i / 40) % 2 ? 2 : 1));
    expect(leanKeys(t, adsLike).active).toBe(true);
    expect(leanKeys(t, adsLike, 'auto').active).toBe(false);
    // classic data: neutral 0 with one real lean and one 1-sample blip
    const classic = new Uint8Array(300);
    classic.fill(2, 100, 160);
    classic[220] = 1;
    const k = leanKeys(t, classic);
    expect(k.active).toBe(true);
    expect(k.initial).toBe(0);
    expect(k.keys.map((x) => x.target)).toEqual([1, 0]);
    expect(k.keys[0].t).toBeCloseTo(t[100], 6);
    expect(leanKeys(t, classic, 'off').active).toBe(false);
  });

  it('device POV: drone lens (unit 128), facing the drone heading; the unit 25 model behind the switch', () => {
    const snap = getSceneAt(round, 20);
    const v0 = s.sample(0, 20, OPTS);
    expect(v0?.viewing).toBe(String(0xf00c3000));
    const d = deviceFor(snap, 0, v0?.viewing, 'auto');
    expect(d?.kind).toBe('drone');
    if (!d) return;
    expect(s.deviceViewKind(d)).toBe('drone');
    const v = s.sampleDevice(0, 20, d, OPTS);
    expect(v.mode).toBe('device');
    expect(v.eye[2]).toBeCloseTo(d.pos[2] + DRONE_LENS[2], 5);
    expect(Math.hypot(v.eye[0] - d.pos[0], v.eye[1] - d.pos[1])).toBeCloseTo(DRONE_LENS[1], 4);
    deviceViewFlags.model = false;
    try {
      expect(s.sampleDevice(0, 20, d, OPTS).eye[2]).toBeCloseTo(d.pos[2] + CAMERA_TUNING.droneEye, 5);
    } finally {
      deviceViewFlags.model = true;
    }
    expect(angleBetween(fwd(v.q), fwd(d.q ?? [0, 0, 0, 1]))).toBeLessThan(0.5 * DEG);
    expect(deviceFor(snap, 0, v0?.viewing, 'never')).toBeUndefined();
    expect(deviceFor(snap, 0, undefined, 'auto')).toBeUndefined();
    expect(deviceFor(snap, 0, undefined, 'force')?.entityId).toBe(String(0xf00c3000));
  });

  it('device POV: camera mount × possession look angles', () => {
    const r: RoundData = createMockRound(1);
    // player 9 (dead at 110) watches the security camera from t=114; add look angles
    r.tracks[9].lookAngles = {
      t: Float32Array.from([114, 120]),
      yaw: Float32Array.from([0.5, 0.5]),
      pitch: Float32Array.from([-0.2, -0.2]),
    };
    const sm = new ViewSampler(r);
    const snap = getSceneAt(r, 116);
    const cam = deviceFor(snap, 9, sm.viewingAt(9, 116), 'auto');
    expect(cam?.kind).toBe('camera');
    if (!cam) return;
    expect(sm.deviceViewKind(cam)).toBe('security');
    const v = sm.sampleDevice(9, 116, cam, OPTS, lifeOf(snap, 9));
    // the lens sits in the dome below the mount (mount frame −Z; the mock mount is tilted 0.25 rad down)
    const lens = quatRotate(quatFromYawPitch(MOCK_CAMERA.yaw, -0.25), SECURITY_LENS);
    for (let k = 0; k < 3; k++) expect(v.eye[k]).toBeCloseTo(MOCK_CAMERA.pos[k] + lens[k], 5);
    expect(v.alive).toBe(false);
    const mount = quatFromYawPitch(MOCK_CAMERA.yaw, -0.25);
    const expected = quatRotate(mount, fwd(quatFromYawPitch(0.5, -0.2)));
    expect(angleBetween(fwd(v.q), expected)).toBeLessThan(0.01 * DEG);
    expect(sm.lookAnglesAt(9, 116)).toEqual({ yaw: 0.5, pitch: expect.closeTo(-0.2, 5) });
    expect(sm.lookAnglesAt(9, 100)).toBeUndefined();
  });

  it('device POV: Black Eye on a ceiling looks down through the gimbal, upright (unit 128)', () => {
    const r: RoundData = createMockRound(1);
    const id = '777000111';
    // stuck on a ceiling: device +Z points down (the Border / Casino Black Eyes)
    r.devices.push({
      entityId: id,
      kind: 'blackEye',
      gadget: 'black_eye',
      t: Float32Array.from([0]),
      pos: Float32Array.from([5, 5, 2.9]),
      q: Float32Array.from([1, 0, 0, 0]),
      spawn: 0,
    });
    r.tracks[9].viewing = [{ start: 114, end: 120, entityId: id }];
    r.tracks[9].lookAngles = {
      t: Float32Array.from([114]),
      yaw: Float32Array.from([-2.76]),
      pitch: Float32Array.from([0.79]),
    };
    const sm = new ViewSampler(r);
    const dev = {
      entityId: id,
      kind: 'blackEye' as const,
      pos: [5, 5, 2.9] as Vec3,
      q: [1, 0, 0, 0] as [number, number, number, number],
      active: true,
    };
    const v = sm.sampleDevice(9, 116, dev, OPTS);
    expect(v.eye[2]).toBeCloseTo(2.9 - 0.059, 5);
    const f = fwd(v.q);
    expect(Math.asin(f[2]) / DEG).toBeCloseTo(-90 + 0.79 / DEG, 3);
    expect(quatRotate(v.q, [0, 0, 1])[2]).toBeGreaterThan(0);
    deviceViewFlags.model = false;
    try {
      // the unit 25 model used the device quaternion: level and upside down
      const old = sm.sampleDevice(9, 116, dev, OPTS);
      expect(quatRotate(old.q, [0, 0, 1])[2]).toBeLessThan(-0.99);
    } finally {
      deviceViewFlags.model = true;
    }
  });

  it('device POV: a parked drone pans by the look yaw (unit 152); off restores the body yaw', () => {
    const r: RoundData = createMockRound(1);
    // park the drone (look samples only come while a drone is parked)
    const drone = r.devices.find((x) => x.entityId === String(0xf00c3000));
    if (!drone?.q) throw new Error('mock drone');
    for (let k = 1; k < drone.t.length; k++) {
      for (let c = 0; c < 3; c++) drone.pos[k * 3 + c] = drone.pos[c];
      for (let c = 0; c < 4; c++) drone.q[k * 4 + c] = drone.q[c];
    }
    r.tracks[0].lookAngles = {
      t: Float32Array.from([19, 21]),
      yaw: Float32Array.from([0.6, 0.6]),
      pitch: Float32Array.from([-0.1, -0.1]),
    };
    const sm = new ViewSampler(r);
    const snap = getSceneAt(r, 20);
    const d = deviceFor(snap, 0, sm.viewingAt(0, 20), 'auto');
    expect(d?.kind).toBe('drone');
    if (!d?.q) return;
    const body = Math.atan2(-fwd(d.q)[0], fwd(d.q)[1]);
    const head = (q: Quat) => Math.atan2(-fwd(q)[0], fwd(q)[1]);
    const v = sm.sampleDevice(0, 20, d, OPTS);
    expect(
      Math.abs(Math.atan2(Math.sin(head(v.q) - body - 0.6), Math.cos(head(v.q) - body - 0.6))),
    ).toBeLessThan(1e-4);
    deviceViewFlags.droneLookYaw = false;
    try {
      const old = sm.sampleDevice(0, 20, d, OPTS);
      expect(Math.abs(Math.atan2(Math.sin(head(old.q) - body), Math.cos(head(old.q) - body)))).toBeLessThan(
        1e-4,
      );
      expect(old.eye).toEqual(v.eye);
    } finally {
      deviceViewFlags.droneLookYaw = true;
    }
  });

  it('device POV: a pan held from before the drone drove off is dropped (unit 152)', () => {
    const r: RoundData = createMockRound(1);
    // one look sample early in the span; the mock drone then drives around
    r.tracks[0].lookAngles = {
      t: Float32Array.from([6]),
      yaw: Float32Array.from([0.6]),
      pitch: Float32Array.from([0]),
    };
    const sm = new ViewSampler(r);
    expect(sm.parkedSinceLook(0, 6.01, String(0xf00c3000))).toBe(true);
    expect(sm.parkedSinceLook(0, 30, String(0xf00c3000))).toBe(false);
    const d = deviceFor(getSceneAt(r, 30), 0, sm.viewingAt(0, 30), 'auto');
    if (!d?.q) throw new Error('mock drone');
    const v = sm.sampleDevice(0, 30, d, OPTS);
    expect(angleBetween(fwd(v.q), fwd(quatFromYawPitch(yawPitchFromQuat(d.q).yaw, 0)))).toBeLessThan(1e-4);
  });

  it('device POV: the eye on the model lens once registered (unit 152), the kind lens before and when off', () => {
    const r: RoundData = createMockRound(1);
    const id = '777000222';
    r.devices.push({
      entityId: id,
      kind: 'camera',
      gadget: 'camera',
      assetUid: '238373641466',
      t: Float32Array.from([0]),
      pos: Float32Array.from([5, 5, 1]),
      q: Float32Array.from([0, 0, 0, 1]),
      spawn: 0,
    } as RoundData['devices'][number]);
    r.tracks[9].viewing = [{ start: 114, end: 120, entityId: id }];
    const sm = new ViewSampler(r);
    const dev = {
      entityId: id,
      kind: 'camera' as const,
      pos: [5, 5, 1] as Vec3,
      q: [0, 0, 0, 1] as Quat,
      active: true,
    };
    expect(sm.deviceViewKind(dev)).toBe('gadgetCamera');
    expect(sm.deviceAssetUid(id)).toBe('238373641466');
    expect(sm.sampleDevice(9, 116, dev, OPTS).eye).toEqual([5, 5, 1.09]);
    registerDeviceLens('238373641466', { lens: [0, -0.078, 0.077] });
    try {
      const v = sm.sampleDevice(9, 116, dev, OPTS);
      expect(v.eye[1]).toBeCloseTo(5 - 0.078, 6);
      expect(v.eye[2]).toBeCloseTo(1.077, 6);
      expect(v.fovDeg).toBe(OPTS.fovDeg);
      deviceViewFlags.lens = false;
      expect(sm.sampleDevice(9, 116, dev, OPTS).eye).toEqual([5, 5, 1.09]);
    } finally {
      deviceViewFlags.lens = true;
      clearDeviceLenses();
    }
  });

  it('missing players and smoothing off', () => {
    expect(s.sample(42, 60, OPTS)).toBeNull();
    const raw = s.sample(0, 50, { ...OPTS, eyeSmoothingMs: 0 });
    const eye = s.rawEye(0, 50);
    expect(raw?.eye[0]).toBeCloseTo(eye?.[0] ?? 0, 6);
  });
});
