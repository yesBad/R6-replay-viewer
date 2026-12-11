/**
 * Library view-model (OWNER: unit 21). Pure helpers for the replay library screen: de-duplication,
 * filters, sorting, date grouping, the recording player's perspective and display formatting.
 * No React and no IPC, so everything here is unit-tested directly.
 */
import type {
  IconKey,
  MatchDetail,
  MatchResult,
  MatchSummary,
  OperatorRef,
  RoundStats,
  TeamIndex,
} from '@r6/shared';

// ─────────────── filters & sorting ───────────────

export type ResultFilter = 'all' | MatchResult;
export type SortKey = 'newest' | 'oldest' | 'longest' | 'shortest' | 'map';

export interface LibraryFilters {
  /** Map filter value (`mapFilterKey`), '' = any map. */
  map: string;
  /** Mode filter value (`modeKey`), '' = any mode. */
  mode: string;
  result: ResultFilter;
}

export const DEFAULT_FILTERS: LibraryFilters = { map: '', mode: '', result: 'all' };

export const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'longest', label: 'Longest' },
  { value: 'shortest', label: 'Shortest' },
  { value: 'map', label: 'Map A–Z' },
];

export const RESULT_FILTERS: { value: ResultFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'win', label: 'Victory' },
  { value: 'loss', label: 'Defeat' },
  { value: 'draw', label: 'Draw' },
  { value: 'unknown', label: 'No result' },
];

export const RESULT_LABEL: Record<MatchResult, string> = {
  win: 'Victory',
  loss: 'Defeat',
  draw: 'Draw',
  unknown: 'No result',
};

/** Value used by the map filter: the stable map key when known, else the world id. */
export function mapFilterKey(m: MatchSummary): string {
  return m.mapKey || m.worldId;
}

/** Value used by the mode filter: playlist (Ranked, Quick Match…) first, then the game mode. */
export function modeKey(m: MatchSummary): string {
  return m.playlist || m.gameMode || 'Unknown';
}

/** "Ranked · Bomb" (distinct parts only). */
export function modeLabel(m: MatchSummary): string {
  const parts = [m.playlist, m.gameMode].filter((x): x is string => !!x);
  const uniq = parts.filter((p, i) => parts.findIndex((q) => q.toLowerCase() === p.toLowerCase()) === i);
  return uniq.length ? uniq.join(' · ') : 'Unknown mode';
}

export interface FilterOption {
  value: string;
  label: string;
  count: number;
}

export interface FilterOptions {
  maps: FilterOption[];
  modes: FilterOption[];
  results: Record<MatchResult, number>;
}

/**
 * Options for the filter controls (sorted by label). Every map / mode in the library is listed; counts are
 * faceted: each facet counts the matches that pass the *other* active filters, so a count is exactly
 * what picking that option would show. A current filter value that no longer exists in the library
 * stays listed (count 0) so its dropdown still shows it and can be reset.
 */
export function filterOptions(
  list: readonly MatchSummary[],
  f: LibraryFilters = DEFAULT_FILTERS,
): FilterOptions {
  const maps = new Map<string, FilterOption>();
  const modes = new Map<string, FilterOption>();
  const results: Record<MatchResult, number> = { win: 0, loss: 0, draw: 0, unknown: 0 };
  for (const m of list) {
    const mk = mapFilterKey(m);
    const dk = modeKey(m);
    const okMap = !f.map || mk === f.map;
    const okMode = !f.mode || dk === f.mode;
    const okResult = f.result === 'all' || m.result === f.result;
    const mo = maps.get(mk) ?? { value: mk, label: m.mapName || mk, count: 0 };
    if (okMode && okResult) mo.count++;
    maps.set(mk, mo);
    const dm = modes.get(dk) ?? { value: dk, label: dk, count: 0 };
    if (okMap && okResult) dm.count++;
    modes.set(dk, dm);
    if (okMap && okMode) results[m.result in results ? m.result : 'unknown']++;
  }
  if (f.map && !maps.has(f.map)) maps.set(f.map, { value: f.map, label: f.map, count: 0 });
  if (f.mode && !modes.has(f.mode)) modes.set(f.mode, { value: f.mode, label: f.mode, count: 0 });
  const byLabel = (a: FilterOption, b: FilterOption) => a.label.localeCompare(b.label);
  return { maps: [...maps.values()].sort(byLabel), modes: [...modes.values()].sort(byLabel), results };
}

export function applyFilters<T extends MatchSummary>(list: readonly T[], f: LibraryFilters): T[] {
  return list.filter(
    (m) =>
      (!f.map || mapFilterKey(m) === f.map) &&
      (!f.mode || modeKey(m) === f.mode) &&
      (f.result === 'all' || m.result === f.result),
  );
}

export function isFiltered(f: LibraryFilters): boolean {
  return !!f.map || !!f.mode || f.result !== 'all';
}

