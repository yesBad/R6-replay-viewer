/**
 * Readable match summaries and JSON export helpers for the rec-parser CLI. OWNER: unit 05.
 * Pure functions (no I/O) so they are unit-testable. Player names are replaced by `P<index>` unless
 * the caller keeps them (`--names`).
 */
import type { DecoderReport, PlayerInfo, PlayerStats, RoundData, RoundEndEvent, TeamIndex } from '@r6/shared';
import { computeRoundStats } from '@r6/shared';
import type { ParsedMatch } from '../match';
import { roundWinner } from '../match/outcome';

// ───────────────────────────── anonymisation ─────────────────────────────

export const anonName = (index: number) => `P${index}`;

/** Replace real names inside every string of a plain value (event texts, misc data …). In place. */
function scrubStrings(v: unknown, names: [string, string][]): unknown {
  if (typeof v === 'string') {
    let s = v;
    for (const [name, label] of names)
      if (name.length >= 2 ? s.includes(name) : s === name) s = s.split(name).join(label);
    return s;
  }
  if (!v || typeof v !== 'object' || ArrayBuffer.isView(v)) return v;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) v[i] = scrubStrings(v[i], names);
    return v;
  }
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) o[k] = scrubStrings(o[k], names);
  return o;
}

/** name → label pairs, longest name first (so a name containing another is replaced whole). */
function namePairs(pairs: Map<string, string>): [string, string][] {
  return [...pairs].filter(([n, l]) => n && n !== l).sort((a, b) => b[0].length - a[0].length);
}

/**
 * Replace player names in a round by labels (default `P<index>`): players, the raw header KV (`playername`)
 * and any string in events / misc objects that contains a name. In place; returns the round.
 */
export function anonymizeRound(
  r: RoundData,
  label: (p: PlayerInfo) => string = (p) => anonName(p.index),
): RoundData {
  const pairs = new Map<string, string>();
  for (const p of r.players) {
    const l = label(p);
    if (p.name) pairs.set(p.name, l);
    p.name = l;
  }
  let k = 0;
  r.header.raw = r.header.raw.map(([key, v]): [string, string] => {
    if (key !== 'playername') return [key, v];
    const l = pairs.get(v) ?? anonName(k);
    k++;
    pairs.set(v, l);
    return [key, l];
  });
  const names = namePairs(pairs);
  scrubStrings(r.events, names);
  scrubStrings(r.misc, names);
  return r;
}

/**
 * Anonymise a parsed match (summary, rounds, stats) with ONE label per player for the whole match:
 * `P<index>` from the summary (final round) player list, further players (seen only in earlier rounds)
 * get the next free numbers. In place; returns it.
 */
export function anonymizeMatch(m: ParsedMatch): ParsedMatch {
  const byId = new Map<string, string>();
  let next = 0;
  for (const p of m.summary.players) {
    byId.set(p.playerId, anonName(p.index));
    next = Math.max(next, p.index + 1);
  }
  for (const r of m.rounds)
    for (const p of r.players) if (!byId.has(p.playerId)) byId.set(p.playerId, anonName(next++));
  const labelOf = (id: string) => {
    let l = byId.get(id);
    if (!l) {
      l = anonName(next++);
      byId.set(id, l);
    }
    return l;
  };
  for (const p of m.summary.players) p.name = labelOf(p.playerId);
  if (m.summary.recordingPlayer) m.summary.recordingPlayer.name = labelOf(m.summary.recordingPlayer.playerId);
  for (const r of m.rounds) anonymizeRound(r, (p) => labelOf(p.playerId));
  const fix = (s: PlayerStats) => {
    s.name = labelOf(s.playerId);
  };
  m.stats?.players.forEach(fix);
  m.stats?.rounds.forEach((rs) => {
    rs.players.forEach(fix);
  });
  return m;
}

// ───────────────────────────── JSON export ─────────────────────────────

/** Shortest decimal (≥ 6 significant digits) that round-trips to the same float32. */
export function f32Decimal(x: number): number {
  if (!Number.isFinite(x) || Number.isInteger(x)) return x;
  for (let p = 6; p <= 9; p++) {
    const y = Number(x.toPrecision(p));
    if (Math.fround(y) === x) return y;
  }
  return x;
}

/** JSON replacer: typed arrays → plain arrays (float32 values as short decimals). */
export function exportReplacer(_k: string, v: unknown): unknown {
  if (v instanceof Float32Array) {
    const out = new Array<number>(v.length);
    for (let i = 0; i < v.length; i++) out[i] = f32Decimal(v[i]);
    return out;
  }
  if (ArrayBuffer.isView(v) && !(v instanceof DataView)) return Array.from(v as unknown as ArrayLike<number>);
  if (typeof v === 'bigint') return v.toString();
  return v;
}

