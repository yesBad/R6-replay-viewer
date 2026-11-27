/**
 * Replay scanning for `learn.ts` (Node-only, read-only). Everything returned is free of player names:
 * names are only used in memory to attribute kill-feed rows to a header player.
 */
import fs from 'node:fs';
import path from 'node:path';
import { CHANNEL, likelyPawns, openRecHeader, PacketStream, readRawTransforms } from '@r6/rec-parser';

export interface ScannedPlayer {
  team: 0 | 1;
  /** Header `rolename` (operator at round end). */
  role: string;
  heroName: string;
  roleImage: string;
  rolePortrait: string;
}

export interface ScannedRound {
  file: string;
  matchId: string;
  version: string;
  code: string;
  worldId: string;
  gameModeId: string;
  matchType: string;
  playlistCategory?: string;
  players: ScannedPlayer[];
}

export interface DeepRound extends ScannedRound {
  /** Operator ids in the static property snapshot (round start), in file order. */
  staticOpIds: string[];
  /** Operator ids written by later property records (prep-phase swaps). */
  swapOpIds: string[];
  /** Kill-feed rows: killer's header player index (if attributable) + weapon hash (`0x` hex). */
  kills: { killer?: number; weapon: string }[];
  /** Pawn feet heights (all samples) and every 10th xyz for plots. */
  z: Float32Array;
  points: Float32Array;
}

/** All `.rec` files under the MatchReplay folder, sorted. */
export function listRecs(replayDir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(replayDir)) return out;
  for (const d of fs.readdirSync(replayDir).sort()) {
    const dir = path.join(replayDir, d);
    if (!d.startsWith('Match-') || !fs.statSync(dir).isDirectory()) continue;
    for (const f of fs.readdirSync(dir).sort())
      if (f.toLowerCase().endsWith('.rec')) out.push(path.join(dir, f));
  }
  return out;
}

const PLAYER_KEYS = new Set(['team', 'rolename', 'heroname', 'roleimage', 'roleportrait']);

/** Header-only facts of one round. `names` (optional) receives the player names in header order. */
export function roundFromKV(file: string, kv: [string, string][], names?: string[]): ScannedRound {
  const first = new Map<string, string>();
  const players: (ScannedPlayer & { _seen: Set<string> })[] = [];
  let cur: (ScannedPlayer & { _seen: Set<string> }) | undefined;
  for (const [k, v] of kv) {
    if (k === 'playerid') {
      cur = { team: 0, role: '', heroName: '', roleImage: '', rolePortrait: '', _seen: new Set() };
      players.push(cur);
      continue;
    }
    if (cur && k === 'playername' && !cur._seen.has(k)) {
      cur._seen.add(k);
      names?.push(v);
      continue;
    }
    if (cur && PLAYER_KEYS.has(k) && !cur._seen.has(k)) {
      cur._seen.add(k);
      if (k === 'team') cur.team = v === '1' ? 1 : 0;
      else if (k === 'rolename') cur.role = v;
      else if (k === 'heroname') cur.heroName = v;
      else if (k === 'roleimage') cur.roleImage = v;
      else if (k === 'roleportrait') cur.rolePortrait = v;
      continue;
    }
    if (!first.has(k)) first.set(k, v);
  }
  return {
    file,
    matchId: path.basename(path.dirname(file)),
    version: first.get('version') ?? '',
    code: first.get('code') ?? '',
    worldId: first.get('worldid') ?? '',
    gameModeId: first.get('gamemodeid') ?? '',
    matchType: first.get('matchtype') ?? '',
    playlistCategory: first.get('playlistcategory'),
    players: players.map(({ _seen, ...p }) => p),
  };
}

export async function scanHeader(file: string): Promise<ScannedRound> {
  const h = await openRecHeader(file);
  return roundFromKV(file, h.kv);
}

function indexOfAll(buf: Buffer, pat: Buffer, cb: (at: number) => void): void {
  for (let i = buf.indexOf(pat); i >= 0; i = buf.indexOf(pat, i + 1)) cb(i);
}
function asBuf(b: Uint8Array): Buffer {
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
}

