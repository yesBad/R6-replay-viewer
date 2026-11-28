/**
 * Synthetic checks of the clip decoder (game layout built byte by byte), the state-name scan, the melee
 * selection and the library packing (round trip through the contract decoder).
 */
import { crc32 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { ANIM_CLIP_MAGIC, decodeAnimClip } from '../../../shared/src/contracts/animation';
import {
  CLIP_TRACK_ENTRY,
  CLIP_TRACK_LIST,
  CURVE_PHASE,
  clipPhases,
  KIND_ANIM_CLIP,
  parseClip,
} from './clip';
import { namedClipRefs } from './graph';
import { hipsHeight, meleeStateOf, packClip, selectMeleeClips } from './library';

class W {
  private b: number[] = [];
  get length() {
    return this.b.length;
  }
  u8(v: number) {
    this.b.push(v & 0xff);
    return this;
  }
  u16(v: number) {
    return this.u8(v).u8(v >> 8);
  }
  u32(v: number) {
    const d = new DataView(new ArrayBuffer(4));
    d.setUint32(0, v >>> 0, true);
    for (let i = 0; i < 4; i++) this.u8(d.getUint8(i));
    return this;
  }
  f32(v: number) {
    const d = new DataView(new ArrayBuffer(4));
    d.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) this.u8(d.getUint8(i));
    return this;
  }
  u64(v: bigint) {
    return this.u32(Number(v & 0xffffffffn)).u32(Number(v >> 32n));
  }
  bytes(a: ArrayLike<number>) {
    for (let i = 0; i < a.length; i++) this.u8(a[i]);
    return this;
  }
  zeros(n: number) {
    for (let i = 0; i < n; i++) this.u8(0);
    return this;
  }
  out() {
    return Uint8Array.from(this.b);
  }
}

interface SynTrack {
  bone: number;
  code: number;
  /** Own ticks (codes % 3 = 0 / 1); undefined for shared sets. */
  ticks?: number[];
  K: number;
  values: number[][];
  map?: number[];
}

/** A clip in the game layout: header, shared time sets, a 0x6F697D77 stub, track list, 35-byte gap, blocks. */
function synClip(o: {
  duration: number;
  setMode: number;
  sets: number[];
  tracks: SynTrack[];
  extra?: number;
}) {
  const w = new W();
  w.u32(KIND_ANIM_CLIP).f32(o.duration).u32(0x1234abcd).f32(1).u32(0).u8(o.setMode).u32(o.sets.length);
  for (const s of o.sets) w.u16(s);
  w.u32(0x6f697d77).zeros(29); // the pre-list sub-object (33 bytes in most clips)
  w.u32(CLIP_TRACK_LIST).u32(0xcafef00d).u32(o.tracks.length).zeros(8);
  for (const t of o.tracks) w.u32(CLIP_TRACK_ENTRY).u32(t.bone).zeros(8);
  w.zeros(31 + (o.extra ?? 0)).u32(o.tracks.length);
  for (const t of o.tracks) {
    const V = t.values.length;
    w.u8(t.code).u32(0).u32(t.K).u32(V);
    if (t.code % 3 === 0) for (const x of (t.ticks ?? []).slice(1)) w.u8(x);
    else if (t.code % 3 === 1) for (const x of (t.ticks ?? []).slice(1)) w.u16(x);
    if (V > 1 && V < t.K) w.bytes(t.map ?? []);
    for (const v of t.values) {
      if (t.code >= 15 && t.code <= 17) w.u8(v[0]);
      else if (t.code >= 36) w.u32(v[0]).u32(v[1]);
      else for (const x of v) w.f32(x);
    }
  }
  return w.out();
}

const HIPS = crc32('Hips') >>> 0;
const SPINE = crc32('Spine') >>> 0;
const Q1 = [0, 0, 0.6, 0.8];
const Q2 = [0.6, 0, 0, 0.8];

