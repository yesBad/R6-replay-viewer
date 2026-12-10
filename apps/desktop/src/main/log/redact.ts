/**
 * Unit 124: redaction for everything that leaves the app as text (log files, the diagnostics report, the debug
 * report). Paths lose the Windows user folder (`redactUserPaths`), and every name the app has seen in replays
 * (players, the recording player, custom team names) or in its settings (the remembered Steam login) becomes
 * `<player>` / `<steam>`. Replays carry real account names, so names are learned from every match summary, match
 * detail and round main hands to the renderer, before any of their text could reach a log line.
 */
import { redactUserPaths } from '../assets/diagnostics';

/** Shortest name that is scrubbed (shorter ones would replace parts of ordinary words). */
export const MIN_NAME_LENGTH = 3;
/** Names kept at most (oldest forgotten first). */
export const MAX_NAMES = 5000;

/** Team names the game uses for everyone: not identifying, and too common to scrub. */
const GENERIC_TEAM = /^(team ?\d*|blue|orange|attack(ers?)?|defen[cs]e|defenders?|alpha|bravo|yellow)$/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Names inside a library / round payload (`players[].name`, `recordingPlayer.name`, custom `teamNames`). */
export function namesIn(value: unknown, out: Set<string> = new Set(), depth = 0): Set<string> {
  if (!value || typeof value !== 'object' || depth > 5 || ArrayBuffer.isView(value)) return out;
  if (Array.isArray(value)) {
    if (value.length > 5000) return out;
    for (const v of value) namesIn(v, out, depth + 1);
    return out;
  }
  const o = value as Record<string, unknown>;
  const players = o.players;
  if (Array.isArray(players))
    for (const p of players) {
      const n = (p as { name?: unknown } | null)?.name;
      if (typeof n === 'string') out.add(n);
    }
  const rp = (o.recordingPlayer as { name?: unknown } | undefined)?.name;
  if (typeof rp === 'string') out.add(rp);
  const teams = o.teamNames;
  if (Array.isArray(teams))
    for (const t of teams) if (typeof t === 'string' && !GENERIC_TEAM.test(t.trim())) out.add(t);
  for (const [k, v] of Object.entries(o)) {
    if (k === 'players' || k === 'teamNames' || k === 'recordingPlayer') continue;
    if (v && typeof v === 'object' && !ArrayBuffer.isView(v)) namesIn(v, out, depth + 1);
  }
  return out;
}

/** Known names and the regex that replaces them (rebuilt lazily after a change). */
export class NameScrubber {
  private names = new Map<string, string>(); // lower-case → replacement
  private re: RegExp | null = null;
  private dirty = false;

  /** Learn names (replacement `<player>` unless given). Returns how many were new. */
  add(names: Iterable<string>, replacement = '<player>'): number {
    let added = 0;
    for (const raw of names) {
      const n = typeof raw === 'string' ? raw.trim() : '';
      if (n.length < MIN_NAME_LENGTH) continue;
      const k = n.toLowerCase();
      if (this.names.has(k)) continue;
      this.names.set(k, replacement);
      added++;
      if (this.names.size > MAX_NAMES) {
        const first = this.names.keys().next().value;
        if (first !== undefined) this.names.delete(first);
      }
    }
    if (added) this.dirty = true;
    return added;
  }

  /** Learn the names inside a payload (see `namesIn`). */
  learn(payload: unknown): number {
    return this.add(namesIn(payload));
  }

  get size(): number {
    return this.names.size;
  }

  scrub(text: string): string {
    if (!this.names.size || !text) return text;
    if (this.dirty || !this.re) {
      // longest first, so a name that contains another is replaced whole
      const keys = [...this.names.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
      this.re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${keys.join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
      this.dirty = false;
    }
    return text.replace(this.re, (m) => this.names.get(m.toLowerCase()) ?? '<player>');
  }
}

export type Redactor = (text: string) => string;

/** Paths (home folder, any `Users\<name>`), the OS account name and every learned name. */
export function createRedactor(o: { home?: string; userName?: string; names: NameScrubber }): Redactor {
  return (text: string) => o.names.scrub(redactUserPaths(text, o.home, o.userName));
}
