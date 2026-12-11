import { describe, expect, it } from 'vitest';
import { cleanReason, formatBadges, formatLevel, matchFormatNotice, seasonLabel } from './replayFormat';

describe('replay format (unit 139)', () => {
  it('levels: full, unverified (full with a reason), legacy, unsupported', () => {
    expect(formatLevel(undefined)).toBe('full');
    expect(formatLevel({})).toBe('full');
    expect(formatLevel({ format: 'full' })).toBe('full');
    expect(formatLevel({ format: 'full', formatReason: 'build 1 was not verified' })).toBe('unverified');
    expect(formatLevel({ formatReason: 'build 1 was not verified' })).toBe('unverified'); // no format = full
    expect(formatLevel({ format: 'full', formatReason: 'read past end' })).toBe('damaged');
    expect(formatLevel({ format: 'legacy', formatReason: 'x' })).toBe('legacy');
    expect(formatLevel({ format: 'unsupported' })).toBe('unsupported');
  });

  it('season from the summary, else from the version string', () => {
    expect(seasonLabel({ season: 'Y10S4', version: 'Y11S3_Alpha04' })).toBe('Y10S4');
    expect(seasonLabel({ version: 'Y11S3_Alpha04' })).toBe('Y11S3');
    expect(seasonLabel({ version: 'Y9S3_Fake' })).toBe('Y9S3');
    expect(seasonLabel({ version: '' })).toBeUndefined();
    expect(seasonLabel({ version: 'build-123' })).toBeUndefined();
  });

  it('badges: the season chip, plus one for anything but a verified full format', () => {
    expect(formatBadges({ season: 'Y11S3', version: 'Y11S3_Alpha04', format: 'full' })).toEqual([
      { key: 'season', label: 'Y11S3', tone: 'slate', title: 'Y11S3_Alpha04' },
    ]);
    expect(formatBadges({ version: '' })).toEqual([]);
    const legacy = formatBadges({ season: 'Y9S3', format: 'legacy', formatReason: 'Y9S3 predates' });
    expect(legacy.map((b) => [b.key, b.label, b.tone])).toEqual([
      ['season', 'Y9S3', 'slate'],
      ['format-legacy', 'Partial', 'yellow'],
    ]);
    expect(legacy[1].title).toMatch(/kill feed/);
    expect(legacy[1].title).toMatch(/no player positions/);
    expect(legacy[1].title).toMatch(/Y9S3 predates/);
    expect(formatBadges({ format: 'unsupported' }).map((b) => b.key)).toEqual(['format-unsupported']);
    expect(formatBadges({ format: 'full', formatReason: 'not verified' }).map((b) => b.tone)).toEqual([
      'info',
    ]);
  });

  it('match notice: none for a verified full format, else what plays and what is missing', () => {
    expect(matchFormatNotice({ format: 'full', season: 'Y11S3' })).toBeNull();
    expect(matchFormatNotice({})).toBeNull();
    const legacy = matchFormatNotice({ format: 'legacy', season: 'Y9S3', formatReason: 'why' });
    expect(legacy?.level).toBe('legacy');
    expect(legacy?.body).toMatch(/^This Y9S3 replay/);
    expect(legacy?.body).toMatch(/kill feed, plant \/ defuse, round clock, winner/);
    expect(legacy?.body).toMatch(/player positions, weapons, devices, health, destruction/);
    expect(legacy?.reason).toBe('why');
    expect(matchFormatNotice({ format: 'unsupported' })?.body).toMatch(/^This replay .* will not open/);
    const unv = matchFormatNotice({
      format: 'full',
      formatReason: 'build 9 was not verified',
      version: 'Y11S2_x',
    });
    expect(unv?.level).toBe('unverified');
    expect(unv?.title).toMatch(/unverified/i);
    expect(unv?.body).toMatch(/Y11S2/);
  });
});

describe('summary failures and paths (unit 139 review)', () => {
  it('a full format with a non-"verified" reason is a damaged match, not an unverified build', () => {
    const m = {
      format: 'full' as const,
      season: 'Y11S3',
      formatReason: '1 of 5 round(s) unreadable: read past end',
    };
    expect(formatLevel(m)).toBe('damaged');
    expect(formatBadges(m).map((b) => [b.key, b.label])).toEqual([
      ['season', 'Y11S3'],
      ['format-damaged', 'Read errors'],
    ]);
    const n = matchFormatNotice(m);
    expect(n?.title).toMatch(/could not be read/);
    expect(n?.body).not.toMatch(/build/);
    // every reason rec-parser's formatSupport gives a full format names what was not verified
    for (const r of [
      'build 1 was not verified (verified: 2); decoded with the Y11S3 profile',
      'Y11S1 measured as the Y10S4 layout (not verified per build); decoded with the Y10S4 profile',
      'Y12S1 is newer than the verified Y11S4 layout; decoded with the Y11S4 profile (unverified)',
      'the header has no build code (verified: 1); decoded with the Y11S3 profile',
    ])
      expect(formatLevel({ format: 'full', formatReason: r })).toBe('unverified');
  });

  it('paths in a reason are cut to their file name', () => {
    expect(cleanReason(undefined)).toBeUndefined();
    expect(cleanReason('build 1 was not verified')).toBe('build 1 was not verified');
    expect(
      cleanReason(
        "ENOENT: no such file or directory, open 'C:\\Users\\some one\\Documents\\My Games\\R01.rec'",
      ),
    ).toBe("ENOENT: no such file or directory, open 'R01.rec'");
    // unquoted: the words after the file name stay, the folders (with spaces) go
    expect(cleanReason('C:\\Users\\some one\\R01.rec is incomplete')).toBe('R01.rec is incomplete');
    expect(cleanReason('share \\\\pc\\replays\\R04.rec')).toBe('share R04.rec');
    expect(cleanReason('read /home/someone/replays/Match-1/R02.rec failed')).toBe('read R02.rec failed');
    expect(cleanReason('at file:///C:/Users/someone/x/R03.rec, offset 4')).toBe('at R03.rec, offset 4');
    expect(cleanReason('plant / defuse and 1/2 rounds')).toBe('plant / defuse and 1/2 rounds');
    const n = matchFormatNotice({ format: 'unsupported', formatReason: 'bad header (D:\\me\\R01.rec)' });
    expect(n?.reason).toBe('bad header (R01.rec)');
    const b = formatBadges({ format: 'full', formatReason: 'fail at C:\\Users\\me\\R01.rec' });
    expect(b[0].title).not.toMatch(/Users|me\\/);
    expect(b[0].title).toMatch(/fail at R01\.rec$/);
  });
});
