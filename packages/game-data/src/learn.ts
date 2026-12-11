/**
 * Learn game tables from the local Match Replays (read-only). Run with bun:
 *
 *   bun packages/game-data/src/learn.ts [--headers] [--write] [--plot <dir>] [--json <file>] [--clouds]
 *
 *   --headers   header KV only (fast): operator uids + sides, maps, modes. Default also decodes every
 *               round (operator ids, kill-feed weapon hashes, pawn feet heights → floors).
 *   --write     regenerate `src/learned.ts` (operator uids/sides/ids, floor levels, weapon kill stats).
 *   --plot dir  per-map PNGs: top-down + side view coloured by derived floor.
 *   --clouds    take the floor z histograms from `.fixtures/clouds/<map>.json` (corpus maps only) instead of
 *               the decoded rounds; ids and weapons still come from the full decode.
 *   --older     print the rows of `olderLayouts.ts`: per older world id of a map (unit 140), its seasons, and
 *               whether its feet-height peaks match the current layout's learned levels (else its own levels).
 *
 * Floors are learned per world id: a map's current World (`worldIds[0]`) feeds `learned.ts`, an older one
 * (`<key>@<worldId>`) only the `--older` report. Replays the full decode cannot read (legacy formats, unit 79)
 * count with their header only.
 *
 * Output never contains player names (they are only used in memory to attribute kill-feed rows).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { UnsupportedReplayError } from '@r6/rec-parser';
import type { FloorKey } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { seasonOfVersion } from './builds';
import { deriveFloorLevels, type FloorLevel, floorsFromLevels, histPeaks } from './floors';
import { Canvas } from './learn/png';
import { type DeepRound, listRecs, type ScannedRound, scanDeep, scanHeader, zHistogram } from './learn/scan';
import type { LearnedMap, LearnedOperator } from './learned';
import { LEARNED_MAPS, LEARNED_OPERATORS } from './learned';
import { MAP_FLOOR_KEYS, mapByWorldId } from './maps';
import { GAME_MODES, MATCH_TYPES } from './misc';
import type { OlderLayout } from './olderLayouts';
import { OPERATORS, operatorById, operatorKeyFromName, tableSide } from './operators';
import { WEAPONS, weaponByHash, weaponCandidates } from './weapons';

type Side = 'attacker' | 'defender';

// ── operators (header KV) ──

export interface OperatorStats {
  learned: Record<string, LearnedOperator>;
  /** rolenames with more than one uid triple (should be empty). */
  conflicts: string[];
  /** rounds whose two teams could not be given a side. */
  undecidedRounds: number;
}

/** Hand-table sides only, so a bad learned side can never reinforce itself. */
const PRIOR_SIDE = new Map<string, Side>(
  OPERATORS.flatMap((o) => {
    const s = tableSide(o.key);
    return s ? [[o.key, s] as [string, Side]] : [];
  }),
);

export function learnOperators(rounds: ScannedRound[]): OperatorStats {
  const acc = new Map<
    string,
    { names: Map<string, number>; triples: Map<string, number>; votes: Record<Side, number>; rounds: number }
  >();
  let undecidedRounds = 0;
  for (const r of rounds) {
    // team side by majority of operators with a known side
    const score = [0, 0];
    for (const p of r.players) {
      const s = PRIOR_SIDE.get(operatorKeyFromName(p.role));
      if (s) score[p.team] += s === 'attacker' ? 1 : -1;
    }
    const teamSide: (Side | undefined)[] =
      score[0] === score[1]
        ? [undefined, undefined]
        : score[0] > score[1]
          ? ['attacker', 'defender']
          : ['defender', 'attacker'];
    if (!teamSide[0]) undecidedRounds++;
    for (const p of r.players) {
      if (!p.role) continue;
      const key = operatorKeyFromName(p.role);
      const a = acc.get(key) ?? {
        names: new Map(),
        triples: new Map(),
        votes: { attacker: 0, defender: 0 },
        rounds: 0,
      };
      a.rounds++;
      a.names.set(p.role, (a.names.get(p.role) ?? 0) + 1);
      const t = `${p.heroName}|${p.roleImage}|${p.rolePortrait}`;
      a.triples.set(t, (a.triples.get(t) ?? 0) + 1);
      const s = teamSide[p.team];
      if (s) a.votes[s]++;
      acc.set(key, a);
    }
  }
  const learned: Record<string, LearnedOperator> = {};
  const conflicts: string[] = [];
  for (const [key, a] of [...acc].sort((x, y) => x[0].localeCompare(y[0]))) {
    const top = <T>(m: Map<T, number>) => [...m].sort((x, y) => y[1] - x[1])[0][0];
    if (a.triples.size > 1) conflicts.push(key);
    const [heroName, roleImage, rolePortrait] = top(a.triples).split('|');
    const n = a.votes.attacker + a.votes.defender;
    const side: Side | undefined =
      n && a.votes.attacker / n >= 0.8
        ? 'attacker'
        : n && a.votes.defender / n >= 0.8
          ? 'defender'
          : undefined;
    learned[key] = { name: top(a.names), heroName, roleImage, rolePortrait, side, rounds: a.rounds };
  }
  return { learned, conflicts, undecidedRounds };
}

