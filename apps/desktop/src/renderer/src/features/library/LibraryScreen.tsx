/**
 * Library screen (FROZEN export; unit 21 owns): the in-game Career › Replays page. Left: a virtualized,
 * day-grouped match list with map / mode / result filters, sort, rescan and keyboard navigation.
 * Right: the selected match (header, round outcome strip, match scoreboard, watch / archive actions).
 * Background re-parses (`library:matchUpdated`) refresh the list row, the detail and its stats live.
 */
import type { MatchDetail, MatchSummary } from '@r6/shared';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { on } from '../../bridge';
import { useLibrary, useMatch, useNamesVersion } from '../../data';
import { navigate } from '../../screens';
import { markReady } from '../../test/r6test';
import { Button, type ButtonProps, Spinner } from '../../ui';
import { FilterBar } from './FilterBar';
import { MatchDetailView } from './MatchDetailView';
import { CARD_H, MatchList } from './MatchList';
import {
  applyFilters,
  buildListItems,
  DEFAULT_FILTERS,
  dedupeMatches,
  filterOptions,
  formatBytes,
  isFiltered,
  mergeParsed,
  sortMatches,
} from './model';
import { ensureMatchUpdates, useLibraryLive, useLibraryUi } from './store';

// Subscribe as soon as the app imports this feature, so updates sent while another screen is open are kept.
ensureMatchUpdates();

export interface LibraryScreenProps {
  matchId?: string;
}

function startOfDay(ms: number): number {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** Start of the local day; re-renders after midnight so "Today" / "Yesterday" headers stay right. */
function useToday(): number {
  const [today, setToday] = useState(() => startOfDay(Date.now()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      const next = new Date(startOfDay(Date.now()));
      next.setDate(next.getDate() + 1);
      timer = setTimeout(
        () => {
          setToday(startOfDay(Date.now()));
          arm();
        },
        next.getTime() - Date.now() + 1000,
      );
    };
    arm();
    return () => clearTimeout(timer);
  }, []);
  return today;
}

function Message({ title, children, testId }: { title: string; children?: ReactNode; testId: string }) {
  return (
    <div className="flex flex-col items-start gap-3 px-6 py-10" data-testid={testId}>
      <h2 className="font-display text-2xl font-bold uppercase tracking-wider text-white">{title}</h2>
      {children}
    </div>
  );
}

function SkeletonList() {
  return (
    <div className="flex flex-col gap-1.5 px-4 pt-2" data-testid="library-loading">
      <div className="h-7 w-40 animate-pulse bg-info/60" />
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div
          key={i}
          className="flex animate-pulse gap-0 bg-raised/50"
          style={{ height: CARD_H - 6, animationDelay: `${i * 90}ms` }}
        >
          <div className="w-[154px] bg-raised" />
          <div className="flex flex-1 flex-col justify-center gap-2 px-4">
            <div className="h-5 w-40 bg-raised" />
            <div className="h-3 w-28 bg-raised" />
          </div>
        </div>
      ))}
    </div>
  );
}

function RescanGlyph() {
  return (
    <svg viewBox="0 0 16 16" width={14} height={14} aria-hidden="true">
      <path
        d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="square"
      />
    </svg>
  );
}

/**
 * Rescan action with its own progress state (`library:scanProgress`), so per-folder progress events
 * re-render only the button, not the list and detail.
 */
function RescanButton({
  rescan,
  disabled,
  label = 'Rescan',
  variant,
  testId = 'rescan-button',
}: {
  rescan(): Promise<void>;
  disabled?: boolean;
  label?: string;
  variant?: ButtonProps['variant'];
  testId?: string;
}) {
  const [scan, setScan] = useState<{ busy: boolean; error?: string; done?: number; total?: number }>({
    busy: false,
  });
  useEffect(
    () =>
      on('library:scanProgress', (p) =>
        setScan((s) => (s.busy ? { ...s, done: p.done, total: p.total } : s)),
      ),
    [],
  );
  const run = async () => {
    setScan({ busy: true });
    try {
      await rescan();
      setScan({ busy: false });
    } catch (e) {
      setScan({ busy: false, error: e instanceof Error ? e.message : String(e) });
    }
  };
  return (
    <div className="flex flex-col items-end gap-1">
      <Button
        variant={variant}
        onClick={run}
        disabled={scan.busy || disabled}
        data-testid={testId}
        title="Scan the replay folders again"
      >
        <span className="flex items-center gap-2">
          {scan.busy ? <Spinner /> : <RescanGlyph />}
          {scan.busy ? (scan.total ? `Scanning ${scan.done ?? 0}/${scan.total}` : 'Scanning') : label}
        </span>
      </Button>
      {scan.error && (
        <span className="max-w-[260px] text-right text-xs text-accent" data-testid="rescan-error">
          Rescan failed: {scan.error}
        </span>
      )}
    </div>
  );
}

