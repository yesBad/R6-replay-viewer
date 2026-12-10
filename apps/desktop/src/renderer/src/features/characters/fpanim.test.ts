/**
 * Unit 54: first-person clip layers on a synthetic FP skeleton (root → camera bone → weapon socket): the
 * hip / aimed base and the sight centring, the fire kick relative to its first key, the reload aligned on
 * its ammo event, the sprint gate and loop, the per-hero weapon store and its pistol fallback.
 */
import {
  ANIM_CLIP_MAGIC,
  ANIM_EVENT_AMMO,
  type AnimClipInfo,
  type AnimFpLibrary,
  type AnimLibrary,
  type FpAnimAsset,
  type RoundData,
  type Vec3,
} from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { adsPolishHook } from './adsPolish';
import { AnimLibraryStore } from './anim';
import {
  addLocal,
  ammoEvent,
  bindLocal,
  EYE_RELIEF_MIN,
  FP_ROLE_PLACEHOLDER,
  FpAnimStore,
  type FpFrame,
  fpRig,
  newLocal,
  overrideWeight,
  reloadClipAt,
  sampleLocal,
  solveFp,
  sprintAt,
  sprintClipTime,
} from './fpanim';

const CAMERA = 0xa9cefd4a;
const WEAPON = 0xdf9a0d3a;
const ARM = 0x1234;

type Track = { bone: number; kind: 0 | 1; ticks: number[]; values: number[] };

/** Packed clip (R6AC). */
function pack(duration: number, tracks: Track[]): Uint8Array {
  const out: number[] = [];
  const dv = new DataView(new ArrayBuffer(4));
  const u8 = (v: number) => out.push(v & 0xff);
  const u16 = (v: number) => {
    u8(v);
    u8(v >> 8);
  };
  const u32 = (v: number) => {
    dv.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
  const f32 = (v: number) => {
    dv.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) u8(dv.getUint8(i));
  };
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
    while (out.length % 4) u8(0);
    for (const v of t.values) f32(v);
  }
  return Uint8Array.from(out);
}

/** Clip moving the weapon socket through `[seconds, position]` keys. */
const weaponClip = (duration: number, keys: [number, Vec3][]): Uint8Array =>
  pack(duration, [
    {
      bone: WEAPON,
      kind: 1,
      ticks: keys.map(([s]) => Math.round(s * 120)),
      values: keys.flatMap(([, p]) => p),
    },
  ]);

const HIP: Vec3 = [0.1, 0.3, -0.15];
const ADS: Vec3 = [0, 0.3, -0.08];
const KICK: Vec3 = [0.1, 0.27, -0.13];
const RELOAD_MID: Vec3 = [0.2, 0.1, -0.3];
/** Unit 56: a draw pose (weapon low) and the generic hip placeholder parked behind the eye. */
const DRAW_LOW: Vec3 = [0.15, 0.2, -0.5];
const PARKED: Vec3 = [0.078, -0.222, -0.324];

const skeleton: AnimFpLibrary['skeleton'] = {
  uid: '1',
  hash: [1, CAMERA, WEAPON, ARM],
  parent: [-1, 0, 1, 0],
  t: [0, 0, 0, 0, 0, 1.5, ...HIP, 0.2, 0, 1.3],
  q: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
};

interface Built {
  bin: Uint8Array;
  clips: AnimClipInfo[];
}
function bundle(list: [string, Uint8Array, Partial<AnimClipInfo>?][]): Built {
  const clips: AnimClipInfo[] = [];
  const parts: Uint8Array[] = [];
  let offset = 0;
  for (const [name, bytes, extra] of list) {
    clips.push({
      uid: String(clips.length + 1),
      name,
      duration: 0,
      offset,
      length: bytes.length,
      tracks: 1,
      phases: [0],
      ...extra,
    });
    parts.push(bytes);
    offset += bytes.length;
  }
  const bin = new Uint8Array(offset);
  let o = 0;
  for (const p of parts) {
    bin.set(p, o);
    o += p.length;
  }
  return { bin, clips };
}