export function toExportJson(v: unknown, pretty = false): string {
  return JSON.stringify(v, exportReplacer, pretty ? 2 : undefined);
}

// ───────────────────────────── tables ─────────────────────────────

/** Plain-text table; columns whose header starts with '>' are right-aligned. */
export function table(headers: string[], rows: (string | number)[][]): string {
  const right = headers.map((h) => h.startsWith('>'));
  const hs = headers.map((h) => h.replace(/^>/, ''));
  const cells = rows.map((r) => r.map((c) => String(c)));
  const w = hs.map((h, i) => Math.max(h.length, ...cells.map((r) => (r[i] ?? '').length)));
  const line = (r: string[]) =>
    r
      .map((c, i) => (right[i] ? c.padStart(w[i]) : c.padEnd(w[i])))
      .join('  ')
      .trimEnd();
  return [line(hs), line(w.map((n) => '-'.repeat(n))), ...cells.map(line)].join('\n');
}

export function fmtDuration(sec: number): string {
  if (!Number.isFinite(sec)) return '-';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}h${String(m).padStart(2, '0')}m` : `${m}:${String(r).padStart(2, '0')}`;
}

export function fmtMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

const team = (t: TeamIndex | undefined) => (t === undefined ? '?' : `T${t}`);
const pct = (v: number) => `${Math.round(v * 100)}%`;

// ───────────────────────────── match report ─────────────────────────────

export interface RoundRow {
  round: number;
  file: string;
  attackerTeam?: TeamIndex;
  winnerTeam?: TeamIndex;
  /** Header winner (score delta) — ground truth for `winnerTeam`. */
  headerWinner?: TeamIndex;
  reason?: string;
  scoresAfter: [number, number];
  durationSec: number;
  actionStart?: number;
  site?: string;
  players: number;
  kills: number;
  events: number;
  tracksWithSamples: number;
  ms?: number;
  cached?: boolean;
  failedDecoders: string[];
  warnings: number;
  /** Version profile the round was decoded with (unit 78). */
  profile?: string;
  /** Truncated file: which part is cut (`locator table`, `frame stream` …) and what was kept. */
  truncated?: { section: string; frameData: 'none' | 'partial'; reason: string };
}

export interface MatchReport {
  matchId: string;
  map: string;
  mapKey?: string;
  worldId: string;
  mode?: string;
  playlist?: string;
  version: string;
  date: string;
  teamNames: [string, string];
  finalScore: [number, number];
  winnerTeam?: TeamIndex;
  result: string;
  matchResultCode?: number;
  complete: boolean;
  abandoned: boolean;
  recordingPlayer?: { name: string; teamIndex: TeamIndex };
  durationSec: number;
  totalBytes: number;
  rounds: RoundRow[];
  players: (PlayerStats & { index: number })[];
  decoders: Record<string, { ok: number; failed: number; avgMs: number; notes: string[] }>;
  timings: { totalMs: number; avgRoundMs: number; cachedRounds: number };
  /** Season, build code and format of the replay (unit 78). */
  season?: string;
  code?: number;
  format?: string;
  formatReason?: string;
  /** Profile of the first round (`Y11S3`, `legacy:…`). */
  profile?: string;
  /** 1-based rounds whose file is truncated. */
  truncatedRounds?: number[];
}

export function buildMatchReport(m: ParsedMatch): MatchReport {
  const s = m.summary;
  const rows: RoundRow[] = m.rounds.map((r, i) => {
    const end = r.events.find((e): e is RoundEndEvent => e.kind === 'roundEnd');
    const failed = Object.entries(r.diagnostics.decoders)
      .filter(([, d]) => !d.ok)
      .map(([n]) => n);
    return {
      round: i + 1,
      file: r.file.replace(/\\/g, '/').split('/').pop() ?? r.file,
      attackerTeam: r.attackerTeam,
      winnerTeam: end?.winnerTeam,
      headerWinner: roundWinner(r.header),
      reason: end?.reason,
      scoresAfter: r.header.finalScores,
      durationSec: r.duration,
      actionStart: r.phases.actionStart,
      site: r.site,
      players: r.players.length,
      kills: r.events.filter((e) => e.kind === 'kill').length,
      events: r.events.length,
      tracksWithSamples: r.tracks.filter((t) => t.t.length > 0).length,
      ms: m.timings?.rounds[i]?.ms,
      cached: m.timings?.rounds[i]?.cached,
      failedDecoders: failed,
      warnings: r.diagnostics.warnings.length,
      profile: r.diagnostics.profile,
      truncated: r.diagnostics.truncated
        ? {
            section: r.diagnostics.truncated.section,
            frameData: r.diagnostics.truncated.frameData,
            reason: r.diagnostics.truncated.reason,
          }
        : undefined,
    };
  });
  const decoders: MatchReport['decoders'] = {};
  for (const r of m.rounds)
    for (const [name, d] of Object.entries(r.diagnostics.decoders) as [string, DecoderReport][]) {
      decoders[name] ??= { ok: 0, failed: 0, avgMs: 0, notes: [] };
      const acc = decoders[name];
      if (d.ok) acc.ok++;
      else acc.failed++;
      acc.avgMs += d.ms;
      if (!d.ok && d.note && acc.notes.length < 3 && !acc.notes.includes(d.note)) acc.notes.push(d.note);
    }
  for (const d of Object.values(decoders))
    d.avgMs = Math.round((d.avgMs / Math.max(1, d.ok + d.failed)) * 10) / 10;
  const index = new Map(s.players.map((p, i) => [p.playerId, p.index ?? i]));
  const players = (m.stats?.players ?? []).map((p) => ({ ...p, index: index.get(p.playerId) ?? -1 }));
  const totalMs = m.timings?.totalMs ?? 0;
  return {
    matchId: s.matchId,
    map: s.mapName,
    mapKey: s.mapKey,
    worldId: s.worldId,
    mode: s.gameMode,
    playlist: s.playlist,
    version: s.version,
    date: s.date,
    teamNames: s.teamNames,
    finalScore: m.outcome?.finalScore ?? s.finalScore,
    winnerTeam: m.outcome?.winnerTeam,
    result: s.result,
    matchResultCode: m.outcome?.matchResultCode,
    complete: m.outcome?.complete ?? false,
    abandoned: m.outcome?.abandoned ?? false,
    recordingPlayer: s.recordingPlayer
      ? { name: s.recordingPlayer.name, teamIndex: s.recordingPlayer.teamIndex }
      : undefined,
    durationSec: s.durationSec,
    totalBytes: s.totalBytes,
    rounds: rows,
    players,
    decoders,
    timings: {
      totalMs,
      avgRoundMs: rows.length
        ? Math.round((rows.reduce((a, r) => a + (r.ms ?? 0), 0) / rows.length) * 10) / 10
        : 0,
      cachedRounds: rows.filter((r) => r.cached).length,
    },
    season: m.season ?? s.season,
    code: m.code ?? s.code,
    format: m.format ?? s.format,
    formatReason: m.formatReason ?? s.formatReason,
    profile: m.rounds[0]?.diagnostics.profile,
    truncatedRounds: rows.filter((r) => r.truncated).map((r) => r.round),
  };
}

/** `Version … · season … · build … · profile … · format …` (+ the reason), or undefined before phase 5. */
function versionLine(rep: MatchReport): string | undefined {
  if (!rep.format && !rep.season && !rep.profile) return undefined;
  const parts = [
    `version ${rep.version || '?'}`,
    rep.season ? `season ${rep.season}` : '',
    rep.code ? `build ${rep.code}` : '',
    rep.profile ? `profile ${rep.profile}` : '',
    rep.format ? `format ${rep.format}` : '',
  ].filter(Boolean);
  return `  ${parts.join(' · ')}${rep.formatReason ? ` (${rep.formatReason})` : ''}`;
}

export function formatMatchReport(rep: MatchReport): string {
  const out: string[] = [];
  const when = rep.date.replace('T', ' ').replace(/:\d\d\.\d+Z$/, ' UTC');
  out.push(rep.matchId);
  out.push(
    `  ${[rep.map, rep.mode, rep.playlist, rep.version].filter(Boolean).join(' · ')} · ${when}`,
    `  ${rep.rounds.length} rounds · ${fmtDuration(rep.durationSec)} · ${(rep.totalBytes / 1048576).toFixed(1)} MB` +
      (rep.recordingPlayer
        ? ` · recorded by ${rep.recordingPlayer.name} (${team(rep.recordingPlayer.teamIndex)})`
        : ''),
  );
  const status = rep.abandoned
    ? 'ABANDONED'
    : rep.winnerTeam !== undefined
      ? `winner ${team(rep.winnerTeam)} (${rep.teamNames[rep.winnerTeam]})`
      : rep.complete
        ? 'no winner'
        : 'incomplete (final round missing), no winner yet';
  out.push(
    `  Final ${rep.teamNames[0]} ${rep.finalScore[0]} : ${rep.finalScore[1]} ${rep.teamNames[1]} · ${status} · ` +
      `result ${rep.result.toUpperCase()}${rep.matchResultCode !== undefined ? ` (matchresult ${rep.matchResultCode})` : ''}`,
  );
  const ver = versionLine(rep);
  if (ver) out.push(ver);
  if (rep.truncatedRounds?.length)
    out.push(
      `  Truncated files: round ${rep.truncatedRounds.join(', ')} (kept what the file holds; see Notes)`,
    );
  out.push('');
  out.push(
    table(
      [
        '>Rnd',
        'Atk',
        'Win',
        'Reason',
        '>Score',
        '>Dur',
        '>Action',
        'Site',
        '>Pl',
        '>Trk',
        '>Kills',
        '>Events',
        '>Parse',
        'Notes',
      ],
      rep.rounds.map((r) => [
        r.round,
        team(r.attackerTeam),
        team(r.winnerTeam) + (r.headerWinner !== undefined && r.headerWinner !== r.winnerTeam ? '!' : ''),
        r.reason ?? '-',
        `${r.scoresAfter[0]}-${r.scoresAfter[1]}`,
        fmtDuration(r.durationSec),
        r.actionStart !== undefined ? `${r.actionStart.toFixed(1)}s` : '-',
        r.site ?? '-',
        r.players,
        r.tracksWithSamples,
        r.kills,
        r.events,
        r.ms !== undefined ? fmtMs(r.ms) + (r.cached ? '*' : '') : '-',
        [
          r.truncated
            ? `truncated (${r.truncated.section}; ${r.truncated.frameData === 'none' ? 'header only' : 'partial frames'})`
            : '',
          r.failedDecoders.length ? `failed: ${r.failedDecoders.join(',')}` : '',
          r.warnings ? `${r.warnings} warn` : '',
        ]
          .filter(Boolean)
          .join('; '),
      ]),
    ),
    '',
  );
  const players = [...rep.players].sort((a, b) => a.teamIndex - b.teamIndex || a.index - b.index);
  out.push(
    table(
      [
        'Player',
        'Team',
        '>Rnds',
        '>K',
        '>D',
        '>A',
        '>TK',
        '>HS%',
        '>KOST',
        '>OpK',
        '>OpD',
        '>Trd',
        '>Pl',
        '>Df',
        'Operators',
      ],
      players.map((p) => [
        p.name,
        team(p.teamIndex),
        p.roundsPlayed,
        p.kills,
        p.deaths,
        p.assists,
        p.teamkills ?? 0,
        pct(p.hsRate),
        pct(p.kost),
        p.openingKills,
        p.openingDeaths,
        p.trades,
        p.plants,
        p.defuses,
        p.operators.join(', '),
      ]),
    ),
    '',
  );
  const dec = Object.entries(rep.decoders)
    .map(([n, d]) => `${n} ${d.failed ? `${d.failed} FAILED` : 'ok'} ${d.avgMs} ms`)
    .join(' · ');
  out.push(`  Decoders (avg per round): ${dec}`);
  for (const [n, d] of Object.entries(rep.decoders))
    for (const note of d.notes) out.push(`    ${n}: ${note}`);
  out.push(
    `  Parsed ${rep.rounds.length} rounds in ${fmtMs(rep.timings.totalMs)} (avg ${fmtMs(rep.timings.avgRoundMs)}/round` +
      `${rep.timings.cachedRounds ? `, ${rep.timings.cachedRounds} from cache (*)` : ''})`,
  );
  return out.join('\n');
}

/** One-line description of an exported round. */
export function describeRound(r: RoundData): string {
  const s = computeRoundStats(r);
  const kills = r.events.filter((e) => e.kind === 'kill').length;
  const samples = r.tracks.reduce((a, t) => a + t.t.length, 0);
  return (
    `${r.matchId} R${String(r.roundIndex + 1).padStart(2, '0')}: ${r.mapKey ?? r.header.worldId}, ` +
    `${r.players.length} players, ${fmtDuration(r.duration)}, atk ${team(r.attackerTeam)}, ` +
    `winner ${team(s.winnerTeam)} (${s.reason ?? '?'}), ${r.events.length} events (${kills} kills), ` +
    `${r.tracks.filter((t) => t.t.length).length} tracks / ${samples} samples, ${r.weapons.length} weapons, ` +
    `${r.devices.length} devices`
  );
}
