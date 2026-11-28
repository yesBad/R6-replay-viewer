/**
 * Unit 51: death-machine clip selection from the kill (cause, posture, motion, hit side, headshot), the
 * variant pick, the DBNO state from the replay events, and the death / DBNO / revive poses on a skeleton.
 */
import {
  ANIM_CLIP_MAGIC,
  type AnimDeathClip,
  type AnimLibrary,
  mockBones,
  type RoundData,
  type Vec3,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { AnimLibraryStore } from './anim';
import {
  actionStats,
  animActionsHook,
  type DeathInfo,
  deathCandidates,
  deathClipPose,
  deathInfo,
  downPose,
  downStateAt,
  hitSide,
  killCause,
  pickVariant,
  reviveTail,
  sectorWeights,
  selectDeath,
} from './animActions';
import { animatePose } from './animLoco';
import { defaultRigInput, type RigInput, solveRig } from './rig';
import { B, resolveSkeleton } from './skeleton';
import { buildTimeline } from './timeline';

const sk = resolveSkeleton(mockBones(), 1.728);

/** Packed clip: bind rotations on every bone, the Hips moving through `hips` keys ([tick, position]). */
function clip(duration: number, hips: [number, Vec3][]): Uint8Array {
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
  const tracks = sk.bones.map((b) => ({ bone: b.hash >>> 0, kind: 0, ticks: [0], values: [0, 0, 0, 1] }));
  const hipsHash = sk.bones[sk.byName.get('Hips') as number].hash >>> 0;
  tracks.push({ bone: hipsHash, kind: 1, ticks: hips.map(([k]) => k), values: hips.flatMap(([, p]) => p) });
  u32(ANIM_CLIP_MAGIC);
  f32(duration);
  u16(tracks.length);
  u16(120);
  for (const t of tracks) {
    u32(t.bone);
    u8(t.kind);
    u8(0);
    u16(t.ticks.length);
    for (const k of t.ticks) u16(k);
    while (parts.length % 4) u8(0);
    for (const v of t.values) f32(v);
  }
  return Uint8Array.from(parts);
}

const STAND: Vec3 = [0, 0, 1.01];
const LYING: Vec3 = [0, 0.2, 0.15];
const CLIPS: [number, [number, Vec3][], number[]][] = [
  [1, [[0, STAND]], [0]], // 0 stand idle
  [1, [[0, STAND]], [0]], // 1 stand walk
  [0.67, [[0, STAND]], [0]], // 2 DefaultDeath
  [
    2,
    [
      [0, STAND],
      [240, [0, 0.6, 0.2]],
    ],
    [0],
  ], // 3 lands forward
  [
    2,
    [
      [0, STAND],
      [240, [0, -0.6, 0.2]],
    ],
    [0],
  ], // 4 lands backward
  [
    2,
    [
      [0, [0, 0, 0.95]],
      [240, LYING],
    ],
    [0],
  ], // 5 DBNO entry
  [1, [[0, LYING]], [0]], // 6 DBNO idle
  [1, [[0, [0.05, 0.2, 0.15]]], [0]], // 7 crawl forward
  [
    4,
    [
      [0, LYING],
      [480, [0, -0.2, 0.4]],
    ],
    [0, 0.133, 2.867, 4],
  ], // 8 revive (phase 3 at 2.867 s)
  [
    2,
    [
      [0, [0, 0, 0.2]],
      [240, [0, 0.1, 0.12]],
    ],
    [0],
  ], // 9 prone death
];

const death = (o: Partial<AnimDeathClip> & { clip: number; fall: number }): AnimDeathClip => ({
  travel: 0.6,
  rest: 0.2,
  state: `s${o.clip}`,
  ...o,
});

function library(withV3 = true): AnimLibraryStore {
  const bytes = CLIPS.map(([d, h]) => clip(d, h));
  let offset = 0;
  const infos = bytes.map((c, i) => {
    const info = {
      uid: String(i + 1),
      name: `c${i}`,
      duration: CLIPS[i][0],
      offset,
      length: c.length,
      tracks: sk.bones.length + 1,
      phases: CLIPS[i][2],
    };
    offset += c.length;
    return info;
  });
  const bin = new Uint8Array(offset);
  for (const [i, c] of bytes.entries()) bin.set(c, infos[i].offset);
  const lib: AnimLibrary = {
    format: 'r6-anims',
    version: withV3 ? 3 : 2,
    builtAt: '',
    bin: 'clips.bin',
    clips: infos,
    melee: [],
    locomotion: [
      { set: 'stand', gait: 'idle', dir: 0, speed: 0, lead: 0, lift: 0, clip: 0 },
      { set: 'stand', gait: 'walk', dir: 0, speed: 1, lead: 0, lift: 0, clip: 1 },
    ],
    actions: [{ action: 'death', clip: 2 }],
    reference: { hips: 1.01 },
  };
  if (withV3) {
    lib.actions?.push(
      { action: 'dbnoEntry', posture: 'stand', clip: 5 },
      { action: 'dbnoIdle', clip: 6 },
      { action: 'dbnoCrawl', dir: 0, clip: 7 },
      { action: 'revive', clip: 8 },
    );
    lib.deaths = [
      death({ cause: 'bullet', posture: 'stand', zone: 'upperBody', motion: 'still', fall: 0, clip: 3 }),
      death({ cause: 'bullet', posture: 'stand', zone: 'upperBody', motion: 'still', fall: 180, clip: 4 }),
      death({ cause: 'bullet', posture: 'stand', zone: 'head', motion: 'still', fall: 170, clip: 4 }),
      death({
        cause: 'bullet',
        posture: 'crouch',
        side: 'back',
        zone: 'chest',
        motion: 'still',
        fall: 0,
        clip: 3,
      }),
      death({
        cause: 'bullet',
        posture: 'crouch',
        side: 'front',
        zone: 'chest',
        motion: 'still',
        fall: 180,
        clip: 4,
      }),
      death({ cause: 'bullet', motion: 'fast', fall: 0, clip: 3 }),
      death({ cause: 'bullet', motion: 'backward', fall: 180, clip: 4 }),
      death({ cause: 'shotgun', side: 'front', fall: 180, clip: 4 }),
      death({ cause: 'shotgun', side: 'back', fall: 0, clip: 3 }),
      death({ cause: 'explosion', side: 'left', fall: 90, clip: 3 }),
      death({ cause: 'melee', fall: 0, rest: 0.72, clip: 2 }),
      death({ posture: 'prone', fall: 0, clip: 9 }),
      death({ posture: 'dbno', side: 'back', fall: 0, clip: 4 }),
    ];
    lib.deathParams = { moving: 1.5, fast: 3.01, backward: 90 };
  }
  return AnimLibraryStore.from(lib, bin);
}

const info = (o: Partial<DeathInfo> = {}): DeathInfo => ({
  t: 10,
  cause: 'bullet',
  posture: 'stand',
  headshot: false,
  speed: 0,
  moveYaw: 0,
  seed: 0,
  ...o,
});
const input = (o: Partial<RigInput> = {}): RigInput => ({ ...defaultRigInput(), ...o });
const hipsZ = (p: { deltas: { p: Vec3 }[] } | null) => p?.deltas[B.Hips].p[2] ?? Number.NaN;

describe('death selection', () => {
  it('cause from the kill weapon: shotgun class, explosive gadgets, melee hits; else bullets', () => {
    expect(killCause({ weaponName: 'M590A1' }, false)).toBe('shotgun');
    expect(killCause({ weaponName: 'NITRO CELL' }, false)).toBe('explosion');
    expect(killCause({ weaponName: 'IMPACT GRENADE' }, false)).toBe('explosion');
    expect(killCause({ weaponName: 'REMOTE GAS GRENADE' }, false)).toBe('bullet');
    expect(killCause({ weaponName: 'P12' }, false)).toBe('bullet');
    expect(killCause({}, false)).toBe('bullet');
    expect(killCause({ weaponName: 'P12' }, true)).toBe('melee');
  });

  it('hit side of the killer direction (HitReaction_HitSide quadrants)', () => {
    expect(hitSide(0)).toBe('front');
    expect(hitSide(Math.PI)).toBe('back');
    expect(hitSide(-3)).toBe('back');
    expect(hitSide(1.5)).toBe('right');
    expect(hitSide(-1.2)).toBe('left');
  });

  it('branches like the death machine: lying / DBNO, melee, shotgun by side, moving, stance and zone', () => {
    const lib = library().lib as AnimLibrary;
    const clips = (i: DeathInfo) => deathCandidates(lib, i).map((d) => d.state);
    expect(clips(info())).toEqual(['s3', 's4']);
    expect(clips(info({ headshot: true }))).toEqual(['s4']);
    expect(clips(info({ posture: 'crouch', side: 'back' }))).toEqual(['s3']);
    expect(clips(info({ posture: 'crouch', side: 'left' }))).toEqual(['s3', 's4']);
    expect(clips(info({ cause: 'shotgun', side: 'front' }))).toEqual(['s4']);
    expect(clips(info({ cause: 'explosion', side: 'right' }))).toEqual(['s3']);
    expect(clips(info({ cause: 'melee' }))).toEqual(['s2']);
    expect(clips(info({ posture: 'prone' }))).toEqual(['s9']);
    expect(clips(info({ posture: 'dbno' }))).toEqual(['s4']);
    // Moving: ≥ 3.01 m/s forward → Fast; backward (|yaw| > 90°) → death_Backward; slow (no clips) → still
    expect(clips(info({ speed: 3.5 }))).toEqual(['s3']);
    expect(clips(info({ speed: 2, moveYaw: 150 }))).toEqual(['s4']);
    expect(clips(info({ speed: 2 }))).toEqual(['s3', 's4']);
    expect(clips(info({ speed: 1.4, moveYaw: 150 }))).toEqual(['s3', 's4']);
    // v2 library: nothing to pick
    expect(deathCandidates(library(false).lib as AnimLibrary, info())).toEqual([]);
  });

  it('prefers the variants landing away from the killer, then a stable hash', () => {
    const c = [{ fall: 0 }, { fall: 170 }, { fall: -160 }, { fall: 90 }];
    expect(pickVariant(c, 180, 0)).toBe(c[1]);
    expect(pickVariant(c, 180, 1)).toBe(c[2]);
    expect(pickVariant(c, 0, 5)).toBe(c[0]);
    expect(pickVariant(c, undefined, 6)).toBe(c[2]);
    expect(pickVariant([], 0, 0)).toBeUndefined();
    const lib = library().lib as AnimLibrary;
    const i = info({ away: 180, t: 42 });
    const sel = selectDeath(lib, i);
    expect(sel?.state).toBe('s4');
    expect(selectDeath(lib, i)).toBe(sel);
    expect(animActionsHook().choices.find((x) => x.t === 42)?.state).toBe('s4');
  });

  it('reads the kill: stance, speed, killer side, headshot, DBNO (synthetic round)', () => {
    const f = (a: number[]) => Float32Array.from(a);
    const track = (x: number, y: number, stance: number) => ({
      t: f([0, 5, 9.9, 10, 20]),
      pos: f([x, y, 0, x, y, 0, x, y, 0, x, y, 0, x, y, 0]),
      bodyT: f([0]),
      bodyQ: f([0, 0, 0, 1]),
      view: { t: f([0]), stance: Uint8Array.from([stance]) },
      presence: [],
    });
    const round = {
      players: [{}, {}, {}],
      tracks: [track(0, 0, 1), track(0, 5, 0), track(3, 0, 0)],
      events: [
        { kind: 'kill', t: 10, killer: 1, victim: 0, headshot: true, teamkill: false, weaponName: 'M590A1' },
        { kind: 'dbno', t: 8, victim: 2 },
        { kind: 'kill', t: 12, killer: 1, victim: 2, headshot: false, teamkill: false },
      ],
    } as unknown as RoundData;
    const tl = buildTimeline(round);
    const a = deathInfo(round, tl, 0);
    // killer straight ahead (+Y, the body faces +Y): shot from the front, lands away = backward
    expect(a).toMatchObject({ cause: 'shotgun', posture: 'crouch', side: 'front', headshot: true });
    expect(Math.abs(a?.away ?? 0)).toBeCloseTo(180, 5);
    expect(a?.speed).toBeCloseTo(0, 5);
    expect(deathInfo(round, tl, 0)).toBe(a);
    expect(deathInfo(round, tl, 2)).toMatchObject({ posture: 'dbno' });
    expect(deathInfo(round, tl, 1)).toBeNull();
  });
});

describe('DBNO state', () => {
  const f = (a: number[]) => Float32Array.from(a);
  const round = {
    players: [{}],
    tracks: [
      {
        t: f([0]),
        pos: f([0, 0, 0]),
        bodyT: f([]),
        bodyQ: f([]),
        view: { t: f([0, 9.95]), stance: Uint8Array.from([1, 2]) },
      },
    ],
    events: [
      { kind: 'dbno', t: 10, victim: 0 },
      { kind: 'revive', t: 20, player: 0 },
      { kind: 'dbno', t: 30, victim: 0 },
    ],
  } as unknown as RoundData;
  const tl = buildTimeline(round);

  it('from the dbno event to the revive get-up, with the stance before the down', () => {
    expect(downStateAt(round, tl, 0, 9, 1.4)).toBeNull();
    expect(downStateAt(round, tl, 0, 12, 1.4)).toMatchObject({ t: 10, posture: 'crouch', revive: 20 });
    expect(downStateAt(round, tl, 0, 21, 1.4)?.revive).toBe(20);
    expect(downStateAt(round, tl, 0, 21.5, 1.4)).toBeNull();
    expect(downStateAt(round, tl, 0, 31, 1.4)).toMatchObject({ t: 30, revive: undefined });
    expect(reviveTail(library().lib)).toBeCloseTo(4 - 2.867 + 0.3, 3);
    expect(reviveTail(null)).toBe(0.6);
  });
});

describe('death / DBNO / revive poses', () => {
  const store = library();
  const alive = (i: RigInput) => solveRig(sk, i);

  it('death: the selected clip blended in, held on its last frame, the weapon dropped', () => {
    const ctx = { store, time: 0, death: info({ away: 0 }) };
    const mid = deathClipPose(sk, input({ deadFor: 1 }), ctx, alive);
    expect(hipsZ(mid)).toBeGreaterThan(0.3);
    expect(hipsZ(mid)).toBeLessThan(0.9);
    const end = deathClipPose(sk, input({ deadFor: 6 }), ctx, alive);
    expect(hipsZ(end)).toBeCloseTo(0.2, 2);
    // lands forward (away from a killer behind)
    expect(end?.deltas[B.Hips].p[1] ?? 0).toBeCloseTo(0.6, 2);
    expect(end?.weapon?.p[2]).toBeCloseTo(0.035, 3);
    // in the right hand at first
    expect(deathClipPose(sk, input({ deadFor: 0.1 }), ctx, alive)?.weapon?.p[2] ?? 0).toBeGreaterThan(0.6);
    expect(
      deathClipPose(sk, input({ deadFor: 1 }), { store: library(false), time: 0, death: info() }, alive),
    ).toBeNull();
    expect(deathClipPose(sk, input({ deadFor: 1 }), { store, time: 0, death: null }, alive)).toBeNull();
    // the melee DefaultDeath ends standing (the game's ragdoll lead-in): left to unit 49's clip + fall
    const melee = info({ cause: 'melee' });
    expect(selectDeath(store.lib as AnimLibrary, melee)?.clip).toBe(2);
    expect(deathClipPose(sk, input({ deadFor: 1 }), { store, time: 0, death: melee }, alive)).toBeNull();
  });

  it('DBNO crawl: one state per quadrant, switched at ±45° / ±135° with a ±10° crossfade', () => {
    const crawl = [-90, 0, 90, 180].map((dir) => ({ dir }));
    const w = (d: number) =>
      (sectorWeights(crawl, d) ?? []).map(([c, x]) => [c.dir, Math.round(x * 100) / 100]);
    expect(w(0)).toEqual([[0, 1]]);
    expect(w(30)).toEqual([[0, 1]]);
    expect(w(45)).toEqual([
      [0, 0.5],
      [90, 0.5],
    ]);
    expect(w(50)).toEqual([
      [0, 0.25],
      [90, 0.75],
    ]);
    expect(w(60)).toEqual([[90, 1]]);
    expect(w(-170)).toEqual([[180, 1]]);
    expect(w(-140)).toEqual([
      [180, 0.75],
      [-90, 0.25],
    ]);
    expect(sectorWeights([], 0)).toBeNull();
  });

  it('DBNO: entry clip from the down event, then idle / crawl; revive aligned on its phase 3', () => {
    const down = { t: 10, posture: 'stand' as const, seed: 0, revive: 30 };
    const live = () => solveRig(sk, input());
    const at = (time: number, o: Partial<RigInput> = {}) =>
      downPose(sk, input(o), { store, time, down }, live);
    expect(hipsZ(at(9))).toBeNaN();
    expect(hipsZ(at(11))).toBeGreaterThan(0.4);
    expect(hipsZ(at(11))).toBeLessThan(0.9);
    expect(hipsZ(at(13))).toBeCloseTo(0.15, 3);
    // crawling: the crawl cycle (Hips offset in x) fades in with speed
    expect(at(13, { speed: 1 })?.deltas[B.Hips].p[0] ?? 0).toBeCloseTo(0.05, 3);
    // the revive clip starts 2.867 s before the revive event and is half-way up 1 s after it
    expect(hipsZ(at(30 - 2.867 + 0.5))).toBeCloseTo(0.15 + 0.25 * (0.5 / 4), 2);
    expect(hipsZ(at(31))).toBeCloseTo(0.15 + 0.25 * (3.867 / 4), 2);
    // after the clip: blended into the live (standing) pose
    expect(hipsZ(at(30 + 1.133 + 0.31))).toBeCloseTo(hipsZ(live()), 3);
    expect(downPose(sk, input(), { store: library(false), time: 13, down }, live)).toBeNull();
  });

  it('animatePose: death and DBNO clips with the switch on, the unit-49 path with it off', () => {
    const ctx = { store, time: 0, death: info({ away: 0 }) };
    const act: { clips: number; phase: 'feet' | 'distance'; action?: 'death' | 'down' } = {
      clips: 0,
      phase: 'feet',
    };
    const clipDeath = animatePose(sk, input({ deadFor: 6 }), ctx, act);
    expect(act.action).toBe('death');
    expect(hipsZ(clipDeath)).toBeCloseTo(0.2, 2);
    actionStats.enabled = false;
    try {
      const old = animatePose(sk, input({ deadFor: 6 }), ctx, act);
      expect(act.action).toBeUndefined();
      expect(hipsZ(old)).not.toBeCloseTo(0.2, 2);
    } finally {
      actionStats.enabled = true;
    }
    const downCtx = { store, time: 13, down: { t: 10, posture: 'stand' as const, seed: 0 } };
    expect(hipsZ(animatePose(sk, input({ dbno: 1 }), downCtx, act))).toBeCloseTo(0.15, 3);
    expect(act.action).toBe('down');
  });
});