function fixture(weaponClips: 'rifle' | 'pistol' | 'selfHip' = 'rifle') {
  const gen = bundle([
    [
      'fp_fireHip',
      weaponClip(1, [
        [0, [0, 0, 0]],
        [0.1, [0, -0.03, 0.02]],
        [1, [0, 0, 0]],
      ]),
    ],
    ['fp_sprint', weaponClip(9.8, [[0, HIP]]), { duration: 9.8, phases: [0, 7.63, 9.8] }],
  ]);
  const fp: AnimFpLibrary = {
    skeleton,
    bones: { camera: CAMERA, weapon: WEAPON, weapon3p: 0x02325860 },
    clips: { fireHip: 0, sprint: 1 },
    melee: [],
    sprintSpeed: 4.5,
  };
  const lib: AnimLibrary = {
    format: 'r6-anims',
    version: 4,
    builtAt: '',
    bin: 'x',
    clips: gen.clips,
    melee: [],
    fp,
  };
  const store = AnimLibraryStore.from(lib, gen.bin);
  const hipFire = weaponClip(1, [
    [0, HIP],
    [0.1, KICK],
    [1, HIP],
  ]);
  const own = bundle([
    ['hip', weaponClip(1 / 30, [[0, HIP]])],
    ['ads', weaponClip(1 / 30, [[0, ADS]])],
    [
      'reload',
      weaponClip(3, [
        [0, HIP],
        [1.5, RELOAD_MID],
        [3, HIP],
      ]),
      { duration: 3, events: [{ t: 2, id: ANIM_EVENT_AMMO }] },
    ],
    ['fireHip', hipFire],
    ['fireAds', weaponClip(1, [[0, ADS]])],
    [
      'draw',
      weaponClip(1, [
        [0, DRAW_LOW],
        [1, HIP],
      ]),
      { duration: 1 },
    ],
    ['hip', weaponClip(1 / 30, [[0, PARKED]]), { uid: String(FP_ROLE_PLACEHOLDER.hip) }],
  ]);
  const roles =
    weaponClips === 'rifle'
      ? { hip: 0, ads: 1, reload: 2, draw: 5 }
      : weaponClips === 'selfHip'
        ? { hip: 6, ads: 1, reload: 2 }
        : { reload: 2, fireHip: 3, fireAds: 4 };
  const asset: FpAnimAsset = {
    format: 'r6-fpanim',
    version: 1,
    builtAt: '',
    bin: 'fpanim.bin',
    clips: own.clips,
    weapons: [{ itemUid: '77', slot: 2, clips: roles }],
  };
  const heroes = FpAnimStore.from('9', asset, own.bin);
  const rig = fpRig(fp);
  if (!rig) throw new Error('rig');
  return { lib, fp, store, heroes, rig };
}

const frame = (f: Partial<FpFrame>): FpFrame => ({
  t: 0,
  ads: 0,
  speed: 0,
  gait: 0,
  sprint: { time: -1, weight: 0 },
  sightHeight: 0.08,
  ...f,
});

const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-5) => {
  for (let i = 0; i < b.length; i++) expect(a[i]).toBeCloseTo(b[i], -Math.log10(eps));
};

describe('fp rig and pose ops', () => {
  it('needs the camera and weapon bones', () => {
    const { fp, rig } = fixture();
    expect(rig.camera).toBe(1);
    expect(rig.weapon).toBe(2);
    expect(fpRig({ ...fp, bones: { ...fp.bones, camera: 99 } })).toBeNull();
  });

  it('samples a clip over the bind pose and adds relative to its first key', () => {
    const { heroes, rig } = fixture();
    const w = heroes.weapon('9', '77');
    const L = bindLocal(rig, newLocal(rig.n));
    sampleLocal(rig, w!.reload!.data, 1.5, L, L);
    near(L.t.subarray(6, 9), RELOAD_MID);
    near(L.t.subarray(9, 12), [0.2, 0, 1.3]); // untouched bone keeps its bind
    addLocal(rig, w!.reload!.data, 1.5, 0, 0.5, L);
    near(L.t.subarray(6, 9), [0.25, -0.0, -0.375]);
  });
});

