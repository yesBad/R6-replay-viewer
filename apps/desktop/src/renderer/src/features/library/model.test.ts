import { createMockLibrary, createMockMatchDetail, type MatchSummary } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { floorPlan } from './glyphs';
import {
  applyFilters,
  asMatchDetail,
  buildListItems,
  DEFAULT_FILTERS,
  dedupeMatches,
  filterOptions,
  formatDayLabel,
  formatDuration,
  isFiltered,
  matchBadges,
  mergeParsed,
  modeLabel,
  operatorsPlayed,
  perspectiveScore,
  reasonIconKey,
  recordingPlayerIndex,
  roundOutcomes,
  sortMatches,
  statsProgress,
} from './model';

const lib = createMockLibrary();
const byMap = (key: string) => lib.find((m) => m.mapKey === key) as MatchSummary;

describe('filters and sorting', () => {
  it('derives filter options with counts', () => {
    const o = filterOptions(lib);
    expect(o.maps.map((m) => m.value).sort()).toEqual(['clubhouse', 'mock_house', 'villa']);
    expect(o.maps.every((m) => m.count === 1)).toBe(true);
    expect(o.modes).toEqual([{ value: 'Ranked', label: 'Ranked', count: 3 }]);
    expect(o.results).toEqual({ win: 2, loss: 1, draw: 0, unknown: 0 });
  });

  it('counts each facet against the other active filters', () => {
    const o = filterOptions(lib, { ...DEFAULT_FILTERS, map: 'clubhouse' });
    expect(o.results).toEqual({ win: 0, loss: 1, draw: 0, unknown: 0 });
    expect(o.maps.find((m) => m.value === 'villa')?.count).toBe(1); // map facet ignores the map filter
    const w = filterOptions(lib, { ...DEFAULT_FILTERS, result: 'win' });
    expect(w.maps.find((m) => m.value === 'clubhouse')?.count).toBe(0);
    expect(w.modes[0].count).toBe(2);
    // a remembered value that left the library stays selectable
    const gone = filterOptions(lib, { map: 'kafe', mode: 'Arcade', result: 'all' });
    expect(gone.maps.find((m) => m.value === 'kafe')).toEqual({ value: 'kafe', label: 'kafe', count: 0 });
    expect(gone.modes.find((m) => m.value === 'Arcade')?.count).toBe(0);
  });

  it('filters by map, mode and result', () => {
    expect(applyFilters(lib, { ...DEFAULT_FILTERS, map: 'clubhouse' }).map((m) => m.mapKey)).toEqual([
      'clubhouse',
    ]);
    expect(applyFilters(lib, { ...DEFAULT_FILTERS, result: 'win' })).toHaveLength(2);
    expect(applyFilters(lib, { ...DEFAULT_FILTERS, result: 'loss' })[0].mapKey).toBe('clubhouse');
    expect(applyFilters(lib, { ...DEFAULT_FILTERS, mode: 'Quick Match' })).toHaveLength(0);
    expect(applyFilters(lib, DEFAULT_FILTERS)).toHaveLength(3);
    expect(isFiltered(DEFAULT_FILTERS)).toBe(false);
    expect(isFiltered({ ...DEFAULT_FILTERS, result: 'unknown' })).toBe(true);
  });

  it('sorts by date, duration and map', () => {
    expect(sortMatches(lib, 'newest').map((m) => m.mapKey)).toEqual(['villa', 'clubhouse', 'mock_house']);
    expect(sortMatches(lib, 'oldest').map((m) => m.mapKey)).toEqual(['mock_house', 'clubhouse', 'villa']);
    expect(sortMatches(lib, 'longest')[0].mapKey).toBe('mock_house'); // 7 rounds
    expect(sortMatches(lib, 'shortest')[0].mapKey).toBe('villa'); // 5 rounds
    expect(sortMatches(lib, 'map').map((m) => m.mapName)).toEqual(['Clubhouse', 'Mock House', 'Villa']);
  });

  it('groups date sorts under day headers only', () => {
    const items = buildListItems(sortMatches(lib, 'newest'), 'newest');
    expect(items.filter((i) => i.kind === 'header')).toHaveLength(3);
    expect(items[0].kind).toBe('header');
    expect(items.filter((i) => i.kind === 'match').map((i) => i.kind === 'match' && i.matchIndex)).toEqual([
      0, 1, 2,
    ]);
    expect(buildListItems(lib, 'map').every((i) => i.kind === 'match')).toBe(true);
  });

  it('labels relative days', () => {
    const now = new Date(2026, 4, 10, 15, 0).getTime();
    expect(formatDayLabel(new Date(2026, 4, 10, 1, 0).getTime(), now)).toBe('Today');
    expect(formatDayLabel(new Date(2026, 4, 9, 23, 0).getTime(), now)).toBe('Yesterday');
    expect(formatDayLabel(new Date(2026, 0, 3, 12, 0).getTime(), now)).toBe('Sat 03 Jan 2026');
  });
});

