import { createMockRound, type ReplayBuildNeed } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { diagnosticsQuery, replayBuildHint, replayBuildName } from './mapFailure';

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
