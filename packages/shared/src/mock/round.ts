/**
 * Deterministic, rich mock round for development and e2e tests (no game data required).
 * Geometry matches createMockMapScene (see layout.ts). Contents:
 *  - 10 players (team 0 = attackers 0–4, team 1 = defenders 5–9) with real operator names
 *  - prep 0–45 s, action 45–157 s, plant 150→157 s, post-plant 157–202 s, defuse complete 202 s
 *  - kills incl. headshots + a teamkill, a DBNO + revive, a prep operator swap
 *  - shots (bursts at ~80 ms cadence before each kill + suppressive fire) with magazine + reloads
 *  - view quaternions (yaw/pitch/lean roll), zoom (ADS before kills), stance (crouch/prone), speed,
 *    foot IK gait cycle, 2 drones (prep), a security camera, a frag grenade + explosion
 *  - destruction (unit 35, layout.ts MOCK_BREAKABLES): soft-wall bullet / shotgun / melee / breach holes
 *    56–66 s, hatch blown 90 s, floor melee holes 92 s, barricade B (replay entity) meleed and broken
 *    50–50.6 s, map barricade A broken 64 s, cabinet blown into pieces by the frag at 143 s; melee swings
 *  - KNOWN GEOMETRY: player 0 walks along +X while facing +X from t=45 to t=55 (x −35 → −5, y 0, z 0)
 * The `seed` only jitters small details (pitch noise); event timing is fixed.
 */
import type { TeamIndex, Vec3 } from '../contracts/common';
import type { DestructionEvent, MeleeEvent } from '../contracts/destruction';
import type {
  ClockTrack,
  DeviceTrack,
  GameEvent,
  HealthTrack,
  IkTrack,
  KillEvent,
  Loadout,
  MiscObject,
  PlayerInfo,
  PlayerTrack,
  RoundData,
  RoundHeader,
  ViewTrack,
  WeaponTrack,
} from '../contracts/replay';
import { quatFromYawPitch } from '../math/quat';
import { mulberry32 } from '../util';
import {
  MOCK_BARRICADE_ENTITIES,
  MOCK_BREAKABLES,
  MOCK_CAMERA,
  MOCK_MAP_KEY,
  MOCK_SITES,
  MOCK_WORLD_ID,
} from './layout';

type Key = [t: number, x: number, y: number, z: number];

const HZ = 28.6;
const DT = 1 / HZ;
export const MOCK_ROUND_DURATION = 210;
export const MOCK_PHASES = { prepStart: 0, actionStart: 45, plantAt: 157, end: 205 };

interface MockPlayerDef {
  name: string;
  op: string;
  key: string;
  team: TeamIndex;
  primary: string;
  secondary: string;
  heroName?: string;
  keys: Key[];
}

