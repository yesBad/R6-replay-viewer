import { createMockRound, type ReplayBuildNeed } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { diagnosticsQuery, olderLayoutFailure, replayBuildHint, replayBuildName } from './mapFailure';

const need = (o: Partial<ReplayBuildNeed>): ReplayBuildNeed => ({
  version: 'Y11S3_Alpha04',
  available: false,
  ...o,
});

describe('map failure words (unit 108)', () => {
  it('names the replay build', () => {
    expect(replayBuildName({ version: 'Y11S3_Alpha04', season: 'Y11S3', code: 10030685 })).toBe(
      'Y11S3 (build 10030685)',
    );
    expect(replayBuildName({ version: 'Y11S3_Alpha04' })).toBe('Y11S3_Alpha04');
    expect(replayBuildName({ version: '', code: 5 })).toBe('build 5');
    expect(replayBuildName({ version: '' })).toBe('an unknown build');
  });

  it("says how to get the replay's own map files when another build served the round", () => {
    expect(replayBuildHint(undefined)).toBeUndefined();
    expect(replayBuildHint(need({ available: true, buildKey: 'live' }))).toBeUndefined();
    const b = { season: 'Y11S3' as const, code: 10030685 };
    expect(
      replayBuildHint(need({ ...b, missing: 'login', reason: 'weaker match: the install is Y11S4' })),
    ).toBe(
      'This replay is Y11S3 (build 10030685): the install is Y11S4. Sign in under Settings › Game files to download its map files.',
    );
    expect(replayBuildHint(need({ ...b, missing: 'map' }))).toBe(
      'This replay is Y11S3 (build 10030685). Download its map files in Settings › Game files.',
    );
    expect(replayBuildHint(need({ ...b, missing: 'build', jobId: 'j1' }))).toMatch(
      /Its map files are downloading \(Settings › Game files\); open the round again when they are done\.$/,
    );
    expect(replayBuildHint(need({ ...b, missing: 'tool' }))).toMatch(
      /Game downloads are unavailable right now/,
    );
    expect(replayBuildHint(need({ ...b, missing: 'manifest' }))).toMatch(
      /Its game files cannot be downloaded yet\.$/,
    );
  });

  it('the diagnostics query carries ids and the build, never players', () => {
    const round = createMockRound(1);
    round.header.version = 'Y11S3_Alpha04';
    round.header.code = 10030685;
    round.build = need({ available: true, buildKey: 'y11s3-10030685' });
    const q = diagnosticsQuery(round, '1');
    expect(q).toEqual({
      worldId: round.header.worldId,
      version: 'Y11S3_Alpha04',
      code: 10030685,
      buildKey: 'y11s3-10030685',
    });
    expect(JSON.stringify(q)).not.toMatch(/player|name/i);
    round.build = need({ missing: 'login' });
    round.header.worldId = '0';
    expect(diagnosticsQuery(round, '407193663917')).toEqual({
      worldId: '407193663917',
      version: 'Y11S3_Alpha04',
      code: 10030685,
    });
    expect(diagnosticsQuery(undefined, undefined)).toEqual({});
  });
});

describe('older map layout (unit 140)', () => {
  const coast = '42090092951'; // Y10S4 Coastline
  const y10 = { version: 'Y10S4_01', season: 'Y10S4' as const, code: 9429324 };

  it('is only for older Worlds of known maps', () => {
    expect(olderLayoutFailure('436375283234', need(y10))).toBeUndefined(); // current Coastline
    expect(olderLayoutFailure('1', need(y10))).toBeUndefined();
    expect(olderLayoutFailure(undefined, need(y10))).toBeUndefined();
  });

  it('names the map and the season, and offers the download with the replay build', () => {
    const f = olderLayoutFailure(coast, need({ ...y10, missing: 'build' }));
    expect(f?.title).toBe('Older map layout');
    expect(f?.message).toBe(
      "This round was played on the Y10S4 layout of Coastline. The game files on this PC only have Coastline's current layout.",
    );
    expect(f?.hint).toBe(
      'This replay is Y10S4 (build 9429324). Download its Y10S4 map files to see the map it was played on.',
    );
    expect(f?.download).toEqual({
      label: 'Download Y10S4 map files',
      login: false,
      requests: [
        { code: 9429324, season: 'Y10S4', scope: 'core' },
        { code: 9429324, season: 'Y10S4', scope: 'map', worldId: coast },
      ],
    });
    expect(f?.currentLayout).toBe('Show current layout (geometry may differ)');
    // core already there: only the map
    expect(olderLayoutFailure(coast, need({ ...y10, missing: 'map' }))?.download?.requests).toEqual([
      { code: 9429324, season: 'Y10S4', scope: 'map', worldId: coast },
    ]);
    const login = olderLayoutFailure(coast, need({ ...y10, missing: 'login' }));
    expect(login?.download?.login).toBe(true);
    expect(login?.download?.label).toBe('Sign in and download Y10S4 map files');
  });

  it('says plainly when no download is known (Y9S3)', () => {
    const f = olderLayoutFailure(
      '837214085',
      need({ version: 'Y9S3', season: 'Y9S3', code: 8605680, missing: 'manifest' }),
    );
    expect(f?.message).toContain('the Y9S3 layout of Clubhouse');
    expect(f?.download).toBeUndefined();
    expect(f?.hint).toBe(
      "No download is known for Y9S3 (build 8605680): the app does not know where to get this build's game files, so Clubhouse's Y9S3 layout cannot be shown.",
    );
  });

  it('follows a running download, an unusable tool and a missing build need', () => {
    const dl = olderLayoutFailure(coast, need({ ...y10, missing: 'build', jobId: 'j1' }));
    expect(dl?.downloading).toBe(true);
    expect(dl?.download).toBeUndefined();
    expect(olderLayoutFailure(coast, need({ ...y10, missing: 'tool' }))?.hint).toContain(
      'Game downloads are unavailable',
    );
    // no build answer (mock, resolver failure): the season from the header
    const none = olderLayoutFailure(coast, undefined, { version: 'Y10S4_01', code: 9429324 });
    expect(none?.message).toContain('the Y10S4 layout of Coastline');
    expect(none?.download).toBeUndefined();
    // the replay's own build is here but the map still failed: no download, diagnostics
    const here = olderLayoutFailure(coast, need({ ...y10, available: true, buildKey: '9429324' }));
    expect(here?.download).toBeUndefined();
    expect(here?.hint).toContain(
      'Its own game files are on this PC, but Coastline could not be built from them',
    );
  });
});