describe('clip decoder', () => {
  it('reads own u8 / u16 ticks, a key → value map, constant tracks, curves and phase markers', () => {
    const p = synClip({
      duration: 1,
      setMode: 0,
      sets: [],
      tracks: [
        { bone: SPINE, code: 0, K: 3, ticks: [0, 60, 120], values: [Q1, Q2, Q1] },
        {
          bone: HIPS,
          code: 4,
          K: 2,
          ticks: [0, 120],
          values: [
            [0, 0, 0.9],
            [0.1, 0, 0.85],
          ],
        },
        { bone: HIPS, code: 0, K: 4, ticks: [0, 10, 20, 120], values: [Q1, Q2], map: [0, 1, 1, 0] },
        { bone: 0xffffff0c, code: 6, K: 2, ticks: [0, 4], values: [[1], [0]] },
        { bone: CURVE_PHASE, code: 15, K: 3, ticks: [0, 28, 120], values: [[1], [2], [3]] },
        { bone: 0xffffffa0, code: 36, K: 1, values: [[125829177, 0]] },
      ],
    });
    const c = parseClip(p);
    expect(c).toBeDefined();
    if (!c) return;
    expect(c.duration).toBe(1);
    expect(c.hash).toBe(0x1234abcd);
    expect(c.trackHash).toBe(0xcafef00d);
    expect(c.tracks.map((t) => t.kind)).toEqual(['rot', 'pos', 'rot', 'scalar', 'u8', 'u64']);
    expect([...c.tracks[0].ticks]).toEqual([0, 60, 120]);
    expect([...c.tracks[1].ticks]).toEqual([0, 120]);
    expect(c.tracks[1].values[5]).toBeCloseTo(0.85, 6);
    // map: keys 0..3 → stored values 0, 1, 1, 0
    expect(c.tracks[2].stored).toBe(2);
    expect(Array.from(c.tracks[2].values.subarray(8, 12)).map((x) => +x.toFixed(3))).toEqual(Q2);
    expect(Array.from(c.tracks[2].values.subarray(12, 16)).map((x) => +x.toFixed(3))).toEqual(Q1);
    expect(clipPhases(c)).toEqual([
      { tick: 0, value: 1 },
      { tick: 28, value: 2 },
      { tick: 120, value: 3 },
    ]);
    expect(Array.from(c.tracks[5].values)).toEqual([125829177, 0]);
    expect(hipsHeight(c)).toBeCloseTo(0.9, 6);
    expect(c.layout.blocks - c.layout.listEnd).toBe(35);
  });

  it('assigns shared time sets by mask (mode 1) and finds blocks after extra post-list data', () => {
    // tracks 0 and 2 share set A (3 keys), track 1 set B (2 keys); mask = ceil((2 + 1) / 16) × 2 bytes
    const sets = [0b101, 3, 40, 120, 0b010, 2, 120];
    const p = synClip({
      duration: 1,
      setMode: 1,
      sets,
      extra: 66,
      tracks: [
        { bone: SPINE, code: 2, K: 3, values: [Q1, Q2, Q1] },
        {
          bone: HIPS,
          code: 5,
          K: 2,
          values: [
            [0, 0, 1],
            [0, 0, 0.5],
          ],
        },
        { bone: HIPS, code: 2, K: 3, values: [Q2] },
      ],
    });
    const c = parseClip(p);
    expect(c).toBeDefined();
    if (!c) return;
    expect([...c.tracks[0].ticks]).toEqual([0, 40, 120]);
    expect([...c.tracks[1].ticks]).toEqual([0, 120]);
    expect([...c.tracks[2].ticks]).toEqual([0, 40, 120]);
    expect(c.tracks[2].stored).toBe(1);
    expect(c.layout.sets).toBe(2);
    expect(c.layout.blocks - c.layout.listEnd).toBe(35 + 66);
  });

  it('rejects other kinds and truncated payloads', () => {
    const p = synClip({
      duration: 1,
      setMode: 0,
      sets: [],
      tracks: [{ bone: SPINE, code: 0, K: 1, values: [Q1] }],
    });
    expect(parseClip(p)).toBeDefined();
    expect(parseClip(p.subarray(0, p.length - 3))).toBeUndefined();
    const other = p.slice();
    other[0] ^= 1;
    expect(parseClip(other)).toBeUndefined();
  });
});

describe('library packing', () => {
  it('round-trips rot / pos / scalar tracks through the contract decoder (ticks → seconds)', () => {
    const c = parseClip(
      synClip({
        duration: 0.5,
        setMode: 0,
        sets: [],
        tracks: [
          { bone: SPINE, code: 1, K: 2, ticks: [0, 60], values: [Q1, Q2] },
          { bone: HIPS, code: 3, K: 1, values: [[0, 0, 1]] },
          { bone: 0xffffff0c, code: 6, K: 2, ticks: [0, 4], values: [[1], [0]] },
          { bone: CURVE_PHASE, code: 15, K: 1, values: [[1]] },
        ],
      }),
    );
    expect(c).toBeDefined();
    if (!c) return;
    const bytes = packClip(c);
    expect(bytes.length % 4).toBe(0);
    expect(new DataView(bytes.buffer).getUint32(0, true)).toBe(ANIM_CLIP_MAGIC);
    const d = decodeAnimClip(bytes);
    expect(d).toBeDefined();
    if (!d) return;
    expect(d.duration).toBeCloseTo(0.5, 6);
    expect(d.tracks.map((t) => t.kind)).toEqual(['rot', 'pos', 'scalar']); // u8 markers are not packed
    expect(Array.from(d.tracks[0].times)).toEqual([0, 0.5]);
    expect(Array.from(d.tracks[0].values.subarray(4)).map((x) => +x.toFixed(3))).toEqual(Q2);
    expect(Array.from(d.tracks[1].values)).toEqual([0, 0, 1]);
    expect(d.tracks[2].bone).toBe(0xffffff0c);
    expect(decodeAnimClip(bytes.subarray(0, bytes.length - 4))).toBeUndefined();
  });
});