// ── operator ids (property tree, round-start snapshot) ──

export interface IdStats {
  /** key → ids learned by elimination (not in the table). */
  learned: Record<string, string[]>;
  /** Rounds without swaps whose snapshot ids all matched the header rolenames. */
  verifiedRounds: number;
  checkedRounds: number;
  /** Table ids seen in a snapshot. */
  confirmedIds: number;
  mismatches: number;
}

export function learnOperatorIds(rounds: DeepRound[]): IdStats {
  const learned = new Map<string, Set<string>>();
  const confirmed = new Set<string>();
  let verifiedRounds = 0;
  let checkedRounds = 0;
  let mismatches = 0;
  const resolve = (id: string) => operatorById(id)?.key ?? [...learned].find(([, s]) => s.has(id))?.[0];
  for (let pass = 0; pass < 3; pass++) {
    verifiedRounds = checkedRounds = mismatches = 0;
    for (const r of rounds) {
      if (r.swapOpIds.length || r.staticOpIds.length !== r.players.length) continue;
      checkedRounds++;
      const want = new Map<string, number>();
      for (const p of r.players) {
        const k = operatorKeyFromName(p.role);
        want.set(k, (want.get(k) ?? 0) + 1);
      }
      const unknown: string[] = [];
      let ok = true;
      for (const id of r.staticOpIds) {
        const k = resolve(id);
        if (!k) {
          unknown.push(id);
          continue;
        }
        if (operatorById(id)) confirmed.add(id);
        // keep ids learned by an earlier --write (they now resolve through the table)
        if (LEARNED_OPERATORS[k]?.ids?.includes(id)) {
          const s = learned.get(k) ?? new Set();
          s.add(id);
          learned.set(k, s);
        }
        const n = want.get(k) ?? 0;
        if (!n) ok = false;
        else want.set(k, n - 1);
      }
      const left = [...want].filter(([, n]) => n > 0);
      if (!ok) mismatches++;
      else if (!unknown.length) verifiedRounds++;
      else if (unknown.length === 1 && left.length === 1 && left[0][1] === 1) {
        const s = learned.get(left[0][0]) ?? new Set();
        s.add(unknown[0]);
        learned.set(left[0][0], s);
      }
    }
  }
  return {
    learned: Object.fromEntries([...learned].map(([k, s]) => [k, [...s].sort()])),
    verifiedRounds,
    checkedRounds,
    confirmedIds: confirmed.size,
    mismatches,
  };
}

// ── weapons (kill feed) ──

/** weapon hash (`0x` hex) → killer operator key → kills. Hash 0 (no weapon) is skipped. */
export function learnWeaponKills(rounds: DeepRound[]): Record<string, Record<string, number>> {
  const out = new Map<string, Map<string, number>>();
  for (const r of rounds)
    for (const k of r.kills) {
      if (k.weapon === '0x0' || k.killer === undefined) continue;
      const role = r.players[k.killer]?.role;
      if (!role) continue;
      const key = operatorKeyFromName(role);
      const m = out.get(k.weapon) ?? new Map<string, number>();
      m.set(key, (m.get(key) ?? 0) + 1);
      out.set(k.weapon, m);
    }
  return Object.fromEntries(
    [...out]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([h, m]) => [
        h,
        Object.fromEntries([...m].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))),
      ]),
  );
}

