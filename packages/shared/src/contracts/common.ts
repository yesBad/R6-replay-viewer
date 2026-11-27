/**
 * Common primitive types shared by every contract. See packages/shared/CONVENTIONS.md.
 */

/** Unsigned 64-bit id (playerid, uids, worldid…) as a DECIMAL string. Never a bigint (IPC-safe). */
export type U64 = string;

/** 0 or 1 — the header `team` value. Display colours are keyed by team index (settings.ui.teamColors). */
export type TeamIndex = 0 | 1;

/** [x, y, z] in the replay world frame: metres, Z up, +Y forward for local frames. */
export type Vec3 = [number, number, number];

/** Quaternion [x, y, z, w] in the replay world frame. */
export type Quat = [number, number, number, number];

/** Match folder basename, e.g. `Match-2026-11-26_21-21-48-3440`. */
export type MatchId = string;

/** Reference to a single round: by match + 0-based round index, or by absolute .rec path. */
export type RoundRef = { matchId: MatchId; roundIndex: number } | { file: string };

export type DeepPartial<T> = {
  [K in keyof T]?: T[K] extends (infer U)[] ? U[] : T[K] extends object ? DeepPartial<T[K]> : T[K];
};

/** Canonical floor keys, bottom to top. */
export type FloorKey = 'B2' | 'B' | '1F' | '2F' | '3F' | 'R';
export const FLOOR_KEYS: readonly FloorKey[] = ['B2', 'B', '1F', '2F', '3F', 'R'];