const PLAYERS: MockPlayerDef[] = [
  // attackers (team 0) — spawn at prep end (t = 45) outside the west wall
  {
    name: 'MockAlpha',
    op: 'THERMITE',
    key: 'thermite',
    team: 0,
    primary: '556XI',
    secondary: '5.7 USG',
    heroName: '423855929',
    keys: [
      [45, -35, 0, 0],
      [55, -5, 0, 0],
      [60, -5, 0, 0],
      [70, 0, 3, 0],
      [125, 2, 4, 0],
      [135, 4, -8, 0],
      [137, 6, -8, 0],
      [143, 12, -8, 3.4],
      [150, 9, 3, 3.4],
    ],
  },
  {
    name: 'MockBravo',
    op: 'ASH',
    key: 'ash',
    team: 0,
    primary: 'R4-C',
    secondary: '5.7 USG',
    keys: [
      [45, -35, 4, 0],
      [62, -15, 4, 0],
      [70, -12, 4, 0],
    ],
  },
  {
    name: 'MockCharlie',
    op: 'SLEDGE',
    key: 'sledge',
    team: 0,
    primary: 'L85A2',
    secondary: 'P226 MK 25',
    keys: [
      [45, -35, -4, 0],
      [60, -15, -4, 0],
      [80, -6, -6, 0],
      [94, 0, -6, 0],
      [104, 1, -7, 0],
      [110, 6, -8, 0],
      [116, 12, -8, 3.4],
      [130, 9, 2, 3.4],
    ],
  },
  {
    name: 'MockDelta',
    op: 'THATCHER',
    key: 'thatcher',
    team: 0,
    primary: 'AR33',
    secondary: 'P226 MK 25',
    keys: [
      [45, -35, 8, 0],
      [65, -15, 8, 0],
      [90, -10, 8, 0],
      [118, 4, -8, 0],
      [120, 6, -8, 0],
      [126, 12, -8, 3.4],
      [140, 9, 5, 3.4],
    ],
  },
  {
    name: 'MockEcho',
    op: 'HIBANA',
    key: 'hibana',
    team: 0,
    primary: 'TYPE-89',
    secondary: 'BEARING 9',
    keys: [
      [45, -35, -8, 0],
      [70, -15, -8, 0],
      [100, -6, -8, 0],
      [133, 5, -8, 0],
      [134, 6, -8, 0],
      [140, 12, -8, 3.4],
      [150, 11, 0, 3.4],
    ],
  },
  // defenders (team 1) — inside from t = 0
  {
    name: 'MockFoxtrot',
    op: 'VALKYRIE',
    key: 'valkyrie',
    team: 1,
    primary: 'MPX',
    secondary: 'D-50',
    keys: [
      [0, -8, 5, 0],
      [20, -10, 2, 0],
    ],
  },
  {
    name: 'MockGolf',
    op: 'MUTE',
    key: 'mute',
    team: 1,
    primary: 'MP5K',
    secondary: 'SMG-11',
    keys: [
      [0, 3, -3, 0],
      [40, -2, -5, 0],
    ],
  },
  {
    name: 'MockHotel',
    op: 'JÄGER',
    key: 'jager',
    team: 1,
    primary: '416-C CARBINE',
    secondary: 'P12',
    keys: [
      [0, 2, -6, 0],
      [60, 3, -7, 0],
      [150, 5, -8, 0],
      [151, 6, -8, 0],
      [157, 12, -8, 3.4],
      [165, 12, 0, 3.4],
      [192, 9.5, 5, 3.4],
    ],
  },
  {
    name: 'MockIndia',
    op: 'BANDIT',
    key: 'bandit',
    team: 1,
    primary: 'MP7',
    secondary: 'P12',
    keys: [
      [0, 10, 6, 3.4],
      [40, 12, 8, 3.4],
      [100, 12, 7.5, 3.4],
      [178, 9.5, 5.5, 3.4],
    ],
  },
  {
    name: 'MockJuliet',
    op: 'KAPKAN',
    key: 'kapkan',
    team: 1,
    primary: '9X19VSN',
    secondary: 'PMM',
    keys: [
      [0, 8, 7, 3.4],
      [60, 13, 7, 3.4],
    ],
  },
];

const KILLS: { t: number; killer: number; victim: number; headshot: boolean }[] = [
  { t: 70, killer: 5, victim: 1, headshot: true },
  { t: 82, killer: 0, victim: 6, headshot: false },
  { t: 110, killer: 8, victim: 9, headshot: false },
  { t: 125, killer: 0, victim: 5, headshot: true },
  { t: 165, killer: 7, victim: 2, headshot: false },
  { t: 187, killer: 4, victim: 8, headshot: true },
];

const STANCES: { p: number; t0: number; t1: number; s: number }[] = [
  { p: 3, t0: 150, t1: 157, s: 1 },
  { p: 7, t0: 195, t1: 202, s: 1 },
  { p: 8, t0: 180, t1: 187, s: 1 },
  { p: 9, t0: 80, t1: 100, s: 2 },
];
const LEANS: { p: number; t0: number; t1: number; l: number }[] = [
  { p: 0, t0: 120, t1: 125.5, l: 1 },
  { p: 5, t0: 65, t1: 72, l: 2 },
];

function posAt(keys: Key[], t: number): Vec3 {
  if (t <= keys[0][0]) return [keys[0][1], keys[0][2], keys[0][3]];
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (t <= b[0]) {
      const u = (t - a[0]) / (b[0] - a[0] || 1);
      return [a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u, a[3] + (b[3] - a[3]) * u];
    }
  }
  const l = keys[keys.length - 1];
  return [l[1], l[2], l[3]];
}

