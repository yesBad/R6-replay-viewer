/**
 * "Hide player names" (`settings.ui.hidePlayerNames`, streamer mode). Replays carry the players' real
 * account names; with the setting on, every name the app shows becomes a neutral team label ("Blue 1" …
 * "Orange 5", the follow-key order: team 0 on keys 1–5, team 1 on keys 6–0, header order within a team).
 * Team names (custom matches can carry any text) fall back to the game's "Blue" / "Orange".
 *
 * The swap happens where replay data enters the renderer (the data hooks in ./index.ts): the `name`
 * fields inside the loaded RoundData / MatchSummary / MatchDetail objects are replaced in place and the
 * originals kept aside here, so every view (HUD top bar and caster cards, kill feed, scoreboard, name
 * tags, timeline markers, player buttons, library and match detail) shows the label without knowing about
 * the setting, and a loaded round keeps its identity (toggling does not reload playback).
 * `useNamesVersion()` changes on every toggle so memoised views recompute.
 */
import type { MatchDetail, MatchSummary, PlayerStats, RoundData, TeamIndex } from '@r6/shared';
import { create } from 'zustand';

/** Neutral label of the `slot`-th (0-based) player of a team. */
export function teamPlayerLabel(team: TeamIndex | number, slot: number): string {
  return `${team === 0 ? 'Blue' : 'Orange'} ${slot + 1}`;
}

/** Labels for a header-ordered player list (same order as the follow keys / `playerSlots`). */
export function playerLabels(players: readonly { teamIndex: TeamIndex | number }[]): string[] {
  const next = [0, 0];
  return players.map((p) => {
    const t = p.teamIndex === 0 ? 0 : 1;
    return teamPlayerLabel(t, next[t]++);
  });
}

type Named = { name: string };
type Data = RoundData | MatchSummary | MatchDetail;

/** Real names / team names of every object this module has relabelled. */
const realNames = new WeakMap<Named, string>();
const realTeams = new WeakMap<{ teamNames: [string, string] }, [string, string]>();

function setName(o: Named, label: string, hidden: boolean): void {
  if (!realNames.has(o)) realNames.set(o, o.name);
  o.name = hidden ? label : (realNames.get(o) as string);
}

function setTeams(o: { teamNames: [string, string] }, hidden: boolean): void {
  if (!realTeams.has(o)) realTeams.set(o, [...o.teamNames]);
  o.teamNames = hidden ? ['', ''] : ([...(realTeams.get(o) as [string, string])] as [string, string]);
}

function isRound(d: Data): d is RoundData {
  return 'header' in d;
}

/** Labels of a match's per-player stats: by profile / player id from the match roster, else per team. */
function relabelStats(
  rows: PlayerStats[],
  byId: Map<string, string>,
  next: [number, number],
  hidden: boolean,
): void {
  for (const s of rows) {
    let label = byId.get(s.profileId) ?? byId.get(`p:${s.playerId}`);
    if (!label) {
      const t = s.teamIndex === 0 ? 0 : 1;
      label = teamPlayerLabel(t, next[t]++);
      byId.set(s.profileId, label);
    }
    setName(s, label, hidden);
  }
}

/**
 * Show (`hidden = false`) or hide the player names in a round or match, in place; returns `data`.
 * Idempotent, and reversible: the real names come back when called with `false`.
 */
export function applyPlayerNames<T extends Data>(data: T, hidden: boolean): T {
  const labels = playerLabels(data.players);
  for (const [i, p] of data.players.entries()) setName(p, labels[i], hidden);
  if (isRound(data)) {
    setTeams(data.header, hidden);
    return data;
  }
  const m = data as MatchSummary & Partial<Pick<MatchDetail, 'stats'>>;
  setTeams(m, hidden);
  const byId = new Map<string, string>();
  for (const [i, p] of data.players.entries()) {
    if (p.profileId) byId.set(p.profileId, labels[i]);
    byId.set(`p:${p.playerId}`, labels[i]);
  }
  if (m.recordingPlayer) {
    const label =
      byId.get(`p:${m.recordingPlayer.playerId}`) ?? teamPlayerLabel(m.recordingPlayer.teamIndex, 0);
    setName(m.recordingPlayer, label, hidden);
  }
  if (m.stats) {
    const next: [number, number] = [0, 0];
    for (const l of labels) next[l.startsWith('Blue') ? 0 : 1]++;
    relabelStats(m.stats.players, byId, next, hidden);
    for (const r of m.stats.rounds) relabelStats(r.players, byId, next, hidden);
  }
  return data;
}

// ── live state: the current setting and every loaded object it applies to ──

interface NamesState {
  hidden: boolean;
  /** Bumped on every toggle; memoised views depend on it. */
  version: number;
}
export const useNamesState = create<NamesState>(() => ({ hidden: false, version: 0 }));

const tracked = new Set<WeakRef<Data>>();

/** Apply the current setting to freshly loaded data and keep it in step with later toggles. */
export function trackPlayerNames<T extends Data>(data: T): T {
  tracked.add(new WeakRef(data));
  return applyPlayerNames(data, useNamesState.getState().hidden);
}

/** Switch the setting: relabels everything loaded so far. */
export function setPlayerNamesHidden(hidden: boolean): void {
  const st = useNamesState.getState();
  if (st.hidden === hidden) return;
  for (const ref of tracked) {
    const d = ref.deref();
    if (d) applyPlayerNames(d, hidden);
    else tracked.delete(ref);
  }
  useNamesState.setState({ hidden, version: st.version + 1 });
}

/** Changes whenever the names are shown / hidden (memo dependency for views over loaded data). */
export function useNamesVersion(): number {
  return useNamesState((s) => s.version);
}
