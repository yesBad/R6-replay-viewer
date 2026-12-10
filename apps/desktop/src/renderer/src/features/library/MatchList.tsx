/**
 * Virtualized match list (OWNER: unit 21): Career › Replays style cards grouped by day, roving keyboard
 * focus (↑/↓, PgUp/PgDn, Home/End select; Enter/→ jumps into the match detail's round strip).
 * Rows have fixed heights so the virtualizer never needs DOM measurement (works in happy-dom too).
 */
import { clamp, type MatchResult, type MatchSummary } from '@r6/shared';
import { observeElementRect, type Rect, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual';
import { clsx } from 'clsx';
import { type KeyboardEvent, memo, useCallback, useEffect, useRef, useState } from 'react';
import { OperatorIcon } from '../../ui';
import { MapArt } from './MapArt';
import {
  type Badge,
  formatDuration,
  formatTime,
  type ListItem,
  matchBadges,
  modeLabel,
  operatorKey,
  operatorsPlayed,
  perspectiveScore,
  RESULT_LABEL,
} from './model';
import { formatBadges } from './replayFormat';

export const HEADER_H = 44;
export const CARD_H = 104;
const CARD_GAP = 6;
const PADDING_START = 4;
const MAX_OPS = 6;
/** Viewport height assumed until layout reports one (happy-dom never does). */
const FALLBACK_VIEWPORT = 720;

/** Result colours: semantic, independent of the user's team colours. */
export const RESULT_TEXT: Record<MatchResult, string> = {
  win: 'text-[#45abf3]',
  loss: 'text-accent',
  draw: 'text-muted',
  unknown: 'text-slate',
};
export const RESULT_BG: Record<MatchResult, string> = {
  win: 'bg-[#45abf3]',
  loss: 'bg-accent',
  draw: 'bg-muted',
  unknown: 'bg-slate',
};

export function teamColor(team: 0 | 1): string {
  return team === 0 ? 'var(--team-a)' : 'var(--team-b)';
}

const BADGE_TONE: Record<Badge['tone'], string> = {
  yellow: 'border-yellow/60 text-yellow',
  info: 'border-[#45abf3]/50 text-[#45abf3]',
  slate: 'border-slate/60 text-slate',
  accent: 'border-accent/60 text-accent',
};

export function BadgeChip({ badge }: { badge: Badge }) {
  return (
    <span
      className={clsx(
        'inline-flex h-5 shrink-0 items-center border px-1.5 font-display text-[11px] font-semibold uppercase leading-none tracking-[0.12em]',
        BADGE_TONE[badge.tone],
      )}
      data-testid={`badge-${badge.key}`}
      title={badge.title}
    >
      {badge.label}
    </span>
  );
}

function DateHeader({ label, count }: { label: string; count: number }) {
  return (
    <div className="flex h-full items-end gap-3 pb-2" data-testid="date-header">
      <span className="bg-info px-1.5 py-0.5 font-mono text-[13px] uppercase leading-5 text-muted">
        {label}
      </span>
      <span className="font-display text-xs uppercase tracking-[0.18em] text-slate">
        {count} {count === 1 ? 'match' : 'matches'}
      </span>
      <span className="mb-2.5 h-px flex-1 bg-border" />
    </div>
  );
}

interface MatchCardProps {
  match: MatchSummary;
  selected: boolean;
  tabbable: boolean;
  onSelect(id: string): void;
}

const MatchCard = memo(function MatchCard({ match: m, selected, tabbable, onSelect }: MatchCardProps) {
  const ops = operatorsPlayed(m);
  const { own, score } = perspectiveScore(m);
  const enemy = own === 0 ? 1 : 0;
  const badges = [...matchBadges(m), ...formatBadges(m)];
  return (
    <button
      type="button"
      data-testid="match-row"
      data-match-id={m.matchId}
      data-result={m.result}
      data-selected={selected ? 'true' : undefined}
      aria-pressed={selected}
      tabIndex={tabbable ? 0 : -1}
      onClick={() => onSelect(m.matchId)}
      className={clsx(
        'group relative flex w-full items-stretch text-left outline-none transition-colors duration-150 ease-in',
        selected ? 'bg-raised' : 'bg-raised/45 hover:bg-raised/90',
      )}
      style={{ height: CARD_H - CARD_GAP }}
    >
      <span className={clsx('w-1 shrink-0', RESULT_BG[m.result] ?? 'bg-slate')} />
      <MapArt worldId={m.worldId} mapKey={m.mapKey} mapName={m.mapName} className="w-[150px] shrink-0" />
      <span className="flex min-w-0 flex-1 flex-col justify-between px-4 py-2.5">
        <span className="truncate font-display text-[26px] font-semibold uppercase leading-none tracking-wide">
          {m.mapName}
        </span>
        <span className="flex items-center gap-2">
          <span className="bg-info px-1.5 font-mono text-[12px] leading-5 text-muted">
            {formatTime(m.startTime)}
          </span>
          <span className="truncate font-display text-sm font-semibold uppercase tracking-[0.14em] text-muted">
            {modeLabel(m)}
          </span>
        </span>
        <span className="flex h-[22px] min-w-0 items-center gap-1 overflow-hidden">
          {ops.slice(0, MAX_OPS).map((o) => (
            <OperatorIcon key={operatorKey(o)} operator={o} size={22} team={own} />
          ))}
          {ops.length > MAX_OPS && (
            <span className="font-display text-xs text-slate">+{ops.length - MAX_OPS}</span>
          )}
          {badges.length > 0 && <span className="w-1" />}
          {badges.map((b) => (
            <BadgeChip key={b.key} badge={b} />
          ))}
        </span>
      </span>
      <span className="flex w-[128px] shrink-0 flex-col items-end justify-between py-2.5 pr-4">
        <span
          className={clsx(
            'font-display text-base font-bold uppercase leading-none tracking-[0.16em]',
            RESULT_TEXT[m.result] ?? 'text-slate',
          )}
          data-testid="match-result"
        >
          {RESULT_LABEL[m.result] ?? RESULT_LABEL.unknown}
        </span>
        <span className="font-num text-[30px] font-bold leading-none tabular" data-testid="match-score">
          <span style={{ color: teamColor(own) }}>{score[0]}</span>
          <span className="px-1.5 text-slate">–</span>
          <span style={{ color: teamColor(enemy) }}>{score[1]}</span>
        </span>
        <span className="font-num text-sm leading-none text-slate tabular">
          {formatDuration(m.durationSec)}
        </span>
      </span>
      {selected && <span className="pointer-events-none absolute inset-0 border border-b-4 border-accent" />}
      <span className="pointer-events-none absolute inset-0 hidden border border-muted/50 group-focus-visible:block" />
    </button>
  );
});

function observeRect(instance: Virtualizer<HTMLDivElement, Element>, cb: (rect: Rect) => void) {
  return observeElementRect(instance, (rect) =>
    cb(rect.height > 0 ? rect : { width: rect.width, height: FALLBACK_VIEWPORT }),
  );
}

export interface MatchListProps {
  items: ListItem[];
  selectedId: string | undefined;
  onSelect(id: string): void;
  /** Enter / → on a card: move into the detail. */
  onActivate(id: string): void;
  className?: string;
}

export function MatchList({ items, selectedId, onSelect, onActivate, className }: MatchListProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<string | undefined>(undefined);
  const estimateSize = useCallback((i: number) => (items[i]?.kind === 'header' ? HEADER_H : CARD_H), [items]);
  const getItemKey = useCallback((i: number) => items[i]?.key ?? i, [items]);
  // Coming back from the player: start scrolled to the remembered selection.
  const [initialOffset] = useState(() => {
    const idx = items.findIndex((it) => it.kind === 'match' && it.match.matchId === selectedId);
    let off = PADDING_START;
    for (let i = 0; i < idx; i++) off += items[i].kind === 'header' ? HEADER_H : CARD_H;
    return idx < 0 ? 0 : Math.max(0, off - 2 * CARD_H);
  });
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize,
    getItemKey,
    overscan: 6,
    paddingStart: PADDING_START,
    paddingEnd: 16,
    initialOffset,
    observeElementRect: observeRect,
  });

  const matchItemIdx: number[] = [];
  items.forEach((it, i) => {
    if (it.kind === 'match') matchItemIdx.push(i);
  });
  const selectedPos = matchItemIdx.findIndex((i) => {
    const it = items[i];
    return it.kind === 'match' && it.match.matchId === selectedId;
  });
  const tabbablePos = Math.max(selectedPos, 0);

  const virtualItems = virtualizer.getVirtualItems();
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run whenever rows render (virtualItems) so a pending focus lands once its card exists
  useEffect(() => {
    const id = pendingFocus.current;
    if (!id || id !== selectedId) return;
    const el = [...(parentRef.current?.querySelectorAll<HTMLElement>('[data-match-id]') ?? [])].find(
      (x) => x.dataset.matchId === id,
    );
    if (el) {
      el.focus({ preventScroll: true });
      pendingFocus.current = undefined;
    }
  }, [selectedId, virtualItems]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || !matchItemIdx.length) return;
    const page = Math.max(1, Math.floor((parentRef.current?.clientHeight || FALLBACK_VIEWPORT) / CARD_H) - 1);
    const cur = selectedPos >= 0 ? selectedPos : -1;
    let next: number | undefined;
    switch (e.key) {
      case 'ArrowDown':
        next = cur + 1;
        break;
      case 'ArrowUp':
        next = cur < 0 ? 0 : cur - 1;
        break;
      case 'PageDown':
        next = cur + page;
        break;
      case 'PageUp':
        next = cur - page;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = matchItemIdx.length - 1;
        break;
      case 'Enter':
      case 'ArrowRight':
        if (selectedId && selectedPos >= 0) {
          e.preventDefault();
          onActivate(selectedId);
        }
        return;
      default:
        return;
    }
    e.preventDefault();
    next = clamp(next, 0, matchItemIdx.length - 1);
    const itemIndex = matchItemIdx[next];
    const it = items[itemIndex];
    if (it.kind !== 'match') return;
    pendingFocus.current = it.match.matchId;
    onSelect(it.match.matchId);
    // Keep the day header visible when landing on the first card of a group.
    const scrollTo = items[itemIndex - 1]?.kind === 'header' ? itemIndex - 1 : itemIndex;
    virtualizer.scrollToIndex(next === 0 ? 0 : scrollTo, { align: 'auto' });
  };

  return (
    <div
      ref={parentRef}
      className={clsx('min-h-0 overflow-y-auto px-4', className)}
      onKeyDown={onKeyDown}
      data-testid="match-list"
    >
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualItems.map((v) => {
          const it = items[v.index];
          if (!it) return null;
          return (
            <div
              key={v.key}
              className="absolute top-0 left-0 w-full"
              style={{ height: v.size, transform: `translateY(${v.start}px)` }}
            >
              {it.kind === 'header' ? (
                <DateHeader label={it.label} count={it.count} />
              ) : (
                <MatchCard
                  match={it.match}
                  selected={it.match.matchId === selectedId}
                  tabbable={matchItemIdx[tabbablePos] === v.index}
                  onSelect={onSelect}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