function yawTo(from: Vec3, to: Vec3): number {
  return Math.atan2(-(to[0] - from[0]), to[1] - from[1]);
}

function u64hex(v: number): string {
  return String(v >>> 0);
}

export interface MockRoundOptions {
  seed?: number;
  file?: string;
  matchId?: string;
  roundIndex?: number;
}

/** Unit 150: a stable decimal stand-in weapon hash per weapon name (FNV-1a + an offset). */
export function mockWeaponHash(name: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return String(900_000_000_000 + (h >>> 0));
}

export function createMockRound(seedOrOpts: number | MockRoundOptions = 1): RoundData {
  const opts = typeof seedOrOpts === 'number' ? { seed: seedOrOpts } : seedOrOpts;
  const rnd = mulberry32(opts.seed ?? 1);
  const matchId = opts.matchId ?? 'Match-2026-01-01_12-00-00-0000';
  const roundIndex = opts.roundIndex ?? 4;
  const file = opts.file ?? `mock://${matchId}/R${String(roundIndex + 1).padStart(2, '0')}.rec`;
  const startTime = Date.UTC(2026, 0, 1, 12, 20, 0);

  const deathAt = new Map<number, number>();
  for (const k of KILLS) deathAt.set(k.victim, k.t);

  const players: PlayerInfo[] = PLAYERS.map((p, i) => ({
    index: i,
    playerId: String(1000000000000000000n + BigInt(i)),
    profileId: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    name: p.name,
    teamIndex: p.team,
    alliance: p.team === 0 ? 3 : 4,
    operator: { key: p.key, name: p.op, heroName: p.heroName, side: p.team === 0 ? 'attacker' : 'defender' },
    isRecordingPlayer: i === 0,
  }));

  const header: RoundHeader = {
    version: 'Y11S3_Alpha04',
    code: 10048442,
    datetime: '2026-01-01-12-20-00',
    matchType: 2,
    worldId: MOCK_WORLD_ID,
    gameModeId: '327933806',
    roundsPerMatch: 9,
    roundsPerMatchOvertime: 3,
    roundNumber: roundIndex,
    overtimeRoundNumber: 0,
    teamNames: ['Team A', 'Team B'],
    startingScores: [2, 1],
    finalScores: [2, 2],
    matchUuid: '00000000-0000-4000-8000-00000000mock',
    startTime,
    endTime: startTime + MOCK_ROUND_DURATION * 1000,
    recordingPlayerId: players[0].playerId,
    recordingProfileId: players[0].profileId,
    playlistCategory: 'ranked',
    maxPlayersPerTeam: 5,
    raw: [
      ['version', 'Y11S3_Alpha04'],
      ['worldid', MOCK_WORLD_ID],
    ],
  };

  // ── weapons / shots ──
  const events: GameEvent[] = [];
  const shotTimes: number[][] = PLAYERS.map(() => []);
  for (const k of KILLS) for (let j = 0; j < 6; j++) shotTimes[k.killer].push(k.t - 0.08 * (5 - j));
  for (let j = 0; j < 8; j++) shotTimes[4].push(100 + 0.09 * j);
  for (let j = 0; j < 5; j++) shotTimes[5].push(60 + 0.08 * j);
  const weapons: WeaponTrack[] = [];
  PLAYERS.forEach((p, i) => {
    const times = shotTimes[i].sort((a, b) => a - b);
    const entityId = u64hex(0xf00c2000 + i);
    const tt: number[] = [p.team === 0 ? 45 : 0];
    const mag: number[] = [30];
    const res: number[] = [150];
    let m = 30;
    let r = 150;
    let burstEnd = -1;
    for (let s = 0; s < times.length; s++) {
      const t = times[s];
      m -= 1;
      tt.push(t);
      mag.push(m);
      res.push(r);
      events.push({
        kind: 'shot',
        t,
        player: i,
        weaponEntity: entityId,
        weaponName: p.primary,
        count: 1,
        magazine: m,
      });
      const next = times[s + 1];
      if (next === undefined || next - t > 0.5) burstEnd = t;
      if (burstEnd === t && m < 22) {
        const rt = t + 2.2;
        r -= 30 - m;
        m = 30;
        tt.push(rt);
        mag.push(m);
        res.push(r);
        events.push({ kind: 'reload', t: rt, player: i, weaponEntity: entityId, magazine: m });
      }
    }
    weapons.push({
      entityId,
      ownerPlayerIndex: i,
      name: p.primary,
      slot: 2,
      t: Float32Array.from(tt),
      magazine: Int16Array.from(mag),
      reserve: Int16Array.from(res),
    });
  });

  // ── kills & other events ──
  for (const k of KILLS) {
    const ev: KillEvent = {
      kind: 'kill',
      t: k.t,
      killer: k.killer,
      victim: k.victim,
      headshot: k.headshot,
      teamkill: PLAYERS[k.killer].team === PLAYERS[k.victim].team,
      weaponName: PLAYERS[k.killer].primary,
      // unit 150: a stand-in weapon hash (the kill-feed icon's uid in real replays; mock icons are placeholders)
      weaponHash: mockWeaponHash(PLAYERS[k.killer].primary),
    };
    events.push(ev);
  }
  events.push(
    { kind: 'phase', t: 0, phase: 'prep' },
    {
      kind: 'operatorSwap',
      t: 15,
      player: 6,
      from: { name: 'SMOKE', key: 'smoke' },
      to: { name: 'MUTE', key: 'mute' },
    },
    { kind: 'phase', t: 45, phase: 'action' },
    { kind: 'message', t: 47, text: 'Attackers have located the bombs' },
    { kind: 'damage', t: 82.4, victim: 0, amount: 30, by: 6 },
    { kind: 'damage', t: 94, victim: 2, amount: 65, by: 7 },
    { kind: 'dbno', t: 95, victim: 2, by: 7 },
    { kind: 'revive', t: 101, player: 2, by: 4 },
    {
      kind: 'gadget',
      t: 140,
      action: 'throw',
      player: 4,
      gadget: 'frag_grenade',
      entityId: u64hex(0xf00c4000),
    },
    {
      kind: 'explosion',
      t: 143,
      pos: [12, 2, 3.5],
      gadget: 'frag_grenade',
      player: 4,
      entityId: u64hex(0xf00c4000),
    },
    { kind: 'plant', t: 150, phase: 'start', player: 3, site: MOCK_SITES.A.name, pos: MOCK_SITES.A.pos },
    { kind: 'plant', t: 157, phase: 'complete', player: 3, site: MOCK_SITES.A.name, pos: MOCK_SITES.A.pos },
    { kind: 'phase', t: 157, phase: 'postPlant' },
    { kind: 'defuse', t: 180, phase: 'start', player: 8 },
    { kind: 'defuse', t: 187, phase: 'cancel', player: 8 },
    { kind: 'defuse', t: 195, phase: 'start', player: 7 },
    { kind: 'defuse', t: 202, phase: 'complete', player: 7 },
    { kind: 'roundEnd', t: 203, winnerTeam: 1, reason: 'defuse' },
    { kind: 'phase', t: 205, phase: 'end' },
  );
  events.push(...mockDestruction());
  events.sort((a, b) => a.t - b.t);

  // ── player tracks ──
  const tracks: PlayerTrack[] = PLAYERS.map((p, i) => {
    const start = p.team === 0 ? 45 : 0;
    const died = deathAt.get(i);
    const end = died !== undefined ? died + 3.5 : MOCK_ROUND_DURATION;
    const n = Math.floor((end - start) / DT) + 1;
    const t = new Float32Array(n);
    const pos = new Float32Array(n * 3);
    const bodyQ = new Float32Array(n * 4);
    const vq = new Float32Array(n * 4);
    const zoom = new Float32Array(n);
    const stance = new Uint8Array(n);
    const lean = new Uint8Array(n);
    const speed = new Float32Array(n);
    const lFoot = new Float32Array(n * 3);
    const rFoot = new Float32Array(n * 3);
    let yaw = i < 5 ? -Math.PI / 2 : Math.PI / 2;
    let gait = 0;
    const pitchPhase = rnd() * Math.PI * 2;
    for (let s = 0; s < n; s++) {
      const ts = start + s * DT;
      const tq = died !== undefined ? Math.min(ts, died) : ts;
      t[s] = ts;
      const a = posAt(p.keys, tq);
      const b = posAt(p.keys, tq + 0.1);
      const vx = (b[0] - a[0]) / 0.1;
      const vy = (b[1] - a[1]) / 0.1;
      const v = died !== undefined && ts >= died ? 0 : Math.hypot(vx, vy);
      pos.set(a, s * 3);
      speed[s] = v;
      if (v > 0.2) yaw = Math.atan2(-vx, vy);
      // aim at the victim during the 1.5 s before own kills
      for (const k of KILLS) {
        if (k.killer === i && ts > k.t - 1.5 && ts <= k.t + 0.2)
          yaw = yawTo(a, posAt(PLAYERS[k.victim].keys, k.t));
      }
      let st = 0;
      for (const x of STANCES) if (x.p === i && ts >= x.t0 && ts < x.t1) st = x.s;
      let ln = 0;
      for (const x of LEANS) if (x.p === i && ts >= x.t0 && ts < x.t1) ln = x.l;
      let z = 1;
      for (const k of KILLS) if (k.killer === i && ts > k.t - 1.5 && ts <= k.t + 0.3) z = 0.9;
      const pitch = 0.04 * Math.sin(ts * 0.7 + pitchPhase) - (st === 2 ? 0.05 : 0);
      const roll = ln === 1 ? 0.11 : ln === 2 ? -0.11 : 0;
      bodyQ.set(quatFromYawPitch(yaw), s * 4);
      vq.set(quatFromYawPitch(yaw, pitch, roll), s * 4);
      zoom[s] = z;
      stance[s] = st;
      lean[s] = ln;
      if (v > 0.3) gait += (DT * 2 * Math.PI * v) / (3 * 0.69);
      const sw = Math.sin(gait);
      const stride = v > 0.3 ? 0.3 * Math.min(1, v / 3) : 0;
      lFoot.set([-0.12, stride * sw, 0.1 + (v > 0.3 ? 0.12 * Math.max(0, sw) : 0)], s * 3);
      rFoot.set([0.12, -stride * sw, 0.1 + (v > 0.3 ? 0.12 * Math.max(0, -sw) : 0)], s * 3);
    }
    const view: ViewTrack = { t, q: vq, zoom, stance, lean, speed };
    const ik: IkTrack = { t, lFoot, rFoot, held: [{ t: start, right: weapons[i].entityId }] };
    const tr: PlayerTrack = {
      playerIndex: i,
      t,
      pos,
      bodyT: t,
      bodyQ,
      view,
      ik,
      presence: [
        { start, end: died !== undefined ? died + 3.5 : undefined, pawnEntityId: u64hex(0xf00c1000 + i) },
      ],
    };
    return tr;
  });
  tracks[0].viewing = [{ start: 5, end: 40, entityId: u64hex(0xf00c3000), viewType: 2 }];
  tracks[2].viewing = [{ start: 10, end: 38, entityId: u64hex(0xf00c3001), viewType: 2 }];
  tracks[9].viewing = [{ start: 114, entityId: u64hex(0xf00c3100), viewType: 3 }];

  // ── devices ──
  const devicePath = (keys: Key[], t0: number, t1: number, withQ: boolean) => {
    const n = Math.floor((t1 - t0) / DT) + 1;
    const t = new Float32Array(n);
    const pos = new Float32Array(n * 3);
    const q = withQ ? new Float32Array(n * 4) : undefined;
    let yaw = -Math.PI / 2;
    for (let s = 0; s < n; s++) {
      const ts = t0 + s * DT;
      const a = posAt(keys, ts);
      const b = posAt(keys, ts + 0.1);
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) > 0.01) yaw = Math.atan2(-(b[0] - a[0]), b[1] - a[1]);
      t[s] = ts;
      pos.set(a, s * 3);
      q?.set(quatFromYawPitch(yaw), s * 4);
    }
    return { t, pos, q };
  };
  const d0 = devicePath(
    [
      [5, -30, 0, 0.1],
      [20, -10, 0, 0.1],
      [30, -2, 5, 0.1],
      [40, 4, 6, 0.1],
    ],
    5,
    40,
    true,
  );
  const d1 = devicePath(
    [
      [10, -30, -4, 0.1],
      [25, -12, -6, 0.1],
      [38, -4, -6, 0.1],
    ],
    10,
    38,
    true,
  );
  const frag = devicePath(
    [
      [140, 12, -8, 4.9],
      [141.5, 12, -3, 5.2],
      [143, 12, 2, 3.6],
    ],
    140,
    143,
    false,
  );
  const camQ = quatFromYawPitch(MOCK_CAMERA.yaw, -0.25);
  const devices: DeviceTrack[] = [
    {
      entityId: u64hex(0xf00c3000),
      kind: 'drone',
      ownerPlayerIndex: 0,
      gadget: 'drone',
      ...d0,
      spawn: 5,
      despawn: 40,
    },
    {
      entityId: u64hex(0xf00c3001),
      kind: 'drone',
      ownerPlayerIndex: 2,
      gadget: 'drone',
      ...d1,
      spawn: 10,
      despawn: 38,
    },
    {
      entityId: u64hex(0xf00c3100),
      kind: 'camera',
      gadget: 'security_camera',
      t: Float32Array.from([0]),
      pos: Float32Array.from(MOCK_CAMERA.pos),
      q: Float32Array.from(camQ),
      spawn: 0,
    },
    {
      entityId: u64hex(0xf00c4000),
      kind: 'projectile',
      ownerPlayerIndex: 4,
      gadget: 'frag_grenade',
      t: frag.t,
      pos: frag.pos,
      spawn: 140,
      despawn: 143,
    },
  ];

  // ── health ──
  const health: HealthTrack[] = PLAYERS.map((p, i) => {
    const pts: [number, number, number][] = [[p.team === 0 ? 45 : 0, 1, 0]];
    if (i === 0) pts.push([82.4, 0.7, 0]);
    if (i === 2) pts.push([94, 0.35, 0], [95, 0.1, 1], [101, 0.2, 0]);
    const died = deathAt.get(i);
    if (died !== undefined) pts.push([died, 0, 0]);
    return {
      entityId: u64hex(0xf00c1000 + i),
      playerIndex: i,
      t: Float32Array.from(pts.map((x) => x[0])),
      hp: Float32Array.from(pts.map((x) => x[1])),
      dbno: Uint8Array.from(pts.map((x) => x[2])),
    };
  });

  // ── clock ──
  const ct: number[] = [];
  const cr: number[] = [];
  const cp: number[] = [];
  for (let s = 0; s <= 205; s++) {
    ct.push(s);
    if (s < 45) {
      cr.push(45 - s);
      cp.push(0);
    } else if (s < 157) {
      cr.push(180 - (s - 45));
      cp.push(1);
    } else {
      cr.push(Math.max(0, 45 - (s - 157)));
      cp.push(2);
    }
  }
  const clock: ClockTrack = {
    t: Float32Array.from(ct),
    remaining: Float32Array.from(cr),
    phase: Uint8Array.from(cp),
  };

  const loadouts: Loadout[] = PLAYERS.map((p, i) => ({
    playerIndex: i,
    playerId: players[i].playerId,
    items: [
      { slot: 2, name: p.primary },
      { slot: 3, name: p.secondary },
    ],
  }));

  return {
    schema: 1,
    ref: { file },
    matchId,
    roundIndex,
    file,
    header,
    players,
    attackerTeam: 0,
    duration: MOCK_ROUND_DURATION,
    phases: { ...MOCK_PHASES },
    mapKey: MOCK_MAP_KEY,
    site: MOCK_SITES.A.name,
    events,
    clock,
    tracks,
    devices,
    weapons,
    health,
    loadouts,
    misc: mockBarricadeMisc(),
    scoreboard: players.map((p) => ({
      playerIndex: p.index,
      score: 0,
      kills: KILLS.filter((k) => k.killer === p.index).length,
      assists: 0,
    })),
    diagnostics: { warnings: ['mock round'], decoders: {} },
  };
}