describe('solveFp', () => {
  it('poses the hip base and centres the aimed sight on the view axis', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    const hip = solveFp(rig, fp, store, w, frame({}));
    near(hip.weapon.p, HIP);
    expect(hip.layers.ads).toBe(0);
    // aimed, the viewmodel's sight 8 cm above the weapon origin = the game sight drop: no shift
    near(solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.08 })).weapon.p, ADS);
    // a sight 5 cm above the origin: lifted 3 cm so it still lands on the axis
    const p = solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.05 })).weapon.p;
    near(p, [0, 0.3, -0.05]);
    expect(p[2] + 0.05).toBeCloseTo(0, 6);
  });

  it('unit 56: puts the aim point on the view axis sideways too, by the ramp', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    // an aim point 1 cm right of the weapon origin and 5 cm above it (a pistol held off centre)
    const aim: Vec3 = [0.01, 0.1, 0.05];
    const p = solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.05, aim })).weapon.p;
    near(p, [-0.01, 0.3, -0.05]);
    expect(p[0] + aim[0]).toBeCloseTo(0, 6);
    expect(p[2] + aim[2]).toBeCloseTo(0, 6);
    // half aimed: half the sideways shift on top of the blended pose (the vertical part is unit 54's)
    const half = [...solveFp(rig, fp, store, w, frame({ ads: 0.5, sightHeight: 0.05, aim })).weapon.p];
    const vertical = solveFp(rig, fp, store, w, frame({ ads: 0.5, sightHeight: 0.05 })).weapon.p;
    near([half[0] - vertical[0], half[1] - vertical[1], half[2] - vertical[2]], [-0.005, 0, 0]);
    // the hip pose is untouched
    near(solveFp(rig, fp, store, w, frame({ sightHeight: 0.05, aim })).weapon.p, HIP);
    // a rear lens 2 cm ahead of the eye (rail optic far back) is pushed out to EYE_RELIEF_MIN; 20 cm stays
    const close = solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.05, aim, eyepiece: -0.28 }));
    expect(close.weapon.p[1] - 0.28).toBeCloseTo(EYE_RELIEF_MIN, 6);
    near(
      solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.05, aim, eyepiece: -0.1 })).weapon.p,
      [-0.01, 0.3, -0.05],
    );
    // the renderer's near plane sets a larger floor (0.05 + 0.012 m over the 1x compression 0.48)
    const clear = 0.062 / 0.48;
    const nearPlane = solveFp(
      rig,
      fp,
      store,
      w,
      frame({ ads: 1, sightHeight: 0.05, aim, eyepiece: -0.28, nearClear: clear }),
    );
    expect(nearPlane.weapon.p[1] - 0.28).toBeCloseTo(clear, 6);
    // a smaller one leaves EYE_RELIEF_MIN in charge
    const small = solveFp(
      rig,
      fp,
      store,
      w,
      frame({ ads: 1, sightHeight: 0.05, aim, eyepiece: -0.28, nearClear: 0.01 }),
    );
    expect(small.weapon.p[1] - 0.28).toBeCloseTo(EYE_RELIEF_MIN, 6);
  });

  it('adds the fire kick after a shot and fades out with the clip', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    const kick = solveFp(rig, fp, store, w, frame({ t: 1.1, shots: [1] }));
    near(kick.weapon.p, [0.1, 0.27, -0.13]);
    expect(kick.layers.fire).toBe(1);
    near(solveFp(rig, fp, store, w, frame({ t: 2.5, shots: [1] })).weapon.p, HIP);
  });

  it('unit 126: a new shot cross-fades its kick in instead of snapping back to the base', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    const shots = [1, 1.1];
    // unit 54 (recoil off): the second round restarts the kick from its first key, the weapon jumps to HIP
    near(solveFp(rig, fp, store, w, frame({ t: 1.1, shots, recoil: false })).weapon.p, HIP);
    // on: at the round the first kick still holds (KICK at 0.1 s into its clip), then hands over
    near(solveFp(rig, fp, store, w, frame({ t: 1.1, shots, recoil: true })).weapon.p, KICK);
    const later = solveFp(rig, fp, store, w, frame({ t: 1.2, shots, recoil: true })).weapon.p;
    near(later, KICK, 1e-3);
    // a lone shot is unit 54's kick exactly
    near(solveFp(rig, fp, store, w, frame({ t: 1.1, shots: [1], recoil: true })).weapon.p, KICK);
  });

  it('plays the reload with its ammo event on the replay reload time', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    // ammo event at 2 s of 3 s, reload recorded at 10 s → the clip starts at 8 s; its midpoint at 9.5 s
    const r = solveFp(rig, fp, store, w, frame({ t: 9.5, reloads: [{ start: 8.9, t: 10, end: 11 }] }));
    expect(r.layers.reload).toBe(1);
    near(r.weapon.p, RELOAD_MID);
    expect(
      solveFp(rig, fp, store, w, frame({ t: 7.9, reloads: [{ start: 8.9, t: 10, end: 11 }] })).layers.reload,
    ).toBeUndefined();
  });

  it('unit 126: a reload yields to the aimed pose by the ADS ramp (unit 54: played over it)', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    const reloads = [{ start: 8.9, t: 10, end: 11 }];
    const aimed = solveFp(
      rig,
      fp,
      store,
      w,
      frame({ t: 9.5, ads: 1, sightHeight: 0.08, reloads, recoil: true }),
    );
    expect(aimed.layers.reload).toBeUndefined();
    near(aimed.weapon.p, ADS);
    const half = solveFp(rig, fp, store, w, frame({ t: 9.5, ads: 0.5, reloads, recoil: true }));
    expect(half.layers.reload).toBeCloseTo(0.5, 9);
    const old = solveFp(rig, fp, store, w, frame({ t: 9.5, ads: 1, reloads, recoil: false }));
    expect(old.layers.reload).toBe(1);
  });

  it('lays sprint over the base and drops it while aimed', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    expect(solveFp(rig, fp, store, w, frame({ sprint: { time: 1, weight: 1 } })).layers.sprint).toBe(1);
    expect(
      solveFp(rig, fp, store, w, frame({ ads: 1, sprint: { time: 1, weight: 1 } })).layers.sprint,
    ).toBeUndefined();
  });
});

