/**
 * Synthetic pre-Y11S3 replays for tests (unit 79). Byte layouts follow r6-dissect's readers (scan.ts) and
 * the containers measured on its Y8S1 / Y8S2 / Y9S1 test replays (docs/research/rec-legacy.md §2). zstd
 * frames are written as raw (stored) blocks, so no compressor is needed.
 */
import { CODES } from './eras';

export class Bytes {
  private parts: number[] = [];
  get length(): number {
    return this.parts.length;
  }
  u8(...v: number[]): this {
    for (const x of v) this.parts.push(x & 0xff);
    return this;
  }
  u32(v: number): this {
    return this.u8(v, v >>> 8, v >>> 16, v >>> 24);
  }
  i32(v: number): this {
    return this.u32(v >>> 0);
  }
  u64(v: number | bigint): this {
    const b = BigInt(v);
    for (let i = 0n; i < 8n; i++) this.parts.push(Number((b >> (8n * i)) & 0xffn));
    return this;
  }
  f64(v: number): this {
    const dv = new DataView(new ArrayBuffer(8));
    dv.setFloat64(0, v, true);
    for (let i = 0; i < 8; i++) this.parts.push(dv.getUint8(i));
    return this;
  }
  raw(b: ArrayLike<number>): this {
    for (let i = 0; i < b.length; i++) this.parts.push(b[i] & 0xff);
    return this;
  }
  /** `[u8 len][utf-8]` (r6-dissect String). */
  str(s: string): this {
    const b = new TextEncoder().encode(s);
    return this.u8(b.length).raw(b);
  }
  /** `[u64 len][utf-8]` (container strings). */
  lstr(s: string): this {
    const b = new TextEncoder().encode(s);
    return this.u64(b.length).raw(b);
  }
  zeros(n: number): this {
    for (let i = 0; i < n; i++) this.parts.push(0);
    return this;
  }
  bytes(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

/** One zstd frame of raw blocks (single segment, 4-byte content size, no checksum). */
export function zstdStore(data: Uint8Array): Uint8Array {
  const b = new Bytes().u32(0xfd2fb528).u8(0xa0).u32(data.length);
  const max = 128 * 1024;
  if (!data.length) b.u8(1, 0, 0); // one empty last raw block
  for (let o = 0; o < data.length; o += max) {
    const n = Math.min(max, data.length - o);
    const last = o + n >= data.length ? 1 : 0;
    const h = last | (0 << 1) | (n << 3);
    b.u8(h, h >>> 8, h >>> 16).raw(data.subarray(o, o + n));
  }
  return b.bytes();
}

const hexBytes = (h: string) => h.match(/../g)?.map((x) => Number.parseInt(x, 16)) ?? [];

export const M = {
  player: hexBytes('2207949bdc'),
  opSwap: hexBytes('22a9260be4'),
  spawn: hexBytes('af9899ca'),
  time: hexBytes('1f07efc9'),
  timeY7: hexBytes('1ef111ab'),
  feedback: hexBytes('5934e58b04'),
  defuser: hexBytes('22a9c858d9'),
  score: hexBytes('ecda4f80'),
  assists: hexBytes('4d737f9e'),
  kills: hexBytes('1cd2b19d'),
  idY8: hexBytes('33d83d4f23'),
  idY7: hexBytes('e6f97d86'),
  role: hexBytes('40f21504'),
  profile: hexBytes('8a509bd0'),
};

export interface FxPlayer {
  name: string;
  op: string;
  dissectId: number;
  id: string;
  profileId: string;
  spawn?: string;
}

/** Player record (player.go readPlayer, Y7S4+ path below Y9S3: no uiID). */
export function playerRecord(p: FxPlayer, opts: { y7?: boolean; profile?: boolean } = {}): Uint8Array {
  const b = new Bytes().raw(M.player).str(p.name).zeros(3);
  if (opts.y7) b.raw(M.opSwap);
  else b.raw(M.role).zeros(8).u8(0x22); // the byte after the 8 skipped must not be 0x9D
  b.u8(0x08).u64(BigInt(p.op)).u8(0x22).zeros(6);
  b.raw(opts.y7 ? M.idY7 : M.idY8)
    .u32(p.dissectId)
    .zeros(4);
  b.raw(M.spawn)
    .str(p.spawn ?? 'Spawn')
    .zeros(4);
  if (opts.profile !== false)
    b.raw(M.profile).str(p.profileId).u8(0x22, 0xee, 0xd4, 0x45, 0xc8).u8(0x08).u64(BigInt(p.id));
  return b.zeros(8).bytes();
}

/** Round clock (time.go readTime): `1F 07 EF C9 04 [u32 s]`; Y7: `1E F1 11 AB [u8 n]["m:ss"]`. */
export function clockRecord(seconds: number, y7 = false): Uint8Array {
  if (y7)
    return new Bytes()
      .raw(M.timeY7)
      .str(`${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`)
      .bytes();
  return new Bytes().raw(M.time).u8(0x04).u32(seconds).bytes();
}

const tlv4 = (b: Bytes, hash: number, v = 0) => b.u8(0x22).u32(hash).u8(4).u32(v);

/**
 * Kill feed row as real Y9S1U3–Y11S3 rows are laid out: `[0x23 u64 row]` marker `[u32]` then 0x22 property
 * TLVs. It satisfies r6-dissect's fixed skips (38 / 15 / 56) and the fork's property-list reader. With
 * `y11s2`, a 0x26 list element is inserted first, which breaks the fixed layout (as the fork reports).
 */
export function feedRow(
  k: {
    killer: string;
    victim: string;
    headshot: boolean;
    weapon?: bigint;
    row?: bigint;
    killerTeam?: number;
    victimTeam?: number;
  },
  y11s2 = false,
): Uint8Array {
  const b = new Bytes();
  if (k.row !== undefined) b.u8(0x23).u64(k.row);
  b.raw(M.feedback).u32(0);
  if (y11s2) b.u8(0x26).u32(0x11111111).u32(0).u8(1).u8(7);
  b.u8(0x22).u32(0x22222222).u8(8).u64(0);
  b.u8(0x22).u32(0x33333333).u8(8).u64(0);
  b.u8(0x22).u32(0x44444444).u8(1).u8(0); // its value byte is r6-dissect's "size" (0 = kill)
  b.u8(0x22).u32(0xba3c13d9).str(k.killer);
  tlv4(b, 0x70de98c1, k.killerTeam ?? 1);
  b.u8(0x22).u32(0x700f19ac).str(k.victim);
  tlv4(b, 0x507b2e78, k.victimTeam ?? 2);
  tlv4(b, 0xd13da88d);
  tlv4(b, 0x3187b853);
  tlv4(b, 0x0b64ada5);
  tlv4(b, 0x37bf3e90);
  b.u8(0x22)
    .u32(0x4ea45bc3)
    .u8(1)
    .u8(k.headshot ? 1 : 0);
  b.u8(0x22)
    .u32(0x65dd6cf8)
    .u8(8)
    .u64(k.weapon ?? 0n);
  return b.u8(0x00).zeros(64).bytes();
}

const ACTIVITY2 = [0x00, 0x00, 0x00, 0x22, 0xe3, 0x09, 0x00, 0x79];
const KILL_INDICATOR = [0x22, 0xd9, 0x13, 0x3c, 0xba];

/** Kill feed entry before Y9S1 (feedback.go): marker, 1 byte, `activity2`, size 0, kill indicator, names. */
export function feedRowY8(k: { killer: string; victim: string; headshot: boolean }): Uint8Array {
  const b = new Bytes().raw(M.feedback).u8(0).zeros(6).raw(ACTIVITY2).u8(0).raw(KILL_INDICATOR).str(k.killer);
  b.zeros(15)
    .str(k.victim)
    .zeros(56)
    .u8(k.headshot ? 1 : 0);
  return b.zeros(16).bytes();
}

/** Text feed message before Y9S1 (feedback.go): `activity2`, then `[u8 n][text]`. */
export function feedTextY8(text: string): Uint8Array {
  return new Bytes().raw(M.feedback).u8(0).raw(ACTIVITY2).str(text).zeros(8).bytes();
}

/** Defuser timer (defuse.go):marker `[u8 n][timer]` 34 bytes `[4-byte dissect id]`. */
export function defuserRecord(timer: string, dissectId: number): Uint8Array {
  return new Bytes().raw(M.defuser).str(timer).zeros(34).u32(dissectId).zeros(4).bytes();
}

/** Site string (site.go readSpawn): marker `[u8 n][text]` 150 bytes `[5-byte pattern]`. */
export function siteRecord(text: string): Uint8Array {
  return new Bytes().raw(M.spawn).str(text).zeros(150).u8(0xfc, 0xc6, 0xa8, 0x60, 0x01).zeros(4).bytes();
}

/** Attacker operator swap before Y9S3 (player.go readAtkOpSwap). */
export function opSwapRecord(op: string, dissectId: number): Uint8Array {
  return new Bytes().raw(M.opSwap).u8(0x08).u64(BigInt(op)).zeros(5).u32(dissectId).zeros(4).bytes();
}

/** Scoreboard counters (scoreboard.go). */
export function scoreRecord(
  kind: 'score' | 'kills' | 'assists',
  value: number,
  dissectId: number,
): Uint8Array {
  return new Bytes()
    .raw(M[kind])
    .u8(0x04)
    .u32(value)
    .zeros(kind === 'score' ? 13 : 30)
    .u32(dissectId)
    .zeros(4)
    .bytes();
}

export interface FxHeaderPlayer {
  playerid: string;
  profileid?: string;
  playername: string;
  team: number;
  heroname?: string;
  alliance?: number;
  rolename?: string;
}

export interface FxHeader {
  version: string;
  code: number;
  players: FxHeaderPlayer[];
  worldid?: string;
  teamscore: [number, number];
  startingteamscore?: [number, number];
  recordingplayerid?: string;
  recordingprofileid?: string;
  roundnumber?: number;
}

function kvOf(h: FxHeader): [string, string][] {
  const kv: [string, string][] = [];
  const pk = (p: FxHeaderPlayer) => {
    kv.push(
      ['playerid', p.playerid],
      ['profileid', p.profileid ?? ''],
      ['playername', p.playername],
      ['team', String(p.team)],
    );
    kv.push(['heroname', p.heroname ?? '0'], ['alliance', String(p.alliance ?? 0)], ['roleimage', '0']);
    kv.push(['rolename', p.rolename ?? ''], ['roleportrait', '0']);
  };
  h.players.slice(0, 5).forEach(pk);
  kv.push(
    ['version', h.version],
    ['code', String(h.code)],
    ['datetime', '2023-03-19-17-24-50'],
    ['matchtype', '2'],
  );
  kv.push(['worldid', h.worldid ?? '237873412352'], ['recordingplayerid', h.recordingplayerid ?? '0']);
  kv.push(
    ['recordingprofileid', h.recordingprofileid ?? ''],
    ['additionaltags', ''],
    ['gamemodeid', '327933806'],
  );
  kv.push(
    ['roundspermatch', '12'],
    ['roundspermatchovertime', '3'],
    ['roundnumber', String(h.roundnumber ?? 0)],
  );
  kv.push(['overtimeroundnumber', '0'], ['teamname0', 'YOUR TEAM'], ['teamname1', 'OPPONENTS']);
  if (h.startingteamscore)
    kv.push(
      ['startingteamscore0', String(h.startingteamscore[0])],
      ['startingteamscore1', String(h.startingteamscore[1])],
    );
  kv.push(['gmsetting', '1'], ['gmsetting', '2'], ['id', 'f1x7e5-uuid']);
  h.players.slice(5).forEach(pk);
  kv.push(['teamscore0', String(h.teamscore[0])], ['teamscore1', String(h.teamscore[1])]);
  return kv;
}

/** `dissect\0` prefix, KV pairs and frame time table (v7/v8: `[u64 opaque][u32 n] n × [u32 frame][f64 s]`). */
export function prefix(version: number, h: FxHeader, frames: number, fps = 10): Bytes {
  const kv = kvOf(h);
  const b = new Bytes().raw([0x64, 0x69, 0x73, 0x73, 0x65, 0x63, 0x74, 0]).u32(version).lstr('UNKNOWN');
  b.u32(0)
    .u32(frames - 1)
    .u64(kv.length);
  for (const [k, v] of kv) b.lstr(k).lstr(v);
  b.u32(1234).u32(5678).u32(frames);
  for (let i = 0; i < frames; i++) b.u32(i).f64(i / fps);
  return b;
}

export interface FxEntry {
  tick: number;
  data: Uint8Array;
}

export const HUD = 0x0bdd8fa9;

/** Container v7 (single stream, Y8S1–Y8S3): the decompressed data, then split into ~256 KiB raw zstd frames. */
export function buildV7(
  h: FxHeader,
  opening: Uint8Array,
  entries: FxEntry[],
  frames: number,
  opts: { frameSize?: number; seekTable?: boolean } = {},
): Uint8Array {
  const b = prefix(7, h, frames);
  b.u32(0).u32(0).u32(0); // aux, history, history payloads
  b.u32(1)
    .u64(0x1234n)
    .i32(-1)
    .u32(HUD)
    .u32(0)
    .u32(frames - 1)
    .u8(0)
    .u32(13); // registry: one HUD stream, id 13
  b.u32(1)
    .u32(opening.length + 8)
    .u32(13)
    .u64(opening.length)
    .raw(opening); // opening [u64 len][payload]
  b.u64(1).u32(0).u32(8); // block table
  const blk = new Bytes()
    .u32(0)
    .u32(frames - 1)
    .u64(1);
  blk.u32(13).u32(HUD).u64(0x1234n).u8(0).u64(entries.length);
  for (const e of entries) blk.u32(e.tick).u64(e.data.length).raw(e.data);
  const blkBytes = blk.bytes();
  b.u32(1).u32(blkBytes.length).u32(8).raw(blkBytes);
  return streamFrames(b.bytes(), opts.frameSize ?? 256 * 1024, opts.seekTable ?? true);
}

/** Split data into raw zstd frames, optionally followed by the frame size table (zstdFrames.ts isSeekTable). */
export function streamFrames(data: Uint8Array, frameSize: number, seekTable: boolean): Uint8Array {
  const out = new Bytes();
  const rows: [number, number][] = [];
  for (let o = 0; o < data.length; o += frameSize) {
    const f = zstdStore(data.subarray(o, Math.min(data.length, o + frameSize)));
    rows.push([f.length, Math.min(frameSize, data.length - o)]);
    out.raw(f);
  }
  if (seekTable) {
    const at = out.length;
    out.u32(rows.length);
    for (const [c, r] of rows) out.u32(c).u32(r);
    out.u64(at).u64(0x21a39cb7e55f886dn);
  }
  return out.bytes();
}

function blob(payload: Uint8Array): Uint8Array {
  const z = zstdStore(payload);
  return new Bytes()
    .u32(1)
    .raw(new TextEncoder().encode('200VRPMC'))
    .u32(payload.length)
    .u32(z.length)
    .raw(z)
    .bytes();
}

/** Container v8 (chunked, Y8S4+ and Y11S3): rec-format.md §1.2–1.4 with one static blob and one HUD channel. */
export function buildV8(
  h: FxHeader,
  staticPayload: Uint8Array,
  entries: FxEntry[],
  frames: number,
): Uint8Array {
  const b = prefix(8, h, frames);
  b.zeros(12).u32(1);
  b.u32(0x1234)
    .u32(0)
    .u32(HUD)
    .u32(0)
    .u32(frames - 1)
    .u8(0)
    .u32(13); // StreamInfo (25 B)
  const staticBlob = blob(new Bytes().u64(staticPayload.length).raw(staticPayload).bytes());
  const locCount = 1;
  const staticAt = b.length + 4 + 36 * locCount;
  b.u32(locCount).u32(13).u64(staticAt).u64(staticBlob.length).u64(staticBlob.length).u32(0).i32(-1);
  b.raw(staticBlob);
  // frame stream: [u32 first][u32 last][u64 channels] + channel [u32 hash][u64 key][u8][u64 count] + entries
  const fs = new Bytes()
    .u32(0)
    .u32(frames - 1)
    .u64(1);
  fs.u32(HUD)
    .u64(0x1234n)
    .u8(0)
    .u64(entries.length + 1);
  for (const e of entries) fs.u32(e.tick).u64(e.data.length).raw(e.data);
  fs.u32(frames - 1).u64(0); // terminator
  const frameBlob = blob(fs.bytes());
  const descAt = b.length;
  b.u32(1).u64(0).u32(14).u32(1);
  const fsAt = descAt + 20 + 36;
  b.u32(14).u64(fsAt).u64(frameBlob.length).u64(frameBlob.length).u32(0).u32(0);
  b.raw(frameBlob);
  return b.bytes();
}

export const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

// ── scenario players and rounds shared by the tests ──

export const OPS = {
  ash: '92270642656',
  thermite: '92270642760',
  sledge: '92270642344',
  thatcher: '92270642422',
  twitch: '92270644111',
  ace: '104189664390',
  mute: '92270642318',
  smoke: '92270642396',
  bandit: '92270642526',
  castle: '92270642682',
  jager: '92270642604',
};

const fx = (name: string, op: string, i: number): FxPlayer => ({
  name,
  op,
  dissectId: 0x1000 + i,
  id: String(7000 + i),
  profileId: `profile-${i}`,
});
export const ATK = [
  fx('Atk1', OPS.ash, 1),
  fx('Atk2', OPS.thermite, 2),
  fx('Atk3', OPS.sledge, 3),
  fx('Atk4', OPS.thatcher, 4),
  fx('Atk5', OPS.twitch, 5),
];
export const DEF = [
  fx('Def1', OPS.mute, 6),
  fx('Def2', OPS.smoke, 7),
  fx('Def3', OPS.bandit, 8),
  fx('Def4', OPS.castle, 9),
  fx('Def5', OPS.jager, 10),
];

/** A Y8S2 round in container v7: attackers (team 0) eliminate the defenders, with a plant and a swap. */
export function y8Round(): { header: FxHeader; entries: FxEntry[] } {
  const header: FxHeader = {
    version: 'Y8S2',
    code: CODES.Y8S2,
    // older headers list only some players (here the defenders)
    players: DEF.map((p) => ({ playerid: p.id, profileid: p.profileId, playername: p.name, team: 1 })),
    teamscore: [1, 0],
    recordingprofileid: 'profile-6',
    recordingplayerid: DEF[0].id,
  };
  const entries: FxEntry[] = [];
  [...ATK, ...DEF].forEach((p, i) => {
    entries.push({ tick: 5 + i, data: playerRecord(p) });
  });
  entries.push(
    { tick: 20, data: clockRecord(45) },
    { tick: 40, data: opSwapRecord(OPS.ace, ATK[4].dissectId) },
    { tick: 300, data: clockRecord(30) },
    { tick: 460, data: clockRecord(180) },
    { tick: 470, data: siteRecord('2F Master<br/>Kids Bedroom') },
    { tick: 600, data: feedRowY8({ killer: 'Atk1', victim: 'Def1', headshot: true }) },
    { tick: 610, data: feedTextY8('Atk1 has found the bomb objective') },
    { tick: 650, data: feedRowY8({ killer: 'Atk2', victim: 'Def2', headshot: false }) },
    { tick: 700, data: feedRowY8({ killer: 'Def3', victim: 'Atk3', headshot: true }) },
    { tick: 750, data: feedRowY8({ killer: 'Atk1', victim: 'Def3', headshot: false }) },
    { tick: 800, data: feedRowY8({ killer: 'Atk4', victim: 'Def4', headshot: false }) },
    { tick: 820, data: defuserRecord('7.00', ATK[1].dissectId) },
    { tick: 821, data: defuserRecord('6.90', ATK[1].dissectId) },
    { tick: 850, data: feedRowY8({ killer: 'Atk1', victim: 'Def5', headshot: false }) },
    { tick: 851, data: feedRowY8({ killer: 'Atk1', victim: 'Def5', headshot: false }) }, // re-sent entry
    { tick: 890, data: defuserRecord('0.00', ATK[1].dissectId) },
    { tick: 900, data: clockRecord(135) },
    { tick: 905, data: scoreRecord('kills', 3, ATK[0].dissectId) },
    { tick: 906, data: scoreRecord('score', 450, ATK[0].dissectId) },
  );
  return { header, entries };
}

// ── Y9S3 property-tree records (unit 142; tree.ts) ──

export const TREE_HASH = {
  kills: 0x9db1d21c,
  deaths: 0x725d9ccd,
  assists: 0x9e7f734d,
  score: 0x804fdaec,
  teamRef: 0x50161c95,
  statsLink: 0x389b21eb,
  defuserLink: 0xca8dc027,
  defuserProgress: 0xeb7fa3e9,
};

/** `0x1b [u64 parent][u32 hash][u64 child]`. */
export function treeLink(parent: number, hash: number, child: number): Uint8Array {
  return new Bytes().u8(0x1b).u64(parent).u32(hash).u64(child).bytes();
}

/**
 * `0x23 [u64 entity]` then 4-byte properties (`0x22` after the first); `list` inserts a `0x26` list element
 * after the first property, as real stats records carry.
 */
export function treeProps(entity: number, props: [number, number][], list = false): Uint8Array {
  const b = new Bytes().u8(0x23).u64(entity);
  props.forEach(([hash, v], i) => {
    if (i > 0) b.u8(0x22);
    b.u32(hash).u8(4).i32(v);
    if (i === 0 && list) b.u8(0x26).u32(0x11111111).u32(1).u8(1).u8(0);
  });
  return b.zeros(4).bytes();
}

/** Y9S3 player record: the defuser link (player entity) and team reference just before the name marker. */
export function playerRecordY9S3(p: FxPlayer, entity: number, team: number): Uint8Array {
  const refs = new Bytes()
    .raw(treeLink(entity, TREE_HASH.defuserLink, 0))
    .u8(0x22)
    .u32(0x8d86c8dc)
    .u8(1, 1)
    .u8(0x22)
    .u32(TREE_HASH.teamRef)
    .u8(8)
    .u64(team);
  return concat(refs.bytes(), playerRecord(p));
}

/** Y9S3 defuser timer: a property of the carrier's defuser entity; the old carrier id slot holds junk. */
export function defuserRecordY9S3(entity: number, timer: string): Uint8Array {
  return new Bytes()
    .u8(0x23)
    .u64(entity)
    .u32(TREE_HASH.defuserProgress)
    .u8(4)
    .u32(0x3f000000)
    .raw(M.defuser)
    .str(timer)
    .zeros(34)
    .u32(0xdeadbeef)
    .zeros(4)
    .bytes();
}

export const Y9S3_ENT = {
  player: (i: number) => 0xf0040100 + i,
  stats: (i: number) => 0xf0040200 + i,
  team: (t: number) => 0xf0040010 + t,
  defuser: 0xf0040300,
};

/**
 * A Y9S3 round (container v8, third round, 1–1 before, 2–1 after): attackers (team 0) plant, then eliminate
 * the last defender before the defuser goes off. Header starting scores are missing, as in real Y9S3 files.
 */
export function y9s3Round(): { header: FxHeader; entries: FxEntry[] } {
  const header: FxHeader = {
    version: 'Y9S3',
    code: CODES.Y9S3,
    players: DEF.map((p) => ({ playerid: p.id, profileid: p.profileId, playername: p.name, team: 1 })),
    teamscore: [2, 1],
    roundnumber: 2,
    recordingprofileid: 'profile-6',
    recordingplayerid: DEF[0].id,
  };
  const all = [...ATK, ...DEF];
  const E = Y9S3_ENT;
  const H = TREE_HASH;
  const entries: FxEntry[] = [];
  all.forEach((p, i) => {
    entries.push({ tick: 5 + i, data: playerRecordY9S3(p, E.player(i), E.team(i < 5 ? 0 : 1)) });
  });
  all.forEach((_, i) => {
    entries.push({ tick: 15, data: treeLink(E.player(i), H.statsLink, E.stats(i)) });
    // match totals at the round start: Atk1 has 4 kills, every defender 1 death from the earlier rounds
    const k = i === 0 ? 4 : 0;
    const d = i >= 5 ? 1 : 0;
    entries.push({
      tick: 15,
      data: treeProps(
        E.stats(i),
        [
          [H.kills, k],
          [H.deaths, d],
          [H.assists, 0],
          [H.score, k * 100],
        ],
        i === 0,
      ),
    });
  });
  entries.push(
    { tick: 16, data: treeProps(E.team(0), [[H.score, 1]]) },
    { tick: 16, data: treeProps(E.team(1), [[H.score, 1]]) },
    { tick: 20, data: clockRecord(45) },
    { tick: 25, data: treeLink(E.player(1), H.defuserLink, E.defuser) },
    { tick: 26, data: defuserRecordY9S3(E.defuser, '') }, // round-start packet: no attempt
    { tick: 300, data: clockRecord(30) },
    { tick: 460, data: clockRecord(180) },
    { tick: 600, data: feedRow({ killer: 'Atk1', victim: 'Def1', headshot: true }) },
    { tick: 650, data: feedRow({ killer: 'Atk2', victim: 'Def2', headshot: false }) },
    { tick: 700, data: feedRow({ killer: 'Def3', victim: 'Atk3', headshot: true }) },
    { tick: 750, data: feedRow({ killer: 'Atk1', victim: 'Def3', headshot: false }) },
    { tick: 800, data: feedRow({ killer: 'Atk4', victim: 'Def4', headshot: false }) },
    { tick: 820, data: defuserRecordY9S3(E.defuser, '7.00') },
    { tick: 821, data: defuserRecordY9S3(E.defuser, '6.90') },
    { tick: 890, data: defuserRecordY9S3(E.defuser, '0.00') },
    { tick: 900, data: clockRecord(40) },
    { tick: 920, data: feedRow({ killer: 'Atk1', victim: 'Def5', headshot: false }) },
    { tick: 925, data: treeProps(E.stats(0), [[H.kills, 7]]) },
    { tick: 926, data: treeProps(E.stats(0), [[H.score, 700]]) },
    { tick: 927, data: treeProps(E.stats(5), [[H.deaths, 2]]) },
    { tick: 930, data: treeProps(E.team(0), [[H.score, 2]]) },
  );
  return { header, entries };
}
