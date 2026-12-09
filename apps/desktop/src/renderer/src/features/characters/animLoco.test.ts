/**
 * Unit 49: clip locomotion — direction / speed blending, the foot phase read from the replay's foot IK,
 * the locomotion pose on a skeleton with rotated binds (feet onto the replay targets, weapon held,
 * operator size), the death clip hand-over to the procedural fall and the procedural fallbacks.
 */
import {
  ANIM_CLIP_MAGIC,
  type AnimLibrary,
  type AnimLocoClip,
  type BoneInfo,
  createMockRound,
  mockBones,
  type Quat,
  type Vec3,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { AnimLibraryStore } from './anim';
import {
  animatePose,
  deathPose,
  directionWeights,
  footMarks,
  footPhase,
  LocoLibraryPoll,
  locoPose,
  setBlend,
  sizeRatio,
} from './animLoco';
import { newDriveState } from './drive';
import { qmul, qrot, qx, qz, vdist } from './math3';
import { defaultRigInput, type RigInput, solveRig } from './rig';
import { B, resolveSkeleton } from './skeleton';

// ── helpers ──

function rotatedBones(): BoneInfo[] {
  return mockBones().map((b, i) => {
    const q = qmul(qz(0.7 * i + 0.3), qx(0.4 * (i % 5) - 0.9));
    const p = b.bindPos as Vec3;
    const c0 = qrot(q, [1, 0, 0]);
    const c1 = qrot(q, [0, 1, 0]);
    const c2 = qrot(q, [0, 0, 1]);
    const t = [0, 1, 2].map(
      (k) => -([c0, c1, c2][k][0] * p[0] + [c0, c1, c2][k][1] * p[1] + [c0, c1, c2][k][2] * p[2]),
    );
    return {
      ...b,
      inverseBind: [
        c0[0],
        c1[0],
        c2[0],
        0,
        c0[1],
        c1[1],
        c2[1],
        0,
        c0[2],
        c1[2],
        c2[2],
        0,
        t[0],
        t[1],
        t[2],
        1,
      ],
    };
  });
}

const sk = resolveSkeleton(rotatedBones(), 1.728);

function bindLocal(name: string): Quat {
  const i = sk.byName.get(name) as number;
  const b = sk.bones[i];
  const pq = b.parent >= 0 ? sk.bones[b.parent].bindQ : ([0, 0, 0, 1] as Quat);
  return qmul([-pq[0], -pq[1], -pq[2], pq[3]], b.bindQ);
}

/** Packed clip (contract layout) holding the bind pose; `swing` bends both thighs over time. */
function bindClip(duration: number, swing = 0): Uint8Array {
  const parts: number[] = [];
  const u8 = (v: number) => parts.push(v & 0xff);
  const u16 = (v: number) => {
    u8(v);
    u8(v >> 8);
  };
  const dv = new DataView(new ArrayBuffer(4));
  const u32 = (v: number) => {
    dv.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
  const f32 = (v: number) => {
    dv.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
  const tracks = sk.bones.map((b) => {
    const name = b.name ?? '';
    const q0 = bindLocal(name);
    const legs = /UpLeg$/.test(name) && swing;
    const keys = legs ? [q0, qmul(q0, qx(name.startsWith('Left') ? swing : -swing)), q0] : [q0];
    return {
      bone: b.hash >>> 0,
      ticks: legs ? [0, Math.round(60 * duration), Math.round(120 * duration)] : [0],
      keys,
    };
  });
  u32(ANIM_CLIP_MAGIC);
  f32(duration);
  u16(tracks.length);
  u16(120);
  for (const t of tracks) {
    u32(t.bone);
    u8(0);
    u8(0);
    u16(t.ticks.length);
    for (const k of t.ticks) u16(k);
    while (parts.length % 4) u8(0);
    for (const v of t.keys) for (const x of v) f32(x);
  }
  return Uint8Array.from(parts);
}

const loco = (
  set: AnimLocoClip['set'],
  gait: AnimLocoClip['gait'],
  dir: number,
  speed: number,
  clip: number,
): AnimLocoClip => ({ set, gait, dir, speed, lead: 0, lift: 0, clip });

function library(): AnimLibraryStore {
  const clips = [bindClip(0.5), bindClip(1, 0.5), bindClip(0.67)];
  let offset = 0;
  const infos = clips.map((c, i) => {
    const info = {
      uid: String(i + 1),
      name: `c${i}`,
      duration: [0.5, 1, 0.67][i],
      offset,
      length: c.length,
      tracks: sk.bones.length,
      phases: [0],
    };
    offset += c.length;
    return info;
  });
  const bin = new Uint8Array(offset);
  for (const [i, c] of clips.entries()) bin.set(c, infos[i].offset);
  const lib: AnimLibrary = {
    format: 'r6-anims',
    version: 2,
    builtAt: '',
    bin: 'clips.bin',
    clips: infos,
    melee: [],
    locomotion: [
      loco('stand', 'idle', 0, 0, 0),
      loco('stand', 'walk', 0, 1, 1),
      loco('crouch', 'idle', 0, 0, 0),
      loco('prone', 'idle', 0, 0, 0),
    ],
    actions: [{ action: 'death', clip: 2 }],
    reference: { hips: sk.canon[B.Hips][2] },
  };
  return AnimLibraryStore.from(lib, bin);
}

const SPEEDS: AnimLocoClip[] = [
  loco('stand', 'idle', 0, 0, 0),
  loco('stand', 'walk', 0, 1.0, 1),
  loco('stand', 'walk', 90, 1.0, 2),
  loco('stand', 'walk', 180, 0.9, 3),
  loco('stand', 'walk', -90, 1.0, 4),
  loco('stand', 'run', 0, 2.2, 5),
  loco('stand', 'run', 90, 2.2, 6),
  loco('stand', 'run', 180, 2.2, 7),
  loco('stand', 'run', -90, 2.2, 8),
  loco('stand', 'sprint', 0, 3.9, 9),
];
const speedLib = { locomotion: SPEEDS } as AnimLibrary;
const pick = (r: { clip: AnimLocoClip; w: number }[]) =>
  Object.fromEntries(r.map((x) => [`${x.clip.gait}${x.clip.dir}`, Math.round(x.w * 100) / 100]));

// ── tests ──

describe('clip selection', () => {
  it('splits a gait between the two nearest directions (wrapping through ±180)', () => {
    const walk = SPEEDS.filter((c) => c.gait === 'walk').sort((a, b) => a.dir - b.dir);
    const w45 = directionWeights(walk, 45) ?? [];
    expect(w45.map(([c, w]) => [c.dir, w])).toEqual([
      [0, 0.5],
      [90, 0.5],
    ]);
    const back = directionWeights(walk, -135) ?? [];
    expect(back.map(([c]) => c.dir).sort()).toEqual([-90, 180]);
    expect(back.every(([, w]) => Math.abs(w - 0.5) < 1e-9)).toBe(true);
    expect(directionWeights(walk, 0)).toEqual([[walk[1], 1]]);
    // a single-direction gait (sprint) only near its direction
    const sprint = SPEEDS.filter((c) => c.gait === 'sprint');
    expect(directionWeights(sprint, 30)).toEqual([[sprint[0], 1]]);
    expect(directionWeights(sprint, 90)).toBeNull();
  });

  it('blends idle → walk → run → sprint by speed at the heading', () => {
    expect(pick(setBlend(speedLib, 'stand', 0, 0))).toEqual({ idle0: 1 });
    expect(pick(setBlend(speedLib, 'stand', 1.0, 0))).toEqual({ walk0: 1 });
    expect(pick(setBlend(speedLib, 'stand', 1.6, 0))).toEqual({ walk0: 0.5, run0: 0.5 });
    expect(pick(setBlend(speedLib, 'stand', 6, 0))).toEqual({ sprint0: 1 });
    // strafing right fast: no sprint sideways, run takes over
    expect(pick(setBlend(speedLib, 'stand', 4, 90))).toEqual({ run90: 1 });
    // a slow shuffle is mostly walk already (the foot phase rate-matches it)
    const slow = pick(setBlend(speedLib, 'stand', 0.4, 0));
    expect(slow.walk0).toBeGreaterThan(0.5);
    expect(slow.idle0 + slow.walk0).toBeCloseTo(1, 5);
  });
});

describe('foot phase from the replay', () => {
  it('interpolates between alternating foot-lead extremes, undefined outside strides', () => {
    const m = { t: Float64Array.from([1, 1.3, 1.6, 3]), half: Uint8Array.from([0, 1, 0, 1]) };
    expect(footPhase(m, 1.15)).toBeCloseTo(0.25, 9);
    expect(footPhase(m, 1.45)).toBeCloseTo(0.75, 9);
    expect(footPhase(m, 0.5)).toBeUndefined();
    expect(footPhase(m, 2)).toBeUndefined(); // 1.4 s gap: not a stride
    expect(footPhase(null, 1.2)).toBeUndefined();
  });

  it('finds alternating left / right leads in a walking IK track (mock round)', () => {
    const round = createMockRound(3);
    const marks = round.players.map((_, i) => footMarks(round, i)).find((m) => m && m.t.length > 6);
    expect(marks).toBeTruthy();
    if (!marks) return;
    for (let i = 1; i < marks.t.length; i++) {
      expect(marks.t[i]).toBeGreaterThan(marks.t[i - 1]);
      expect(marks.half[i]).not.toBe(marks.half[i - 1]);
    }
    // cached per round
    expect(
      footMarks(
        round,
        round.players.findIndex((_, i) => footMarks(round, i) === marks),
      ),
    ).toBe(marks);
  });
});

describe('locomotion pose', () => {
  const store = library();
  const input = (o: Partial<RigInput> = {}): RigInput => ({ ...defaultRigInput(), ...o });

  it('plays the clips with the weapon held and the feet on the replay targets', () => {
    const feet = { l: [-0.12, 0.25, 0.1] as Vec3, r: [0.12, -0.2, 0.12] as Vec3 };
    const st = newDriveState();
    const pose = locoPose(sk, input({ speed: 1, feet }), { store, time: 3, phase: 0.3, st });
    expect(pose).not.toBeNull();
    if (!pose) return;
    expect(st.phase).toBe(0.3);
    expect(vdist(pose.deltas[B.LeftFoot].p, feet.l)).toBeLessThan(0.01);
    expect(vdist(pose.deltas[B.RightFoot].p, feet.r)).toBeLessThan(0.01);
    expect(pose.weapon).not.toBeNull();
    // the eye stays near the skeleton's standing eye
    expect(Math.abs(pose.eye[2] - sk.eye[2])).toBeLessThan(0.25);
  });

  it('integrates the phase from distance without replay feet, and scales with the operator', () => {
    const st = newDriveState();
    st.dt = 0.1;
    locoPose(sk, input({ speed: 1 }), { store, time: 3, st });
    // 0.1 s at 1 m/s over a 1 m stride (walk 1 m/s × 1 s) → +0.1
    expect(st.phase).toBeCloseTo(0.1, 6);
    expect(sizeRatio(sk, store.lib as AnimLibrary)).toBeCloseTo(1, 9);
  });

  it('aims: view pitch raises the head, yaw turns it', () => {
    const level = locoPose(sk, input(), { store, time: 0, phase: 0 });
    const up = locoPose(sk, input({ aimPitch: 0.5 }), { store, time: 0, phase: 0 });
    const left = locoPose(sk, input({ aimYaw: 0.6 }), { store, time: 0, phase: 0 });
    const fwd = (p: typeof level) => qrot(p?.deltas[B.Head].q ?? [0, 0, 0, 1], [0, 1, 0]);
    expect(fwd(up)[2]).toBeGreaterThan(fwd(level)[2] + 0.3);
    expect(Math.abs(fwd(left)[0] - fwd(level)[0])).toBeGreaterThan(0.3);
  });

  it('death: the game clip with the weapon in hand, then the procedural fall from its last pose', () => {
    const alive = (i: RigInput) => solveRig(sk, i);
    const mid = deathPose(sk, input({ deadFor: 0.3 }), { store, time: 0 }, alive);
    expect(mid?.weapon).not.toBeNull();
    const down = deathPose(sk, input({ deadFor: 3, fallDir: 0 }), { store, time: 0 }, alive);
    expect(down).not.toBeNull();
    expect(down?.deltas[B.Head].p[2] ?? 9).toBeLessThan(0.5);
    // lying deaths stay procedural
    expect(deathPose(sk, input({ deadFor: 1, prone: 1 }), { store, time: 0 }, alive)).toBeNull();
  });

  it('falls back to the procedural rig without locomotion or an asset skeleton; DBNO blends over', () => {
    const empty = AnimLibraryStore.from({ ...(store.lib as AnimLibrary), locomotion: [] }, new Uint8Array(0));
    expect(animatePose(sk, input(), { store: empty, time: 0 })).toBeNull();
    expect(animatePose(resolveSkeleton(), input(), { store, time: 0 })).toBeNull();
    const up = animatePose(sk, input(), { store, time: 0, phase: 0 });
    const down = animatePose(sk, input({ dbno: 1 }), { store, time: 0, phase: 0 });
    expect(up && down).toBeTruthy();
    expect(down?.deltas[B.Hips].p[2] ?? 9).toBeLessThan((up?.deltas[B.Hips].p[2] ?? 0) - 0.3);
  });
});

describe('library fetch for locomotion', () => {
  it('unit 92: no fetch while the round load waits for the library; bounded retries after it found none', async () => {
    const real = { ...createMockRound(1), file: 'C:/replays/r.rec' };
    let fetches = 0;
    const store = new AnimLibraryStore(async () => {
      fetches++;
      return null;
    });
    const poll = new LocoLibraryPoll(3, 1000);
    let resolve!: (ok: boolean) => void;
    poll.waitFor(
      real,
      new Promise<boolean>((r) => {
        resolve = r;
      }),
    );
    poll.poll(store, real, true, 0);
    expect(fetches).toBe(0);
    resolve(false);
    await new Promise((r) => setTimeout(r, 0));
    // the retries start over, the first one retryMs after the wait ended
    poll.poll(store, real, true, 2000);
    poll.poll(store, real, true, 2500);
    expect(fetches).toBe(0);
    poll.poll(store, real, true, 3000);
    expect(fetches).toBe(1);
    await new Promise((r) => setTimeout(r, 0));
    for (let now = 4000; now <= 20_000; now += 1000) {
      poll.poll(store, real, true, now);
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(fetches).toBe(3);
  });

  it('real rounds only, once the characters are loaded, bounded, and re-reads a library without locomotion', async () => {
    const real = { ...createMockRound(1), file: 'C:/replays/r.rec' };
    const mock = createMockRound(1);
    let fetches = 0;
    let json: AnimLibrary | null = null;
    const store = new AnimLibraryStore(async (url) => {
      fetches++;
      if (!json) return null;
      return url.endsWith('library.json')
        ? new TextEncoder().encode(JSON.stringify(json)).buffer
        : new ArrayBuffer(8);
    });
    const poll = new LocoLibraryPoll(3, 1000);
    poll.poll(store, mock, true, 0);
    poll.poll(store, real, false, 0);
    expect(fetches).toBe(0);
    expect(store.state).toBe('idle');
    // missing: three fetches 1 s apart, then no more for this round
    for (let now = 0; now <= 10_000; now += 500) {
      poll.poll(store, real, true, now);
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(fetches).toBe(3);
    expect(store.state).toBe('missing');
    // a library built before version 2 (no locomotion) is re-read on the next round until one has it
    const lib = library().lib as AnimLibrary;
    json = { ...lib, version: 1, locomotion: undefined };
    const next = { ...real };
    poll.poll(store, next, true, 20_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.ready).toBe(true);
    expect(store.lib?.locomotion).toBeUndefined();
    json = lib;
    poll.poll(store, next, true, 20_500);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.ready).toBe(true);
    expect(store.lib?.locomotion).toBeUndefined();
    poll.poll(store, next, true, 21_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.lib?.locomotion?.length).toBe(4);
    // unit 51: a version-2 library (locomotion, no death machine) is re-read too, until one has it
    json = { ...lib, deaths: [] };
    poll.poll(store, next, true, 22_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.lib?.deaths).toEqual([]);
    const n = fetches;
    poll.poll(store, next, true, 60_000);
    expect(fetches).toBe(n);
    // unit 54: a version-3 library (deaths, no first-person section) is re-read on the next round until one has it
    const fp: AnimLibrary['fp'] = {
      skeleton: { uid: '1', hash: [], parent: [], t: [], q: [] },
      bones: { camera: 1, weapon: 2, weapon3p: 3 },
      clips: {},
      melee: [],
    };
    json = { ...lib, deaths: [], fp };
    const third = { ...real };
    poll.poll(store, third, true, 70_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(store.lib?.fp).toBeDefined();
    const m = fetches;
    poll.poll(store, third, true, 80_000);
    expect(fetches).toBe(m);
  });
});