describe('weapon store', () => {
  it('needs both bases; a pistol set without them uses its fire clips first frames', () => {
    const rifle = fixture('rifle').heroes.weapon('9', '77');
    expect(rifle?.hip?.info.name).toBe('hip');
    const pistol = fixture('pistol');
    const w = pistol.heroes.weapon('9', undefined, 2);
    expect(w?.hip?.info.name).toBe('fireHip');
    expect(w?.ads?.info.name).toBe('fireAds');
    expect(w?.oneHanded).toBe(true);
    expect(rifle?.oneHanded).toBeUndefined();
    // the generic sprint is a two-handed rifle carry: not laid over a one-handed set
    expect(
      solveFp(pistol.rig, pistol.fp, pistol.store, w!, frame({ sprint: { time: 1, weight: 1 } })).layers
        .sprint,
    ).toBeUndefined();
    near(solveFp(pistol.rig, pistol.fp, pistol.store, w!, frame({})).weapon.p, HIP);
    expect(pistol.heroes.weapon('9', '78')).toBeUndefined();
    expect(pistol.heroes.weapon('8', '77')).toBeUndefined();
  });

  it('loads a hero file and marks a missing one', async () => {
    const asset = { format: 'r6-fpanim', version: 1, builtAt: '', bin: 'fpanim.bin', clips: [], weapons: [] };
    const json = new TextEncoder().encode(JSON.stringify(asset));
    const s = new FpAnimStore(async (url) => {
      if (!url.includes('characters/1/')) return null;
      return url.endsWith('.json') ? json.buffer.slice(0, json.length) : new ArrayBuffer(4);
    });
    s.poll('1');
    s.poll('2');
    expect(s.state('1')).toBe('loading');
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(s.state('1')).toBe('ready');
    expect(s.state('2')).toBe('missing');
  });
});