describe('de-duplication and live updates', () => {
  it('collapses game + archive copies of a match into one archived row', () => {
    const m = lib[0];
    const archiveCopy: MatchSummary = { ...m, source: 'archive', folder: 'D:/archive/x', archived: true };
    const game: MatchSummary = { ...m, source: 'game', archived: false };
    const out = dedupeMatches([archiveCopy, game, lib[1]]);
    expect(out).toHaveLength(2);
    expect(out[0].source).toBe('game');
    expect(out[0].archived).toBe(true);
    expect(matchBadges(out[0]).map((b) => b.key)).toEqual(['archived']);
  });

  it('merges parsed details but keeps storage fields', () => {
    const base = { ...lib[0], archived: true, source: 'extra' as const };
    const upd = { ...createMockMatchDetail(lib[0].matchId)!, archived: false, result: 'unknown' as const };
    const out = mergeParsed(base, upd);
    expect(out.result).toBe('unknown');
    expect(out.archived).toBe(true);
    expect(out.source).toBe('extra');
    expect(mergeParsed(base, { ...upd, matchId: 'other' })).toBe(base);
    // an update parsed before more rounds were recorded is outdated
    expect(mergeParsed(base, { ...upd, rounds: upd.rounds.slice(0, 3) })).toBe(base);
  });

  it('keeps the further-along stats when updates arrive out of order', () => {
    const full = createMockMatchDetail(lib[0].matchId)!;
    const total = full.rounds.length;
    const partial = { ...full, statsRounds: { parsed: 2, failed: 0, total } };
    expect(statsProgress(lib[0])).toBe(0);
    expect(statsProgress(partial)).toBe(2);
    expect(statsProgress(full)).toBe(total);
    // a late partial update does not replace complete stats
    const kept = mergeParsed(full, partial);
    expect(kept.stats).toBe(full.stats);
    expect(kept.statsRounds).toBeUndefined();
    // a complete update clears the partial flag
    const done = mergeParsed(partial, full);
    expect(done.stats).toBe(full.stats);
    expect(done.statsRounds).toBeUndefined();
  });

  it('narrows untyped event payloads', () => {
    expect(asMatchDetail(null)).toBeUndefined();
    expect(asMatchDetail({ matchId: 1 })).toBeUndefined();
    expect(asMatchDetail({ matchId: 'x', rounds: [] })).toBeUndefined();
    const d = createMockMatchDetail(lib[0].matchId);
    expect(asMatchDetail(d)).toBe(d);
  });
});

describe('recording-player perspective', () => {
  it('finds the recording player and the operators they played', () => {
    const m = byMap('villa');
    const idx = recordingPlayerIndex(m);
    expect(idx).toBe(0);
    const ops = operatorsPlayed(m);
    expect(ops).toHaveLength(1);
    expect(ops[0].key).toBe(m.players[0].operator.key);
    // Operator changes between rounds are listed once each, in play order.
    const swapped: MatchSummary = {
      ...m,
      rounds: m.rounds.map((r, i) => ({
        ...r,
        operators: r.operators.map((o, p) => (p === idx && i % 2 ? { key: 'ash', name: 'ASH' } : o)),
      })),
    };
    expect(operatorsPlayed(swapped).map((o) => o.key)).toEqual([m.players[0].operator.key, 'ash']);
  });

  it('orders the score as own–enemy', () => {
    const m = byMap('clubhouse');
    expect(perspectiveScore(m)).toEqual({ own: 0, score: [2, 4] });
    const rec = { ...m.recordingPlayer!, teamIndex: 1 as const };
    expect(perspectiveScore({ ...m, recordingPlayer: rec })).toEqual({ own: 1, score: [4, 2] });
  });

  it('describes each round: winner, side, reason icon', () => {
    const d = createMockMatchDetail(byMap('mock_house').matchId)!;
    const rounds = roundOutcomes(d);
    expect(rounds).toHaveLength(7);
    expect(rounds.map((r) => r.winnerTeam)).toEqual([0, 1, 0, 1, 1, 0, 0]);
    expect(rounds[0]).toMatchObject({ number: 1, side: 'attack', won: true, reason: 'defuse' });
    expect(rounds[0].reasonIcon).toBe('roundWin.objective');
    expect(rounds[1].reasonIcon).toBe('roundLoss.objective');
    expect(rounds[3].side).toBe('defense');
    expect(rounds[6].scoresAfter).toEqual([4, 3]);
  });

  it('maps win reasons to the in-game round history icons', () => {
    expect(reasonIconKey('elimination', true)).toBe('roundWin.elimination');
    expect(reasonIconKey('time', false)).toBe('roundLoss.time');
    expect(reasonIconKey('detonate', undefined)).toBe('roundWin.objective');
    expect(reasonIconKey('surrender', true)).toBeUndefined();
    expect(reasonIconKey(undefined, true)).toBeUndefined();
  });
});

describe('formatting and glyphs', () => {
  it('formats durations', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(75.4)).toBe('1:15');
    expect(formatDuration(3723)).toBe('1:02:03');
    expect(formatDuration(Number.NaN)).toBe('--:--');
    expect(formatDuration(undefined)).toBe('--:--');
  });

  it('labels modes without repeating parts', () => {
    expect(modeLabel(lib[0])).toBe('Ranked · Bomb');
    expect(modeLabel({ ...lib[0], playlist: 'bomb' })).toBe('bomb');
    expect(modeLabel({ ...lib[0], playlist: undefined, gameMode: undefined })).toBe('Unknown mode');
  });

  it('draws a deterministic floor plan inside the footprint', () => {
    const a = floorPlan('clubhouse');
    expect(floorPlan('clubhouse')).toEqual(a);
    expect(floorPlan('villa')).not.toEqual(a);
    expect(a.rooms.length).toBeGreaterThan(2);
    expect(a.sites).toHaveLength(2);
    const area = a.rooms.reduce((s, r) => s + r.w * r.h, 0);
    expect(area).toBe(a.outline.w * a.outline.h);
    for (const r of a.rooms) {
      expect(r.x).toBeGreaterThanOrEqual(a.outline.x);
      expect(r.x + r.w).toBeLessThanOrEqual(a.outline.x + a.outline.w);
    }
  });
});
