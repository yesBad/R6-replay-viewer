/**
 * Library state (OWNER: unit 21). Module-level so it survives screen switches (library → player → back):
 *  - `useLibraryUi`: filters, sort, selection, and the last list/detail shown (painted instantly on
 *    remount while the data hooks re-resolve their caches);
 *  - `useLibraryLive`: match details re-parsed in the background (`library:matchUpdated`, unit 18),
 *    matches archived this session, and in-flight archive requests.
 * The data-hook caches of updated matches are invalidated so later mounts refetch.
 */
import type { MatchDetail, MatchSummary } from '@r6/shared';
import { create } from 'zustand';
import { invoke, on } from '../../bridge';
import { invalidate, trackPlayerNames } from '../../data';
import { asMatchDetail, DEFAULT_FILTERS, type LibraryFilters, type SortKey } from './model';

interface LibraryUi {
  filters: LibraryFilters;
  sort: SortKey;
  /** Selected matchId (also set by auto-selection, so re-sorting never moves the selection). */
  selected: string | undefined;
  /** Last `matchId` prop applied, so a remount with the same prop keeps the user's later selection. */
  appliedProp: string | undefined;
  /** Last list / detail received, shown while the hooks resolve again after a remount. */
  lastList: MatchSummary[] | undefined;
  lastDetail: MatchDetail | undefined;
}

const UI_DEFAULTS: LibraryUi = {
  filters: DEFAULT_FILTERS,
  sort: 'newest',
  selected: undefined,
  appliedProp: undefined,
  lastList: undefined,
  lastDetail: undefined,
};

export const useLibraryUi = create<LibraryUi>(() => ({ ...UI_DEFAULTS }));

export interface ArchiveStatus {
  busy: boolean;
  error?: string;
}

interface LibraryLive {
  /** Latest background-parsed detail per matchId. */
  updates: Record<string, MatchDetail>;
  /** Matches archived from this screen (until the list itself reports it). */
  archived: Record<string, true>;
  /** In-flight / failed archive requests per matchId. */
  archiving: Record<string, ArchiveStatus>;
}

export const useLibraryLive = create<LibraryLive>(() => ({ updates: {}, archived: {}, archiving: {} }));

/** Sent by main after it parsed every round of a match (unit 18). Typed locally: newer than this contract. */
export const MATCH_UPDATED_EVENT = 'library:matchUpdated';

type LooseOn = (event: string, cb: (payload: unknown) => void) => () => void;

let unsubscribe: (() => void) | undefined;

/** Subscribe (once, for the app's lifetime) to background match updates. Safe to call repeatedly. */
export function ensureMatchUpdates(): void {
  if (unsubscribe) return;
  try {
    unsubscribe = (on as unknown as LooseOn)(MATCH_UPDATED_EVENT, (payload) => {
      const m = asMatchDetail(payload);
      if (!m) return;
      // Same as every other loaded match: "Hide player names" applies (and follows later toggles).
      trackPlayerNames(m);
      invalidate(`library:match:${m.matchId}`);
      useLibraryLive.setState((s) => ({ updates: { ...s.updates, [m.matchId]: m } }));
    });
  } catch (e) {
    // An older preload may refuse unknown events; the library still works without live updates.
    console.warn('[library] live match updates unavailable:', e);
    unsubscribe = () => undefined;
  }
}

/**
 * Archive a match (main copies it into the archive dir; never moves or deletes game files). Status lives
 * in the store, so it survives switching matches mid-request; a second request while one runs is ignored.
 */
export async function archiveMatch(matchId: string): Promise<void> {
  const setStatus = (st: ArchiveStatus | undefined) =>
    useLibraryLive.setState((s) => {
      const archiving = { ...s.archiving };
      if (st) archiving[matchId] = st;
      else delete archiving[matchId];
      return { archiving };
    });
  if (useLibraryLive.getState().archiving[matchId]?.busy) return;
  setStatus({ busy: true });
  try {
    await invoke('library:archiveMatch', matchId);
    invalidate(`library:match:${matchId}`);
    setStatus(undefined);
    useLibraryLive.setState((s) => ({ archived: { ...s.archived, [matchId]: true } }));
  } catch (e) {
    setStatus({ busy: false, error: e instanceof Error ? e.message : String(e) });
  }
}

/** Test helper: drop the subscription and all live / view state. */
export function resetLibraryLive(): void {
  unsubscribe?.();
  unsubscribe = undefined;
  useLibraryLive.setState({ updates: {}, archived: {}, archiving: {} });
  useLibraryUi.setState({ ...UI_DEFAULTS });
}
