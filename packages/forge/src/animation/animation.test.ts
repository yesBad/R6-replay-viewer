/**
 * Synthetic checks of the clip decoder (game layout built byte by byte), the state-name scan, the melee
 * selection and the library packing (round trip through the contract decoder).
 */
import { ANIM_CLIP_MAGIC, crc32, decodeAnimClip } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  CLIP_TRACK_ENTRY,
  CLIP_TRACK_ENTRY_Y11S4,
  CLIP_TRACK_LIST,
  CLIP_TRACK_LIST_Y11S4,
  CURVE_PHASE,
  clipPhases,
  KIND_ANIM_CLIP,
  parseClip,
} from './clip';
import { KIND_STATE_MACHINE, namedClipRefs } from './graph';
import {
  type AnimBuildSource,
  buildAnimLibrary,
  hipsHeight,
  MELEE_STATE_MACHINE,
  meleeStateOf,
  packClip,
  type StateMachineScan,
  searchMeleeMachine,
  selectMeleeClips,
} from './library';
import { LOCO_TABLE } from './locomotion';
import { RAPPEL_MACHINE, RAPPEL_TABLE } from './rappel';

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

/**
 * A clip in the game layout: header, shared time sets, a 0x6F697D77 stub, track list, 35-byte gap, blocks.
 * `y11s4`: the Y11S4 layout (unit 123): its list marker and entry tag, a channel byte per entry, the track
 * count twice and a u32 track index before every block.
 */