export function sortMatches<T extends MatchSummary>(list: readonly T[], sort: SortKey): T[] {
  const out = [...list];
  const byDateDesc = (a: T, b: T) => b.startTime - a.startTime;
  switch (sort) {
    case 'oldest':
      return out.sort((a, b) => a.startTime - b.startTime);
    case 'longest':
      return out.sort((a, b) => b.durationSec - a.durationSec || byDateDesc(a, b));
    case 'shortest':
      return out.sort((a, b) => a.durationSec - b.durationSec || byDateDesc(a, b));
    case 'map':
      return out.sort((a, b) => (a.mapName || '').localeCompare(b.mapName || '') || byDateDesc(a, b));
    default:
      return out.sort(byDateDesc);
  }
}

/**
 * Collapse summaries that share a matchId (e.g. the game folder plus its archived copy) into one row:
 * the game copy wins, and the row is flagged archived when any copy is archived or lives in the archive.
 */
export function dedupeMatches<T extends MatchSummary>(list: readonly T[]): T[] {
  const rank = (m: MatchSummary) => (m.source === 'game' ? 0 : m.source === 'extra' ? 1 : 2);
  const byId = new Map<string, T>();
  for (const m of list) {
    const prev = byId.get(m.matchId);
    if (!prev) {
      byId.set(m.matchId, m);
      continue;
    }
    const keep = rank(m) < rank(prev) ? m : prev;
    const archived = prev.archived || m.archived || prev.source === 'archive' || m.source === 'archive';
    byId.set(m.matchId, { ...keep, archived });
  }
  return [...byId.values()];
}

// ─────────────── list items (virtualized rows) ───────────────

export type ListItem =
  | { kind: 'header'; key: string; label: string; count: number }
  | { kind: 'match'; key: string; match: MatchSummary; matchIndex: number };

/** Rows for the virtual list: date headers (only for date sorts) followed by match cards. */
export function buildListItems(sorted: readonly MatchSummary[], sort: SortKey, now = Date.now()): ListItem[] {
  const items: ListItem[] = [];
  const grouped = sort === 'newest' || sort === 'oldest';
  let header: Extract<ListItem, { kind: 'header' }> | undefined;
  sorted.forEach((m, matchIndex) => {
    if (grouped) {
      const day = dayKey(m.startTime);
      if (header?.key !== `day:${day}`) {
        header = { kind: 'header', key: `day:${day}`, label: formatDayLabel(m.startTime, now), count: 0 };
        items.push(header);
      }
      header.count++;
    }
    items.push({ kind: 'match', key: `match:${m.matchId}`, match: m, matchIndex });
  });
  return items;
}

// ─────────────── formatting ───────────────

const pad2 = (n: number) => String(n).padStart(2, '0');

/** Local calendar day `YYYY-MM-DD`. */
export function dayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Today", "Yesterday" or "Sat 03 Jan 2026" (local time). */
export function formatDayLabel(ms: number, now = Date.now()): string {
  const day = dayKey(ms);
  if (day === dayKey(now)) return 'Today';
  const y = new Date(now);
  y.setDate(y.getDate() - 1);
  if (day === dayKey(y.getTime())) return 'Yesterday';
  return formatDate(ms);
}

/** "Sat 03 Jan 2026" (local time). */
export function formatDate(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return `${WEEKDAYS[d.getDay()]} ${pad2(d.getDate())} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** "21:10" (local time, 24 h like the in-game career pages). */
export function formatTime(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** "38:12" or "1:02:03". */
export function formatDuration(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec) || sec < 0) return '--:--';
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad2(m)}:${pad2(s % 60)}` : `${m}:${pad2(s % 60)}`;
}