// ── destruction (unit 35) ──

/** Misc `barricade` items (unit 04 shape): map default barricades as replay entities. */
function mockBarricadeMisc(): MiscObject[] {
  return Object.values(MOCK_BARRICADE_ENTITIES).map((b, i) => ({
    kind: 'barricade',
    t: 0,
    pos: [...b.pos] as Vec3,
    entityId: b.entityId,
    assetUid: String(700000000001 + i),
    data: { despawn: b.despawn },
  }));
}

/** Scripted destruction and melee events against MOCK_BREAKABLES / MOCK_BARRICADE_ENTITIES. */
function mockDestruction(): (DestructionEvent | MeleeEvent)[] {
  const B = MOCK_BREAKABLES;
  const out: (DestructionEvent | MeleeEvent)[] = [];
  const hole = (
    t: number,
    target: string,
    pos: Vec3,
    radius: number,
    cause: DestructionEvent['cause'],
    player: number,
    dir: Vec3 = [1, 0, 0],
  ) => out.push({ kind: 'destruction', t, action: 'hole', target, pos, radius, cause, player, dir });
  const wall = B.softWall.uid;
  // bullets through the soft wall (player 1, from the west)
  const bullets: [number, number][] = [
    [6.0, 1.45],
    [6.12, 1.38],
    [5.9, 1.52],
    [6.25, 1.5],
    [6.05, 1.3],
    [5.82, 1.4],
  ];
  bullets.forEach(([y, z], k) => {
    hole(56 + k * 0.08, wall, [0, y, z], 0.022 + (k % 3) * 0.004, 'bullet', 1);
  });
  // a shotgun blast (9 pellets)
  for (let k = 0; k < 9; k++) {
    const a = k * 2.4;
    const d = 0.03 + 0.019 * k;
    hole(58, wall, [0, 7.6 + d * Math.cos(a), 1.2 + d * Math.sin(a)], 0.045, 'shotgun', 1);
  }
  // a rotation hole: three melee hits (player 5)
  const meleeHits: [number, Vec3][] = [
    [60, [0, 8.75, 1.0]],
    [60.7, [0, 8.75, 1.38]],
    [61.4, [0, 9.05, 1.18]],
  ];
  for (const [t, pos] of meleeHits) {
    out.push({ kind: 'melee', t, player: 5, target: wall, pos, hit: true });
    hole(t, wall, pos, 0.24, 'melee', 5, [-1, 0, 0]);
  }
  out.push({ kind: 'melee', t: 59.2, player: 5, hit: false });
  // a breach charge (player 2)
  hole(66, wall, [0, 5.3, 1.1], 0.75, 'breach', 2);
  // hatch blown open (covers it) and floor melee holes
  hole(90, B.hatch.uid, [-10.5, -6.5, 3.35], 0.8, 'explosion', 3, [0, 0, -1]);
  for (const [t, pos] of [
    [92, [-12.1, -5.0, 3.4]],
    [92.8, [-12.35, -5.3, 3.4]],
  ] as [number, Vec3][]) {
    out.push({ kind: 'melee', t, player: 9, target: B.floor.uid, pos, hit: true });
    hole(t, B.floor.uid, pos, 0.25, 'melee', 9, [0, 0, -1]);
  }
  // barricade B (replay entity only): two melee hits, broken by the third
  const bb = MOCK_BARRICADE_ENTITIES.B;
  for (const t of [50, 50.3, 50.6]) {
    const pos: Vec3 = [bb.pos[0], bb.pos[1], 1.2];
    out.push({ kind: 'melee', t, player: 0, target: bb.entityId, pos, hit: true });
    out.push({
      kind: 'destruction',
      t,
      action: t < 50.6 ? 'damage' : 'break',
      entityId: bb.entityId,
      pos,
      dir: [1, 0, 0],
      cause: 'melee',
      player: 0,
    });
  }
  // barricade A (in the map scene, aliased by position): broken by melee, planks fall
  const ba = MOCK_BARRICADE_ENTITIES.A;
  out.push({
    kind: 'melee',
    t: ba.despawn,
    player: 3,
    target: ba.entityId,
    pos: [ba.pos[0], ba.pos[1], 1.1],
    hit: true,
  });
  out.push({
    kind: 'destruction',
    t: ba.despawn,
    action: 'break',
    entityId: ba.entityId,
    pos: [ba.pos[0], ba.pos[1], 1.1],
    dir: [1, 0, 0],
    cause: 'melee',
    player: 3,
  });
  // the frag grenade (143 s at [12, 2, 3.5]) blows the cabinet apart
  out.push({
    kind: 'destruction',
    t: 143,
    action: 'break',
    target: B.cabinet.uid,
    pos: [12, 2, 3.5],
    radius: 3,
    cause: 'explosion',
    player: 4,
  });
  return out;
}