// ── floors ──

export function learnFloors(
  hists: Map<string, { worldId: string; rounds: number; hist: Record<string, number> }>,
): Record<string, LearnedMap> {
  const out: Record<string, LearnedMap> = {};
  for (const [key, h] of [...hists].sort((a, b) => a[0].localeCompare(b[0]))) {
    const keys = MAP_FLOOR_KEYS[key];
    if (!keys) continue;
    const samples = Object.values(h.hist).reduce((s, c) => s + c, 0);
    if (samples < 5000) continue;
    out[key] = { worldId: h.worldId, rounds: h.rounds, samples, levels: deriveFloorLevels(h.hist, keys) };
  }
  return out;
}

/** Histogram key of a world id: the map key for its current World, `<key>@<worldId>` for an older one. */
export function floorHistKey(worldId: string): string {
  const m = mapByWorldId(worldId);
  if (!m) return `world_${worldId}`;
  return m.worldIds[0] === worldId ? m.key : `${m.key}@${worldId}`;
}

/** An older layout's peaks count as the current layout's when every current level is within this (m). */
export const SAME_LEVELS_M = 0.15;
/** Current levels below this share of samples (rarely walked: a tower, a roof) are not compared. */
const COMPARE_MIN_SHARE = 0.01;

/**
 * Largest distance (m) from each well-used current level (not the roof) to the nearest peak of `h`; undefined
 * when a level has no peak within 1 m (another z-origin or another building).
 */
export function levelDelta(h: Record<string, number>, current: readonly FloorLevel[]): number | undefined {
  const peaks = histPeaks(h);
  let worst = 0;
  for (const l of current) {
    if (l.key === 'R' || l.share < COMPARE_MIN_SHARE) continue;
    const d = Math.min(...peaks.map((p) => Math.abs(p.z - l.z)));
    if (!(d <= 1)) return undefined;
    worst = Math.max(worst, d);
  }
  return Math.round(worst * 100) / 100;
}

/**
 * Rows of `olderLayouts.ts` (unit 140): every older world id seen, with its seasons and round count. With tracks
 * (`hists`, keyed by `floorHistKey`), `currentDelta` says how far its peaks lie from the current layout's learned
 * levels; when they do not match (or the current layout has none) it gets its own `levels`.
 */
export function learnOlderLayouts(
  rounds: readonly { worldId: string; version: string }[],
  hists: Map<string, { worldId: string; rounds: number; hist: Record<string, number> }>,
  current: Record<string, LearnedMap>,
): Record<string, OlderLayout> {
  const out: Record<string, OlderLayout> = {};
  for (const r of rounds) {
    const m = mapByWorldId(r.worldId);
    if (!m || m.worldIds[0] === r.worldId) continue;
    const o = out[r.worldId] ?? { mapKey: m.key, seasons: [], rounds: 0 };
    const season = seasonOfVersion(r.version);
    if (season && !o.seasons.includes(season)) o.seasons.push(season);
    o.rounds++;
    out[r.worldId] = o;
  }
  for (const [w, o] of Object.entries(out)) {
    o.seasons.sort();
    const h = hists.get(`${o.mapKey}@${w}`);
    const samples = h ? Object.values(h.hist).reduce((s, c) => s + c, 0) : 0;
    if (!h || samples < 5000) continue;
    o.samples = samples;
    const cur = current[o.mapKey];
    const delta = cur?.levels.length ? levelDelta(h.hist, cur.levels) : undefined;
    if (delta !== undefined) o.currentDelta = delta;
    if (delta === undefined || delta > SAME_LEVELS_M) {
      const levels = deriveFloorLevels(h.hist, MAP_FLOOR_KEYS[o.mapKey] ?? []);
      if (levels.length) o.levels = levels;
    }
  }
  return Object.fromEntries(Object.entries(out).sort((a, b) => a[0].localeCompare(b[0])));
}

const FLOOR_COLORS: Record<FloorKey, [number, number, number]> = {
  B2: [120, 80, 200],
  B: [180, 90, 255],
  '1F': [36, 153, 255],
  '2F': [245, 130, 35],
  '3F': [255, 193, 19],
  R: [90, 220, 120],
};

