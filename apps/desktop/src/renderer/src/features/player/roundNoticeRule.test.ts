import { createMockRound, type RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { hasPositions, roundFormat, roundNotice } from './roundNoticeRule';

/** A mock round with no position samples (as a legacy parse returns it). */
function noTracks(diag: Partial<RoundData['diagnostics']> = {}): RoundData {
  const r = createMockRound(1);
  return { ...r, tracks: [], diagnostics: { ...r.diagnostics, ...diag } };
}

describe('player round notice (unit 139)', () => {
  it('no notice while players have positions', () => {
    const r = createMockRound(1);
    expect(hasPositions(r)).toBe(true);
    expect(roundNotice(r)).toBeNull();
    expect(
      roundNotice({ ...r, diagnostics: { ...r.diagnostics, format: 'full', formatReason: 'x' } }),
    ).toBeNull();
  });

  it('empty tracks count as no positions', () => {
    const r = createMockRound(1);
    const empty = r.tracks.map((t) => ({ ...t, t: new Float32Array(0), pos: new Float32Array(0) }));
    expect(hasPositions({ tracks: empty })).toBe(false);
    expect(hasPositions({ tracks: [] })).toBe(false);
  });

  it('legacy round: says what is missing and that the feed and timeline still work', () => {
    const n = roundNotice(noTracks({ format: 'legacy', formatReason: 'Y9S3 predates the Y11S3 layout' }));
    expect(n?.level).toBe('legacy');
    expect(n?.body).toMatch(/^This Y11S3 replay/); // mock header version
    expect(n?.body).toMatch(/player positions, weapons, devices, health, destruction/);
    expect(n?.body).toMatch(/kill feed, timeline markers, scoreboard and round clock still work/);
    expect(n?.reason).toBe('Y9S3 predates the Y11S3 layout');
  });

  it("falls back to the match's format when the round has none", () => {
    const r = noTracks();
    expect(roundFormat(r, { format: 'legacy', formatReason: 'm' })).toEqual({
      format: 'legacy',
      formatReason: 'm',
    });
    expect(roundNotice(r, { format: 'legacy' })?.level).toBe('legacy');
    // the round's own format wins
    expect(roundNotice(noTracks({ format: 'full' }), { format: 'legacy' })?.level).toBe('empty');
  });

  it('header-only truncated file, unsupported, unverified and plain empty rounds', () => {
    const cut = roundNotice(
      noTracks({
        truncated: { size: 10, at: 5, section: 'frame table', frameData: 'none', reason: 'file ends' },
      }),
    );
    expect(cut?.level).toBe('truncated');
    expect(cut?.reason).toBe('file ends');
    expect(roundNotice(noTracks({ format: 'unsupported' }))?.level).toBe('unsupported');
    const unv = roundNotice(noTracks({ format: 'full', formatReason: 'build 1 not verified' }));
    expect(unv?.level).toBe('unverified');
    expect(unv?.reason).toBe('build 1 not verified');
    expect(roundNotice(noTracks())?.level).toBe('empty');
  });
});

describe('player round notice reasons', () => {
  it('cuts paths out of the reason', () => {
    const n = roundNotice(
      noTracks({
        truncated: {
          size: 1,
          at: 0,
          section: 'frame table',
          frameData: 'none',
          reason: 'C:\\Users\\me\\R01.rec ends',
        },
      }),
    );
    expect(n?.reason).toBe('R01.rec ends');
  });
});