function synClip(o: {
  duration: number;
  setMode: number;
  sets: number[];
  tracks: SynTrack[];
  extra?: number;
  y11s4?: boolean;
}) {
  const w = new W();
  w.u32(KIND_ANIM_CLIP).f32(o.duration).u32(0x1234abcd).f32(1).u32(0).u8(o.setMode).u32(o.sets.length);
  for (const s of o.sets) w.u16(s);
  w.u32(0x6f697d77).zeros(29); // the pre-list sub-object (33 bytes in most clips)
  w.u32(o.y11s4 ? CLIP_TRACK_LIST_Y11S4 : CLIP_TRACK_LIST)
    .u32(0xcafef00d)
    .u32(o.tracks.length)
    .zeros(8);
  for (const t of o.tracks) {
    w.u32(o.y11s4 ? CLIP_TRACK_ENTRY_Y11S4 : CLIP_TRACK_ENTRY).u32(t.bone);
    if (o.y11s4) w.u8(t.code < 3 ? 5 : 4);
    w.zeros(8);
  }
  w.zeros(31 + (o.extra ?? 0)).u32(o.tracks.length);
  if (o.y11s4) w.u32(o.tracks.length);
  for (const [i, t] of o.tracks.entries()) {
    if (o.y11s4) w.u32(i);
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

  it('unit 123: decodes the Y11S4 layout (own markers, 17-byte entries, indexed blocks) like Y11S3', () => {
    const o = {
      duration: 1,
      setMode: 1,
      sets: [0b101, 3, 40, 120, 0b010, 2, 120],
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
        { bone: HIPS, code: 0, K: 4, ticks: [0, 10, 20, 120], values: [Q1, Q2], map: [0, 1, 1, 0] },
        { bone: CURVE_PHASE, code: 15, K: 3, ticks: [0, 28, 120], values: [[1], [2], [3]] },
      ],
    };
    const s3 = parseClip(synClip(o));
    const s4 = parseClip(synClip({ ...o, y11s4: true }));
    expect(s3).toBeDefined();
    expect(s4).toBeDefined();
    if (!s3 || !s4) return;
    expect(s4.layout.y11s4).toBe(true);
    expect(s3.layout.y11s4).toBeUndefined();
    expect(s4.tracks).toEqual(s3.tracks);
    expect(s4.trackHash).toBe(s3.trackHash);
    // the 17-byte entries and the second count + block indices
    expect(s4.layout.listEnd - s4.layout.trackList).toBe(20 + 17 * 4);
    expect(s4.layout.blocks - s4.layout.listEnd).toBe(35 + 4); // the count again, then block 0's index
    expect(packClip(s4)).toEqual(packClip(s3));
  });

  it('unit 123: rejects a Y11S4 block chain whose track indices are out of order', () => {
    const p = synClip({
      duration: 1,
      setMode: 0,
      sets: [],
      y11s4: true,
      tracks: [
        { bone: SPINE, code: 0, K: 1, values: [Q1] },
        { bone: HIPS, code: 0, K: 1, values: [Q2] },
      ],
    });
    expect(parseClip(p)).toBeDefined();
    const c = parseClip(p);
    const at = c?.layout.blocks ?? 0; // block 0's track index
    const bad = p.slice();
    new DataView(bad.buffer).setUint32(at, 1, true);
    expect(parseClip(bad)).toBeUndefined();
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

// ── unit 123: library builds that miss a machine, a clip layout or reads ──

/** A state machine of clip states: `0A <u64 clip>`, then the state name 43 bytes later (as in the game). */
function machine(states: [bigint, string][]): Uint8Array {
  const w = new W();
  for (const [clip, name] of states)
    w.zeros(7)
      .u8(0x0a)
      .u64(clip)
      .zeros(43)
      .u32(0xffffffff)
      .u8(name.length)
      .u8(1)
      .bytes([...name].map((c) => c.charCodeAt(0)));
  return w.out();
}

/** A standing clip (Hips at 0.9 m). */
const standClip = (y11s4 = false) =>
  synClip({
    duration: 1,
    setMode: 0,
    sets: [],
    y11s4,
    tracks: [
      { bone: HIPS, code: 3, K: 1, values: [[0, 0, 0.9]] },
      { bone: SPINE, code: 0, K: 1, values: [Q1] },
    ],
  });

const MELEE_STATES: [bigint, string][] = [
  [1n, 'Knife_Start'],
  [1n, 'Knife_Hit'],
  [2n, 'Knife_Missed'],
  [3n, 'GunButt_Start'],
  [4n, 'Punch_Missed'],
];

type Rec = { kind: number; payload: Uint8Array };
interface SynSource extends AnimBuildSource {
  records: Map<bigint, Rec>;
  wideScans: number;
}

/** Clips 1–4 and the first locomotion clip; the melee machine at the known uid unless `machineAt` says otherwise. */
function synSource(
  o: {
    machineAt?: 'known' | 'none';
    states?: [bigint, string][];
    clip?: () => Uint8Array;
    data?: [bigint, Uint8Array][];
    dataScan?: Partial<StateMachineScan>;
    wide?: [bigint, Uint8Array][];
    explain?: string;
    readErrors?: { count: number; first?: string };
  } = {},
): SynSource {
  const records = new Map<bigint, Rec>();
  const clip = o.clip ?? (() => standClip());
  for (const u of [1n, 2n, 3n, 4n, LOCO_TABLE[0].uid])
    records.set(u, { kind: KIND_ANIM_CLIP, payload: clip() });
  if ((o.machineAt ?? 'known') === 'known')
    records.set(MELEE_STATE_MACHINE, {
      kind: KIND_STATE_MACHINE,
      payload: machine(o.states ?? MELEE_STATES),
    });
  const scan = (
    list: [bigint, Uint8Array][],
    base: Partial<StateMachineScan>,
    fn: (u: bigint, p: Uint8Array) => void,
  ) => {
    for (const [u, p] of list) fn(u, p);
    return { forges: [], notIndexed: [], assets: 1, failed: 0, machines: list.length, ...base };
  };
  const src: SynSource = {
    records,
    wideScans: 0,
    read: (uid) => records.get(uid),
    kindOf: (uid) => records.get(uid)?.kind,
    stateMachines: (fn) => scan(o.data ?? [], { forges: ['datapc64.forge'], ...o.dataScan }, fn),
    moreStateMachines: (fn) => {
      src.wideScans++;
      return scan(o.wide ?? [], { forges: ['datapc64_ondemand.forge'] }, fn);
    },
    explain: () => o.explain ?? 'not in the forge index',
    readErrors: () => o.readErrors ?? { count: 0 },
  };
  return src;
}

const meleeWarning = (w: string[] | undefined) => w?.find((x) => x.startsWith('melee:'));

describe('library build without a melee machine (unit 123)', () => {
  it('builds the melee clips from the known uid without a melee warning', () => {
    const lib = buildAnimLibrary(synSource()).library;
    expect(lib.melee.map((m) => `${m.kind}.${m.posture}.${m.outcome}`).sort()).toEqual([
      'gunButt.stand.hit',
      'knife.stand.hit',
      'knife.stand.miss',
      'punch.stand.miss',
    ]);
    expect(lib.stats?.meleeMachine).toBe(Number(MELEE_STATE_MACHINE));
    expect(meleeWarning(lib.warnings)).toBeUndefined();
    expect(lib.locomotion?.length).toBe(1);
    expect(lib.warnings).toContain(
      `locomotion: 1 of ${LOCO_TABLE.length} clips (clip 0x${LOCO_TABLE[1].uid.toString(16).toUpperCase().padStart(8, '0')}: not in the forge index)`,
    );
  });

  it('builds the rest when the machine is nowhere, and says what each step found', () => {
    const other = machine([[1n, 'Idle']]);
    const src = synSource({
      machineAt: 'none',
      data: [
        [0x50n, other],
        [0x51n, other],
      ],
      dataScan: { assets: 5 },
      wide: [[0x52n, other]],
    });
    const lib = buildAnimLibrary(src).library;
    expect(lib.melee).toEqual([]);
    expect(lib.stats?.meleeMachine).toBe(0);
    expect(lib.locomotion?.length).toBe(1);
    expect(meleeWarning(lib.warnings)).toBe(
      'melee: state machine not found (known uid 0x3465065301: not in the forge index; ' +
        'datapc64.forge: 2 state machines in 5 assets of 1 forge(s), none with the melee states; ' +
        'on-demand forges: 1 state machines in 1 assets of 1 forge(s), none with the melee states)',
    );
  });

  it('finds a moved machine in the on-demand forges when the data forge has none', () => {
    const src = synSource({ machineAt: 'none', wide: [[0x99n, machine(MELEE_STATES)]] });
    const lib = buildAnimLibrary(src).library;
    expect(src.wideScans).toBe(1);
    expect(lib.stats?.meleeMachine).toBe(0x99);
    expect(lib.melee.length).toBe(4);
    expect(meleeWarning(lib.warnings)).toBeUndefined();
  });

  it('does not scan wider when the data forge fails to read, and names the read error', () => {
    const src = synSource({
      machineAt: 'none',
      explain: 'read failed in datapc64.forge: Oodle: decompressed 0 of 4096 bytes',
      dataScan: {
        assets: 110,
        failed: 110,
        firstError: 'datapc64.forge asset 7: Oodle: decompressed 0 of 4096 bytes',
        skippedTocs: 2,
        skipError: 'Oodle: chunk 0',
      },
    });
    const w = meleeWarning(buildAnimLibrary(src).library.warnings) ?? '';
    expect(src.wideScans).toBe(0);
    expect(w).toContain(
      'known uid 0x3465065301: read failed in datapc64.forge: Oodle: decompressed 0 of 4096 bytes',
    );
    expect(w).toContain('110 assets failed to read (datapc64.forge asset 7: Oodle');
    expect(w).toContain('the index walk skipped 2 TOCs (Oodle: chunk 0)');
  });

  it('says when the data forge is not in the index, and when the known uid has another kind', () => {
    const src = synSource({ machineAt: 'none', dataScan: { notIndexed: ['datapc64.forge'] } });
    src.records.set(MELEE_STATE_MACHINE, { kind: 0x1234, payload: new Uint8Array(8) });
    const s = searchMeleeMachine(src);
    expect(s.found).toBeUndefined();
    expect(s.why).toEqual([
      'known uid 0x3465065301: kind 0x00001234, not a state machine',
      'datapc64.forge: datapc64.forge not in the forge index',
    ]);
    expect(src.wideScans).toBe(0);
  });

  it('accepts a machine holding Knife_Start and some of the melee names, and says so', () => {
    const three = MELEE_STATES.slice(0, 3);
    const s = searchMeleeMachine(synSource({ states: three }));
    expect(s.partial).toBe(true);
    expect(s.names).toBe(3);
    const lib = buildAnimLibrary(synSource({ states: three })).library;
    expect(lib.melee.map((m) => `${m.kind}.${m.outcome}`).sort()).toEqual(['knife.hit', 'knife.miss']);
    expect(meleeWarning(lib.warnings)).toMatch(/^melee: machine 0x3465065301 holds 3 of 5 melee state names/);
    // two names, or no Knife_Start: not a melee machine
    expect(searchMeleeMachine(synSource({ states: MELEE_STATES.slice(0, 2) })).found).toBeUndefined();
    expect(searchMeleeMachine(synSource({ states: MELEE_STATES.slice(1) })).found).toBeUndefined();
  });

  it('names a clip layout it cannot decode, and the reads that failed', () => {
    const junk = new W().u32(KIND_ANIM_CLIP).zeros(60).out();
    const lib = buildAnimLibrary(
      synSource({ clip: () => junk, readErrors: { count: 2, first: 'datapc64.forge asset 3: EIO' } }),
    ).library;
    expect(lib.clips).toEqual([]);
    expect(lib.warnings).toContain(
      'melee: no clip (5 clip refs, 1 blocks; clip 0x00000001: 64 B in an unknown clip layout)',
    );
    expect(lib.warnings?.find((w) => w.startsWith('locomotion:'))).toMatch(
      /^locomotion: 0 of \d+ clips \(clip 0x[0-9A-F]+: 64 B in an unknown clip layout\)$/,
    );
    expect(lib.stats?.readErrors).toBe(2);
    expect(lib.warnings).toContain('reads: 2 assets failed to read (first: datapc64.forge asset 3: EIO)');
  });

  it('builds the Y11S4 clip layout like the Y11S3 one', () => {
    const a = buildAnimLibrary(synSource());
    const b = buildAnimLibrary(synSource({ clip: () => standClip(true) }));
    expect(b.library.melee).toEqual(a.library.melee);
    expect(b.library.locomotion).toEqual(a.library.locomotion);
    expect(b.bin).toEqual(a.bin);
  });
});

describe('rappel clips (unit 127)', () => {
  it('packs the rappel table after every other clip, by stance and role', () => {
    const before = buildAnimLibrary(synSource()).library;
    const src = synSource();
    for (const e of RAPPEL_TABLE) src.records.set(e.uid, { kind: KIND_ANIM_CLIP, payload: standClip() });
    src.records.set(RAPPEL_MACHINE, {
      kind: KIND_STATE_MACHINE,
      payload: machine(RAPPEL_TABLE.slice(0, 3).map((e) => [e.uid, e.state])),
    });
    const lib = buildAnimLibrary(src).library;
    // the earlier clips keep their indices
    expect(lib.clips.slice(0, before.clips.length).map((c) => c.uid)).toEqual(before.clips.map((c) => c.uid));
    const n = before.clips.length;
    expect(lib.rappel?.seated.idle).toBe(n);
    expect(lib.rappel?.seated.upSlow).toBe(n + 1);
    expect(lib.rappel?.aussie.fastDescent).toBe(n + RAPPEL_TABLE.length - 1);
    expect(lib.clips[n].name).toBe('rappel_seated_idle');
    expect(lib.stats?.rappel).toBe(RAPPEL_TABLE.length);
    expect(lib.stats?.rappelInMachine).toBe(3);
    expect(lib.warnings?.find((w) => w.startsWith('rappel:'))).toBeUndefined();
    // a build without them says so and has no section
    expect(before.rappel).toBeUndefined();
    expect(before.warnings?.find((w) => w.startsWith('rappel:'))).toMatch(/^rappel: 0 of 14 clips \(clip 0x/);
  });
});