/** Top-down (left) + side x/z (right) plot of `points` coloured by floor band. */
export function plotFloors(points: Float32Array, levels: FloorLevel[], size = 900): Buffer {
  const floors = floorsFromLevels(levels);
  const W = size * 2;
  const c = new Canvas(W, size);
  // dead/parked pawns sit at z ≈ -100; robust bounds (0.2 … 99.8 %) drop the remaining strays
  const valid = (i: number) =>
    Math.abs(points[i]) < 500 && Math.abs(points[i + 1]) < 500 && points[i + 2] > -90 && points[i + 2] < 500;
  const q = (axis: number, p: number) => {
    const v: number[] = [];
    for (let i = 0; i < points.length; i += 3) if (valid(i)) v.push(points[i + axis]);
    v.sort((a, b) => a - b);
    return v.length ? v[Math.min(v.length - 1, Math.floor(p * v.length))] : 0;
  };
  const [minX, maxX, minY, maxY, minZ, maxZ] = [
    q(0, 0.002),
    q(0, 0.998),
    q(1, 0.002),
    q(1, 0.998),
    q(2, 0.002),
    q(2, 0.998),
  ];
  const span = Math.max(maxX - minX, maxY - minY, 1) * 1.05;
  const cx = (minX + maxX) / 2;
  const cy = (minY + maxY) / 2;
  const zSpan = Math.max(maxZ - minZ, 1) * 1.1;
  const cz = (minZ + maxZ) / 2;
  const colorOf = (z: number) => {
    for (const f of floors) if (z >= f.zMin && z < f.zMax) return FLOOR_COLORS[f.key];
    return [200, 200, 200] as [number, number, number];
  };
  const sideY = (z: number) => (0.5 - (z - cz) / zSpan) * (size - 1);
  for (const f of floors) {
    c.hline(Math.round(sideY(f.zMin)), [90, 90, 90], 6);
  }
  for (const l of levels)
    c.hline(Math.round(sideY(l.z)), FLOOR_COLORS[l.key].map((v) => v * 0.5) as never, 2);
  for (let i = 0; i < points.length; i += 3) {
    if (!valid(i)) continue;
    const [x, y, z] = [points[i], points[i + 1], points[i + 2]];
    const col = colorOf(z);
    c.set(((x - cx) / span + 0.5) * (size - 1), (0.5 - (y - cy) / span) * (size - 1), col);
    c.set(size + ((x - cx) / span + 0.5) * (size - 1), sideY(z), col);
  }
  return c.encode();
}

// ── generated file ──