describe('replay → layers', () => {
  const info = (events?: AnimClipInfo['events']): AnimClipInfo => ({
    uid: '1',
    name: 'reload',
    duration: 3,
    offset: 0,
    length: 0,
    tracks: 0,
    phases: [0],
    events,
  });

  it('finds the ammo event and aligns the reload clip on it', () => {
    expect(
      ammoEvent(
        info([
          { t: 0.5, id: 7 },
          { t: 2, id: ANIM_EVENT_AMMO },
        ]),
      ),
    ).toBe(2);
    expect(ammoEvent(info())).toBeUndefined();
    const clip = { info: info([{ t: 2, id: ANIM_EVENT_AMMO }]), data: { duration: 3, tracks: [] } };
    const tac = { info: info([{ t: 1.2, id: ANIM_EVENT_AMMO }]), data: { duration: 2, tracks: [] } };
    const spans = [
      { start: 4, t: 5, end: 6 },
      { start: 19, t: 20, end: 21, tactical: true },
    ];
    const pick = (tactical: boolean) => (tactical ? tac : clip);
    expect(reloadClipAt(spans, 4, pick)).toEqual({ clip, u: 1 });
    expect(reloadClipAt(spans, 19.5, pick)).toEqual({ clip: tac, u: expect.closeTo(0.7, 6) });
    expect(reloadClipAt(spans, 2.9, pick)).toBeNull();
    // no ammo key: the refill 0.4 s before the end
    const bare = { info: info(), data: { duration: 3, tracks: [] } };
    expect(reloadClipAt(spans, 2.4, () => bare)?.u).toBeCloseTo(0, 6);
  });

  it('blends overrides in and out', () => {
    const c = { duration: 2, tracks: [] };
    expect(overrideWeight(c, -0.01)).toBe(0);
    expect(overrideWeight(c, 0)).toBe(0);
    expect(overrideWeight(c, 1)).toBe(1);
    expect(overrideWeight(c, 2)).toBe(0);
    expect(overrideWeight(c, 0, 0)).toBe(1);
  });

  it('gates sprint on the view speed and keeps it over short dips', () => {
    const t: number[] = [];
    const speed: number[] = [];
    for (let i = 0; i <= 60; i++) {
      t.push(i * 0.1);
      // walking, sprint 1–4 s with a 0.2 s dip at 2.5 s, walking again
      speed.push(i >= 10 && i < 40 && !(i >= 25 && i < 27) ? 5.4 : 2);
    }
    const round = {
      tracks: [{ view: { t: Float32Array.from(t), speed: Float32Array.from(speed) } }],
    } as unknown as RoundData;
    expect(sprintAt(round, 0, 0.5, 4.5)).toEqual({ time: -1, weight: 0 });
    const mid = sprintAt(round, 0, 3, 4.5);
    expect(mid.time).toBeCloseTo(2, 4);
    expect(mid.weight).toBe(1);
    expect(sprintAt(round, 0, 2.55, 4.5).time).toBeCloseTo(1.55, 4);
    const out = sprintAt(round, 0, 4.1, 4.5);
    expect(out.weight).toBeGreaterThan(0);
    expect(out.weight).toBeLessThan(1);
    expect(sprintAt(round, 0, 4.5, 4.5).weight).toBe(0);
    expect(sprintAt(round, 1, 3, 4.5).weight).toBe(0);
  });

  it('plays the sprint clip once, then loops its last phase', () => {
    const s = { ...info(), duration: 9.8, phases: [0, 7.63, 9.8] };
    expect(sprintClipTime(s, 9.8, 3)).toBe(3);
    expect(sprintClipTime(s, 9.8, 10.8)).toBeCloseTo(8.63, 6);
    expect(sprintClipTime({ ...s, phases: [0] }, 9.8, 10.8)).toBeCloseTo(1, 6);
  });
});

