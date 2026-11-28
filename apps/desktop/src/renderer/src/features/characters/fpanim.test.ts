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
import { AnimLibraryStore } from './anim';
import {
  addLocal,
  ammoEvent,
  bindLocal,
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

function fixture(weaponClips: 'rifle' | 'pistol' = 'rifle') {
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
  ]);
  const roles =
    weaponClips === 'rifle' ? { hip: 0, ads: 1, reload: 2 } : { reload: 2, fireHip: 3, fireAds: 4 };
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

  it('adds the fire kick after a shot and fades out with the clip', () => {
    const { fp, store, heroes, rig } = fixture();
    const w = heroes.weapon('9', '77')!;
    const kick = solveFp(rig, fp, store, w, frame({ t: 1.1, shots: [1] }));
    near(kick.weapon.p, [0.1, 0.27, -0.13]);
    expect(kick.layers.fire).toBe(1);
    near(solveFp(rig, fp, store, w, frame({ t: 2.5, shots: [1] })).weapon.p, HIP);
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