export function formatBytes(n: number | undefined): string {
  if (!n || !Number.isFinite(n) || n < 0) return '0 MB';
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)} GB`;
  return `${(n / 1e6).toFixed(1)} MB`;
}

// ─────────────── recording player perspective ───────────────

export function recordingTeam(m: MatchSummary): TeamIndex | undefined {
  return m.recordingPlayer?.teamIndex ?? m.players.find((p) => p.isRecordingPlayer)?.teamIndex;
}

/** Player index of the recording player (index into RoundSummary.operators). */
export function recordingPlayerIndex(m: MatchSummary): number | undefined {
  const rp = m.recordingPlayer;
  const p =
    (rp && m.players.find((x) => x.playerId === rp.playerId)) ?? m.players.find((x) => x.isRecordingPlayer);
  return p?.index;
}

export function operatorKey(o: OperatorRef): string {
  return o.key || o.name?.toLowerCase() || o.roleImageUid || o.id || o.heroName || '';
}

/** Distinct operators the recording player used across the match (first-played order). */
export function operatorsPlayed(m: MatchSummary): OperatorRef[] {
  const idx = recordingPlayerIndex(m);
  if (idx === undefined) return [];
  const seen = new Set<string>();
  const out: OperatorRef[] = [];
  const add = (o: OperatorRef | undefined) => {
    const k = o && operatorKey(o);
    if (!o || !k || seen.has(k)) return;
    seen.add(k);
    out.push(o);
  };
  for (const r of m.rounds) add(r.operators[idx]);
  if (!out.length) add(m.players.find((p) => p.index === idx)?.operator);
  return out;
}

/** Final score from the recording player's side: [own, enemy], falling back to [team0, team1]. */
export function perspectiveScore(m: MatchSummary): { own: TeamIndex; score: [number, number] } {
  const own = recordingTeam(m) ?? 0;
  const s = m.finalScore;
  return { own, score: own === 0 ? [s[0], s[1]] : [s[1], s[0]] };
}

// ─────────────── rounds ───────────────

export type WinReason = NonNullable<RoundStats['reason']>;

export const REASON_LABEL: Record<WinReason, string> = {
  elimination: 'Elimination',
  time: 'Time expired',
  defuse: 'Defuser disabled',
  detonate: 'Defuser detonated',
  surrender: 'Surrender',
  other: 'Round over',
};

export interface RoundOutcome {
  roundIndex: number;
  /** 1-based display number. */
  number: number;
  winnerTeam?: TeamIndex;
  /** Perspective team for side/won: the recording player's team, else team 0. */
  team: TeamIndex;
  side?: 'attack' | 'defense';
  /** Did the perspective team win the round (undefined when the winner is unknown). */
  won?: boolean;
  reason?: WinReason;
  reasonIcon?: IconKey;
  scoresAfter: [number, number];
  durationSec: number;
}

/** In-game round history icon for a win reason, from the perspective team's point of view. */
export function reasonIconKey(reason: WinReason | undefined, won: boolean | undefined): IconKey | undefined {
  const prefix = won === false ? 'roundLoss' : 'roundWin';
  switch (reason) {
    case 'elimination':
      return `${prefix}.elimination`;
    case 'time':
      return `${prefix}.time`;
    case 'defuse':
    case 'detonate':
      return `${prefix}.objective`;
    default:
      return undefined;
  }
}

export function roundOutcomes(m: MatchDetail): RoundOutcome[] {
  const team = recordingTeam(m) ?? 0;
  const stats = new Map((m.stats?.rounds ?? []).map((r) => [r.roundIndex, r]));
  return m.rounds.map((r) => {
    const st = stats.get(r.roundIndex);
    const winnerTeam = r.winnerTeam ?? st?.winnerTeam;
    const won = winnerTeam === undefined ? undefined : winnerTeam === team;
    const reason = st?.reason;
    return {
      roundIndex: r.roundIndex,
      number: r.roundIndex + 1,
      winnerTeam,
      team,
      side: r.attackerTeam === undefined ? undefined : r.attackerTeam === team ? 'attack' : 'defense',
      won,
      reason,
      reasonIcon: reasonIconKey(reason, won),
      scoresAfter: r.scoresAfter,
      durationSec: r.durationSec,
    };
  });
}

// ─────────────── badges & live updates ───────────────

export interface Badge {
  key: string;
  label: string;
  tone: 'yellow' | 'info' | 'slate' | 'accent';
  /** Tooltip (unit 139: the format badges explain what is missing). */
  title?: string;
}

export function matchBadges(m: MatchSummary): Badge[] {
  const out: Badge[] = [];
  if (m.archived || m.source === 'archive') out.push({ key: 'archived', label: 'Archived', tone: 'yellow' });
  if (m.source === 'extra') out.push({ key: 'extra', label: 'Extra folder', tone: 'info' });
  if (m.source === 'mock') out.push({ key: 'mock', label: 'Mock', tone: 'slate' });
  return out;
}

/**
 * Overlay a background-parsed `MatchDetail` (`library:matchUpdated`) onto a summary/detail. The update
 * wins for parsed data (result, rounds, players, stats…) while the storage fields of `base` (archive
 * state, source, folder, size) are kept, since those change through other paths. An update that covers
 * fewer rounds than `base` is outdated (the match kept recording after it was parsed) and is ignored.
 */
/** Rounds read for a match's stats (parsed or failed); every round when the stats are complete. */
export function statsProgress(m: Partial<MatchDetail> & Pick<MatchSummary, 'rounds'>): number {
  if (m.statsRounds) return m.statsRounds.parsed + m.statsRounds.failed;
  return m.stats ? m.rounds.length : 0;
}

export function mergeParsed<T extends MatchSummary>(base: T, update: MatchDetail | undefined): T {
  if (!update || update.matchId !== base.matchId) return base;
  if (update.rounds.length < base.rounds.length) return base;
  const merged = {
    ...base,
    ...update,
    archived: base.archived || update.archived,
    source: base.source,
    folder: base.folder,
    totalBytes: base.totalBytes,
  };
  // stats fill in round by round: keep whichever side has read more of them (a refetched detail can be
  // ahead of the last live update)
  const b = base as T & Partial<MatchDetail>;
  if (statsProgress(b) > statsProgress(update)) {
    merged.stats = b.stats;
    merged.statsRounds = b.statsRounds;
  } else if (!update.statsRounds) delete merged.statsRounds;
  return merged;
}

/** Narrow an untyped IPC payload to a MatchDetail (defensive: the event is newer than this contract). */
export function asMatchDetail(p: unknown): MatchDetail | undefined {
  if (!p || typeof p !== 'object') return undefined;
  const m = p as Partial<MatchDetail>;
  return typeof m.matchId === 'string' && Array.isArray(m.rounds) && Array.isArray(m.players)
    ? (m as MatchDetail)
    : undefined;
}