const OP_ID = Buffer.from([0x22, 0xa9, 0x26, 0x0b, 0xe4, 0x08]); // operator id (u64)
const FEED = Buffer.from([0x59, 0x34, 0xe5, 0x8b, 0x04]); // kill-feed entry
const KILLER = Buffer.from([0x22, 0xd9, 0x13, 0x3c, 0xba]); // killer name (string)
const VICTIM = Buffer.from([0x22, 0xac, 0x19, 0x0f, 0x70]); // victim name (string)
const WEAPON = Buffer.from([0x22, 0xf8, 0x6c, 0xdd, 0x65, 0x08]); // weapon hash (u64)

function str(b: Buffer, at: number): string | undefined {
  const len = b[at];
  if (!len || at + 1 + len > b.length) return undefined;
  return b.subarray(at + 1, at + 1 + len).toString('utf8');
}

/** Full read of one round: header + operator ids + kill feed + pawn heights. */
export async function scanDeep(file: string): Promise<DeepRound> {
  const ps = await PacketStream.open(file);
  const names: string[] = [];
  const base = roundFromKV(file, ps.header, names);
  const nameIndex = new Map(names.map((n, i) => [n, i]));

  const staticOpIds: string[] = [];
  const st = ps.static(CHANNEL.properties);
  if (st) {
    const b = asBuf(st);
    indexOfAll(b, OP_ID, (i) => {
      if (i + OP_ID.length + 8 <= b.length) staticOpIds.push(b.readBigUInt64LE(i + OP_ID.length).toString());
    });
  }
  const swapOpIds: string[] = [];
  const kills: DeepRound['kills'] = [];
  const seen = new Set<string>();
  for (const p of ps.byType(CHANNEL.properties)) {
    const b = asBuf(p.data);
    indexOfAll(b, OP_ID, (i) => {
      if (i + OP_ID.length + 8 <= b.length) swapOpIds.push(b.readBigUInt64LE(i + OP_ID.length).toString());
    });
    indexOfAll(b, FEED, (i) => {
      // one entry: up to the next feed marker (never borrow fields from the following entry)
      const next = b.indexOf(FEED, i + FEED.length);
      const win = b.subarray(i, Math.min(b.length, i + 400, next < 0 ? b.length : next));
      const ki = win.indexOf(KILLER);
      const vi = win.indexOf(VICTIM);
      const wi = win.indexOf(WEAPON);
      if (ki < 0 || vi < 0 || wi < 0 || wi + WEAPON.length + 8 > win.length) return;
      const killer = str(win, ki + KILLER.length);
      const victim = str(win, vi + VICTIM.length);
      // rows are repeated in later records: de-duplicate by (killer, victim); a row without a parsable
      // victim cannot be told apart from its repeats, so it is dropped
      if (victim === undefined) return;
      const dedupe = `${killer ?? '\u0001'}\u0000${victim}`;
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      kills.push({
        killer: killer !== undefined ? nameIndex.get(killer) : undefined,
        weapon: `0x${win.readBigUInt64LE(wi + WEAPON.length).toString(16)}`,
      });
    });
  }

  const zs: number[] = [];
  const pts: number[] = [];
  const pawns = new Set(likelyPawns(ps));
  for (const tr of readRawTransforms(ps, (id) => pawns.has(id)).values()) {
    for (let i = 0; i < tr.pos.length; i += 3) {
      zs.push(tr.pos[i + 2]);
      if ((i / 3) % 10 === 0) pts.push(tr.pos[i], tr.pos[i + 1], tr.pos[i + 2]);
    }
  }
  names.length = 0;
  return { ...base, staticOpIds, swapOpIds, kills, z: Float32Array.from(zs), points: Float32Array.from(pts) };
}

/**
 * 0.5 m histogram keyed like the `.fixtures/clouds` files (`Math.round(z * 2) / 2`). Dead / parked
 * pawns (z ≈ -100) are dropped.
 */
export function zHistogram(zs: ArrayLike<number>, into: Record<string, number> = {}): Record<string, number> {
  for (let i = 0; i < zs.length; i++) {
    const z = zs[i];
    if (!Number.isFinite(z) || z <= -90 || z > 1000) continue;
    const b = (Math.round(z * 2) / 2).toFixed(1);
    into[b] = (into[b] ?? 0) + 1;
  }
  return into;
}