function tsLiteral(v: unknown, indent = ''): string {
  const next = `${indent}  `;
  if (Array.isArray(v)) {
    if (v.every((x) => typeof x !== 'object' || x === null))
      return `[${v.map((x) => tsLiteral(x)).join(', ')}]`;
    return `[\n${v.map((x) => `${next}${tsLiteral(x, next)},`).join('\n')}\n${indent}]`;
  }
  if (v && typeof v === 'object') {
    const e = Object.entries(v).filter(([, x]) => x !== undefined);
    if (!e.length) return '{}';
    const key = (k: string) => (/^[a-zA-Z_$][\w$]*$/.test(k) ? k : `'${k}'`);
    const flat = e.every(([, x]) => typeof x !== 'object' || x === null);
    if (flat && e.length <= 8) return `{ ${e.map(([k, x]) => `${key(k)}: ${tsLiteral(x)}`).join(', ')} }`;
    return `{\n${e.map(([k, x]) => `${next}${key(k)}: ${tsLiteral(x, next)},`).join('\n')}\n${indent}}`;
  }
  if (typeof v === 'string') return `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  return String(v);
}

export function renderLearned(o: {
  source: { rounds: number; matches: number; versions: string[] };
  operators: Record<string, LearnedOperator>;
  maps: Record<string, LearnedMap>;
  weaponKills: Record<string, Record<string, number>>;
}): string {
  return `/**
 * GENERATED by \`bun packages/game-data/src/learn.ts --write\` from the local Match Replays (header KV,
 * property-tree operator ids, kill feed, pawn feet heights). Do not edit by hand. Contains no player names.
 */
import type { FloorLevel } from './floors';

export interface LearnedOperator {
  name: string;
  heroName: string;
  roleImage: string;
  rolePortrait: string;
  side?: 'attacker' | 'defender';
  ids?: string[];
  rounds: number;
}
export interface LearnedMap {
  worldId: string;
  rounds: number;
  samples: number;
  levels: FloorLevel[];
}
export const LEARNED_SOURCE = ${tsLiteral(o.source)};
export const LEARNED_OPERATORS: Record<string, LearnedOperator> = ${tsLiteral(o.operators)};
export const LEARNED_MAPS: Record<string, LearnedMap> = ${tsLiteral(o.maps)};
/** Kill-feed weapon hash (hex) → killer operator key → kills. */
export const LEARNED_WEAPON_KILLS: Record<string, Record<string, number>> = ${tsLiteral(o.weaponKills)};
`;
}

// ── CLI ──

/** A replay the full decode cannot read (legacy format): counted from its header only. Other errors throw. */
function headerOnly(e: unknown): undefined {
  if (e instanceof UnsupportedReplayError) return undefined;
  throw e;
}

async function main(argv: string[]): Promise<number> {
  const has = (f: string) => argv.includes(f);
  const opt = (f: string) => {
    const i = argv.indexOf(f);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const env = testEnv();
  const files = listRecs(env.replayDir);
  if (!files.length) {
    console.error(`no replays under ${env.replayDir}`);
    return 1;
  }
  const deep = !has('--headers');
  const rounds: ScannedRound[] = [];
  const deepRounds: DeepRound[] = [];
  const hists = new Map<string, { worldId: string; rounds: number; hist: Record<string, number> }>();
  const points = new Map<string, number[]>();
  const t0 = Date.now();
  for (const [i, f] of files.entries()) {
    // legacy formats (Y9S3 …, unit 79) have no tracks for the full decode: header only
    const r = deep ? await scanDeep(f).catch(headerOnly) : undefined;
    if (r) {
      const key = floorHistKey(r.worldId);
      const h = hists.get(key) ?? { worldId: r.worldId, rounds: 0, hist: {} };
      h.rounds++;
      zHistogram(r.z, h.hist);
      hists.set(key, h);
      const p = points.get(key) ?? [];
      for (const v of r.points) p.push(v);
      points.set(key, p);
      const stripped = { ...r, z: new Float32Array(0), points: new Float32Array(0) };
      rounds.push(stripped);
      deepRounds.push(stripped);
    } else rounds.push(await scanHeader(f));
    if (deep && (i + 1) % 20 === 0)
      console.error(`  ${i + 1}/${files.length} rounds (${((Date.now() - t0) / 1000).toFixed(0)} s)`);
  }
  if (has('--clouds')) {
    // the clouds hold current Worlds only: keep the older layouts' decoded histograms for --older
    for (const k of [...hists.keys()]) if (!k.includes('@')) hists.delete(k);
    for (const k of [...points.keys()]) if (!k.includes('@')) points.delete(k);
    const dir = path.join(env.fixturesDir, 'clouds');
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      hists.set(j.map, { worldId: j.worldId, rounds: j.rounds, hist: j.zHist });
      points.set(j.map, j.points);
    }
  }

  const matches = new Set(rounds.map((r) => r.matchId));
  console.log(
    `${rounds.length} rounds, ${matches.size} matches, versions ${[...new Set(rounds.map((r) => r.version))].join(', ')}`,
  );

  // maps / modes
  const worlds = new Map<string, number>();
  for (const r of rounds) worlds.set(r.worldId, (worlds.get(r.worldId) ?? 0) + 1);
  for (const [w, n] of worlds) console.log(`  map ${w} → ${mapByWorldId(w)?.key ?? 'UNKNOWN'} (${n} rounds)`);
  const modes = new Set(rounds.map((r) => r.gameModeId));
  const types = new Set(rounds.map((r) => r.matchType));
  console.log(
    `  modes ${[...modes].map((m) => `${m}=${GAME_MODES[m] ?? '?'}`).join(', ')}; match types ${[...types].map((t) => `${t}=${MATCH_TYPES[Number(t)] ?? '?'}`).join(', ')}`,
  );

  // operators
  const ops = learnOperators(rounds);
  const unknownOps = Object.keys(ops.learned).filter(
    (k) => !OPERATORS.some((o) => o.key === k && !o.learned),
  );
  console.log(
    `  operators: ${Object.keys(ops.learned).length} seen, uid conflicts ${ops.conflicts.length}, undecided rounds ${ops.undecidedRounds}, not in table: ${unknownOps.join(', ') || 'none'}`,
  );
  for (const [k, l] of Object.entries(ops.learned)) {
    const prior = PRIOR_SIDE.get(k);
    if (l.side && prior && l.side !== prior)
      console.log(`    side differs for ${k}: replays say ${l.side}, table ${prior}`);
    if (!l.side) console.log(`    side undecided for ${k}`);
  }

  let weaponKills: Record<string, Record<string, number>> = {};
  if (deep) {
    const ids = learnOperatorIds(deepRounds);
    console.log(
      `  operator ids: ${ids.checkedRounds} swap-free rounds, ${ids.verifiedRounds} fully verified, ${ids.mismatches} mismatches, ${ids.confirmedIds} table ids confirmed, learned ${JSON.stringify(ids.learned)}`,
    );
    for (const [k, v] of Object.entries(ids.learned)) if (ops.learned[k]) ops.learned[k].ids = v;
    weaponKills = learnWeaponKills(deepRounds);
    const kills = deepRounds.reduce((s, r) => s + r.kills.length, 0);
    const named = Object.keys(weaponKills).filter((h) => weaponByHash(h));
    const namedKills = named.reduce(
      (s, h) => s + Object.values(weaponKills[h]).reduce((a, b) => a + b, 0),
      0,
    );
    console.log(
      `  kill feed: ${kills} kills, ${Object.keys(weaponKills).length} weapon hashes, ${named.length} named (${namedKills} kills)`,
    );
    if (has('--weapons')) {
      const derived = new Set(WEAPONS.filter((w) => w.confidence === 'derived').map((w) => w.name));
      for (const [h, killers] of Object.entries(weaponKills)) {
        const w = weaponByHash(h);
        const cand = weaponCandidates(
          killers,
          w ? new Set([...derived].filter((n) => n !== w.name)) : derived,
        );
        console.log(
          `    ${h.padEnd(14)} ${(w ? `${w.name} (${w.confidence})` : '?').padEnd(28)} by ${JSON.stringify(killers)} → [${cand.join(', ')}]`,
        );
      }
    }
  }

  const maps = learnFloors(hists);
  for (const [k, m] of Object.entries(maps))
    console.log(
      `  floors ${k} (${m.rounds} rounds, ${m.samples} samples): ${m.levels.map((l) => `${l.key}@${l.z} (${(l.share * 100).toFixed(1)}%)`).join('  ')}`,
    );

  if (has('--older')) {
    const older = learnOlderLayouts(rounds, hists, has('--write') ? maps : LEARNED_MAPS);
    console.log('  older layouts (rows of olderLayouts.ts):');
    for (const [w, o] of Object.entries(older)) console.log(`    '${w}': ${JSON.stringify(o)},`);
  }

  const plotDir = opt('--plot');
  if (plotDir) {
    fs.mkdirSync(plotDir, { recursive: true });
    for (const [k, m] of Object.entries(maps)) {
      const p = points.get(k);
      if (!p) continue;
      const out = path.join(plotDir, `floors-${k}.png`);
      fs.writeFileSync(out, plotFloors(Float32Array.from(p), m.levels));
      console.log(`  wrote ${out}`);
    }
  }

  const jsonOut = opt('--json');
  if (jsonOut)
    fs.writeFileSync(jsonOut, JSON.stringify({ operators: ops.learned, maps, weaponKills }, null, 1));

  if (has('--write')) {
    if (!deep) {
      console.error('--write needs the full decode (drop --headers)');
      return 2;
    }
    const out = fileURLToPath(new URL('./learned.ts', import.meta.url));
    const src = renderLearned({
      source: {
        rounds: rounds.length,
        matches: matches.size,
        versions: [...new Set(rounds.map((r) => r.version))].sort(),
      },
      operators: ops.learned,
      maps,
      weaponKills,
    });
    fs.writeFileSync(out, src);
    console.log(`  wrote ${out} (run \`bunx biome format --write\` on it)`);
  }
  return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