export function LibraryScreen({ matchId }: LibraryScreenProps) {
  const lib = useLibrary();
  const ui = useLibraryUi();
  const live = useLibraryLive();
  const today = useToday();
  const listRef = useRef<HTMLDivElement>(null);
  const roundsRef = useRef<HTMLDivElement>(null);
  useEffect(() => ensureMatchUpdates(), []); // idempotent; re-arms after a test reset

  // A requested match (the `matchId` prop) wins once per distinct value: it is applied synchronously on
  // the first render (filters cleared so it is visible) and then recorded, so returning with the same
  // params later keeps whatever the user selected since.
  const propPending = !!matchId && ui.appliedProp !== matchId;
  const filters = propPending ? DEFAULT_FILTERS : ui.filters;
  const sort = ui.sort;
  const sel = propPending ? matchId : ui.selected;
  useEffect(() => {
    if (matchId && useLibraryUi.getState().appliedProp !== matchId)
      useLibraryUi.setState({ appliedProp: matchId, selected: matchId, filters: DEFAULT_FILTERS });
  }, [matchId]);

  // While the hook re-resolves after a remount, paint the last list instead of a skeleton flash.
  const listData = lib.data ?? (lib.loading ? ui.lastList : undefined);
  useEffect(() => {
    if (lib.data) useLibraryUi.setState({ lastList: lib.data });
  }, [lib.data]);

  // Library rows: de-duplicated, with live background-parse results and session archives applied.
  const all = useMemo<MatchSummary[]>(
    () =>
      dedupeMatches(listData ?? []).map((m) => {
        const x = mergeParsed(m, live.updates[m.matchId]);
        return live.archived[m.matchId] && !x.archived ? { ...x, archived: true } : x;
      }),
    [listData, live],
  );
  const options = useMemo(() => filterOptions(all, filters), [all, filters]);
  const visible = useMemo(() => sortMatches(applyFilters(all, filters), sort), [all, filters, sort]);
  const items = useMemo(() => buildListItems(visible, sort, today), [visible, sort, today]);
  const selectedId = sel && visible.some((m) => m.matchId === sel) ? sel : visible[0]?.matchId;
  // Persist auto-selection so re-sorting or live updates never move the highlighted match.
  useEffect(() => {
    if (!propPending && selectedId && selectedId !== ui.selected)
      useLibraryUi.setState({ selected: selectedId });
  }, [propPending, selectedId, ui.selected]);

  const detail = useMatch(selectedId);
  const detailData = detail.data ?? (detail.loading ? ui.lastDetail : undefined);
  useEffect(() => {
    if (detail.data) useLibraryUi.setState({ lastDetail: detail.data });
  }, [detail.data]);
  // relabelled in place when "Hide player names" toggles: re-merge so the detail shows the new labels
  const names = useNamesVersion();
  // biome-ignore lint/correctness/useExhaustiveDependencies: `names` is the trigger
  const current = useMemo<MatchDetail | undefined>(() => {
    if (!detailData) return undefined;
    const x = mergeParsed(detailData, live.updates[detailData.matchId]);
    const archived =
      x.archived ||
      !!live.archived[detailData.matchId] ||
      !!all.find((m) => m.matchId === detailData.matchId)?.archived;
    return archived === x.archived ? x : { ...x, archived };
  }, [detailData, live, all, names]);
  const shown = current?.matchId === selectedId ? current : undefined;
  // While the next match loads, the previous detail stays on screen (dimmed, inert) instead of flashing.
  const view = shown ?? (selectedId ? current : undefined);

  const ready = !!listData || !!lib.error;
  useEffect(() => {
    markReady('library', ready);
  }, [ready]);
  useEffect(() => () => markReady('library', false), []);

  const select = useCallback((id: string) => useLibraryUi.setState({ selected: id }), []);
  const openRound = useCallback(
    (roundIndex: number) => {
      if (!shown) return;
      useLibraryUi.setState({ selected: shown.matchId });
      navigate('player', { round: { matchId: shown.matchId, roundIndex } });
    },
    [shown],
  );
  const focusRounds = useCallback(() => {
    roundsRef.current?.querySelector<HTMLElement>('[data-testid="round-button"]')?.focus();
  }, []);
  const focusList = useCallback(() => {
    listRef.current?.querySelector<HTMLElement>('[data-testid="match-row"][data-selected="true"]')?.focus();
  }, []);
  const clearFilters = useCallback(() => useLibraryUi.setState({ filters: DEFAULT_FILTERS }), []);

  const totalBytes = all.reduce((s, m) => s + (m.totalBytes || 0), 0);
  const firstLoad = !listData && lib.loading;

  return (
    <div
      className="flex h-full min-h-0"
      data-testid="library"
      data-ready={ready ? 'true' : undefined}
      data-count={listData ? visible.length : undefined}
    >
      <aside className="flex w-[600px] shrink-0 flex-col border-r border-border bg-bg">
        <header className="flex items-end justify-between gap-4 px-4 pt-5 pb-3">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="font-display text-xs font-semibold uppercase tracking-[0.3em] text-slate">
              Career
            </span>
            <h1
              className="font-display text-[36px] font-bold uppercase leading-9 tracking-wide text-accent"
              style={{ textShadow: '0 0 2px #151d30' }}
            >
              Match Replays
            </h1>
            <span
              className="font-display text-sm uppercase tracking-[0.14em] text-muted"
              data-testid="library-count"
            >
              {listData
                ? `${visible.length} of ${all.length} ${all.length === 1 ? 'match' : 'matches'} · ${formatBytes(totalBytes)}`
                : 'Reading replay folder'}
            </span>
          </div>
          <RescanButton rescan={lib.rescan} disabled={firstLoad} />
        </header>
        <div className="px-4 pb-3">
          <FilterBar
            options={options}
            filters={filters}
            sort={sort}
            onFilters={(f) => useLibraryUi.setState({ filters: f })}
            onSort={(s) => useLibraryUi.setState({ sort: s })}
          />
        </div>
        <div className="h-px shrink-0 bg-border" />
        {firstLoad ? (
          <SkeletonList />
        ) : lib.error && !listData ? (
          <Message title="Could not read replays" testId="library-error">
            <p className="max-w-[440px] text-sm text-muted">{lib.error}</p>
            <RescanButton rescan={lib.rescan} variant="primary" label="Try again" testId="retry-button" />
          </Message>
        ) : !all.length ? (
          <Message title="No replays found" testId="library-empty">
            <p className="max-w-[460px] text-sm leading-relaxed text-muted">
              Turn on Match Replay in the game (Options › General). Siege keeps your most recent matches in
              its <span className="font-mono text-[13px] text-white">MatchReplay</span> folder; archive the
              ones you want to keep.
            </p>
            <RescanButton rescan={lib.rescan} variant="primary" testId="empty-rescan-button" />
          </Message>
        ) : !visible.length ? (
          <Message title="No matches for these filters" testId="library-filtered-empty">
            <Button onClick={clearFilters}>Clear filters</Button>
          </Message>
        ) : (
          <div ref={listRef} className="flex min-h-0 flex-1 flex-col">
            <MatchList
              className="flex-1"
              items={items}
              selectedId={selectedId}
              onSelect={select}
              onActivate={focusRounds}
            />
          </div>
        )}
        {isFiltered(filters) && visible.length > 0 && (
          <div className="flex h-10 shrink-0 items-center justify-between border-t border-border px-4">
            <span className="font-display text-xs uppercase tracking-[0.18em] text-slate">
              Filters active
            </span>
            <Button variant="ghost" size="sm" onClick={clearFilters} data-testid="clear-filters">
              Clear
            </Button>
          </div>
        )}
      </aside>

      <section
        className="min-w-0 flex-1 overflow-y-auto"
        style={{ background: 'radial-gradient(ellipse at 70% 0%, #151d30 0%, #0c0f16 70%)' }}
        data-testid="match-detail-pane"
      >
        {view ? (
          <MatchDetailView
            match={view}
            stale={view !== shown}
            onOpenRound={openRound}
            onExitRounds={focusList}
            roundsRef={roundsRef}
          />
        ) : selectedId && detail.error ? (
          <Message title="Could not load this match" testId="detail-error">
            <p className="max-w-[520px] text-sm text-muted">{detail.error}</p>
          </Message>
        ) : selectedId && detail.data === null && !detail.loading ? (
          <Message title="Match not found" testId="detail-missing">
            <p className="text-sm text-muted">It may have been deleted by the game. Try a rescan.</p>
          </Message>
        ) : selectedId ? (
          <div className="flex items-center gap-3 p-8 font-display uppercase tracking-wider text-muted">
            <Spinner /> Loading match
          </div>
        ) : null}
      </section>
    </div>
  );
}