describe('unit 56: draw under ADS, placeholder hip', () => {
  it('lets the draw yield to the aimed pose by the ADS ramp', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    // 0.2 s into the 1 s draw: at the hip the draw pose, aimed the aimed base
    const hip = solveFp(rig, fp, store, w, frame({ drawFor: 0.2 }));
    expect(hip.layers.draw).toBe(1);
    near(hip.weapon.p, [0.14, 0.22, -0.43], 1e-3);
    const aimed = solveFp(rig, fp, store, w, frame({ drawFor: 0.2, ads: 1, sightHeight: 0.08 }));
    expect(aimed.layers.draw).toBeUndefined();
    near(aimed.weapon.p, ADS);
    // half aimed: half the draw weight
    expect(solveFp(rig, fp, store, w, frame({ drawFor: 0.2, ads: 0.5 })).layers.draw).toBeCloseTo(0.5, 6);
    // unit 54's behaviour on request: the draw overrides the aimed base
    const old = solveFp(rig, fp, store, w, frame({ drawFor: 0.2, ads: 1, drawYield: false }));
    expect(old.layers.draw).toBe(1);
  });

  it('takes the hip base from the reload when the set maps the hip placeholder to itself', () => {
    const { fp, store, heroes, rig } = fixture('selfHip');
    const w = heroes.weapon('9', '77')!;
    expect(w.hipFrom).toBe('reload');
    expect(w.oneHanded).toBeUndefined();
    expect(w.hip?.info.name).toBe('reload');
    // the reload's first frame: the weapon at the hip in front of the eye, not parked behind it
    near(solveFp(rig, fp, store, w, frame({})).weapon.p, HIP);
    near(solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.08 })).weapon.p, ADS);
  });
});

describe('unit 56: aimed pose over the hip base', () => {
  it('measures the aimed sight with the bones the ADS clip leaves to the hip base', () => {
    // root → camera → hand → weapon: the hip clip moves the hand 2 cm right, the ADS clip has no hand track
    const HAND = 0x5678;
    const fp: AnimFpLibrary = {
      skeleton: {
        uid: '2',
        hash: [1, CAMERA, HAND, WEAPON],
        parent: [-1, 0, 1, 2],
        t: [0, 0, 0, 0, 0, 1.5, 0, 0, 0, ...HIP],
        q: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
      },
      bones: { camera: CAMERA, weapon: WEAPON, weapon3p: 0x02325860 },
      clips: {},
      melee: [],
      sprintSpeed: 4.5,
    };
    const lib: AnimLibrary = {
      format: 'r6-anims',
      version: 4,
      builtAt: '',
      bin: 'x',
      clips: [],
      melee: [],
      fp,
    };
    const store = AnimLibraryStore.from(lib, new Uint8Array(0));
    const own = bundle([
      [
        'hip',
        pack(1 / 30, [
          { bone: HAND, kind: 1, ticks: [0], values: [0.02, 0, 0] },
          { bone: WEAPON, kind: 1, ticks: [0], values: HIP },
        ]),
      ],
      ['ads', weaponClip(1 / 30, [[0, ADS]])],
    ]);
    const asset: FpAnimAsset = {
      format: 'r6-fpanim',
      version: 1,
      builtAt: '',
      bin: 'fpanim.bin',
      clips: own.clips,
      weapons: [{ itemUid: '77', slot: 2, clips: { hip: 0, ads: 1 } }],
    };
    const w = FpAnimStore.from('9', asset, own.bin).weapon('9', '77')!;
    const rig = fpRig(fp)!;
    const aim: Vec3 = [0, 0.1, 0.05];
    // aimed, the hand keeps the hip's 2 cm: the aim point still lands on the view axis
    const p = solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.05, aim })).weapon.p;
    expect(p[0] + aim[0]).toBeCloseTo(0, 6);
    expect(p[2] + aim[2]).toBeCloseTo(0, 6);
    // unit 54's measurement over the bind pose (A/B off) left it 2 cm right
    adsPolishHook({ aimCentre: false });
    try {
      expect(solveFp(rig, fp, store, w, frame({ ads: 1, sightHeight: 0.05, aim })).weapon.p[0]).toBeCloseTo(
        0.02,
        6,
      );
    } finally {
      adsPolishHook({ aimCentre: true });
    }
  });
});