describe('animation graph names', () => {
  it('finds `0A <u64 clip>` references and the state name that follows', () => {
    const w = new W();
    const name = (s: string) =>
      w
        .u32(0xffffffff)
        .u8(s.length)
        .u8(1)
        .bytes([...s].map((c) => c.charCodeAt(0)));
    w.zeros(7).u8(0x0a).u64(0x75683002n).zeros(43);
    name('Knife_Start');
    w.zeros(20).u8(0x0a).u64(0x3296120e8n).zeros(10);
    name('GunButt_Hit_OneHanded');
    w.zeros(5).u8(0x0a).u64(0x99n).zeros(4); // not a clip
    w.zeros(3).u8(0x0a).u64(0x5974c5ef21n).zeros(200);
    name('TooFar');
    const clips = new Set([0x75683002n, 0x3296120e8n, 0x5974c5ef21n]);
    const refs = namedClipRefs(w.out(), (u) => clips.has(u));
    expect(refs.map((r) => [r.clip, r.name])).toEqual([
      [0x75683002n, 'Knife_Start'],
      [0x3296120e8n, 'GunButt_Hit_OneHanded'],
      [0x5974c5ef21n, ''],
    ]);
  });

  it('maps melee state names to move, outcome and preference', () => {
    expect(meleeStateOf('Knife_Hit')).toEqual({ kind: 'knife', outcome: 'hit', rank: 0 });
    expect(meleeStateOf('Knife_Hit_Pawn')).toEqual({ kind: 'knife', outcome: 'hit', rank: 1 });
    expect(meleeStateOf('Knife_Start')?.rank).toBe(2);
    expect(meleeStateOf('GunButt_Missed_OneHanded')).toEqual({
      kind: 'gunButtOneHanded',
      outcome: 'miss',
      rank: 0,
    });
    expect(meleeStateOf('GunButt_HitWall')?.rank).toBe(3);
    expect(meleeStateOf('GunButt_OnShield_Hit')).toBeUndefined();
    expect(meleeStateOf('Breakable_Wall')).toBeUndefined();
  });

  it('selects one clip per move × posture × outcome from the graph-ordered blocks', () => {
    const r = (clip: bigint, name: string) => ({ at: 0, clip, name });
    const refs = [
      r(1n, 'Knife_Start'),
      r(2n, 'Punch_Start'),
      r(1n, 'Knife_Hit'),
      r(3n, 'Knife_Missed'),
      r(10n, 'Knife_Start'), // prone (belly)
      r(10n, 'Knife_Hit_Pawn'),
      r(11n, 'Knife_Missed'),
      r(20n, 'Knife_Start'), // prone (back)
      r(20n, 'Knife_Hit'),
      r(30n, 'Knife_Start'), // standing variant: skipped
      r(30n, 'Knife_Hit'),
      r(40n, 'Breakable_Wall'),
      r(41n, 'Knife_Start'), // after the melee part: ignored
    ];
    const posture = (u: bigint) =>
      u === 1n || u === 30n ? 'stand' : u === 10n || u === 20n ? 'lying' : undefined;
    const sel = selectMeleeClips(refs, posture);
    const key = (k: string, p: string, o: string) =>
      sel.picks.find((x) => x.kind === k && x.posture === p && x.outcome === o)?.clip;
    expect(key('knife', 'stand', 'hit')).toBe(1n);
    expect(key('knife', 'stand', 'miss')).toBe(3n);
    expect(key('punch', 'stand', 'hit')).toBe(2n);
    expect(key('knife', 'prone', 'hit')).toBe(10n);
    expect(key('knife', 'prone', 'miss')).toBe(11n);
    expect(key('knife', 'proneBack', 'hit')).toBe(20n);
    expect(sel.blocks).toBe(4);
    expect(sel.variants).toBe(1);
  });
});
