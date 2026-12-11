import { describe, expect, it } from 'vitest';
import {
  BUILD_SOURCES,
  buildForCode,
  buildForManifest,
  CATALOG_CHECKED,
  classifyCode,
  codesForManifest,
  compareSeasons,
  currentBuild,
  GAME_BUILDS,
  manifestsForCode,
  nextSeason,
  SEASONS,
  SIEGE_DEPOTS,
  STEAM_BUILDS,
  seasonAt,
  seasonOfCode,
  seasonOfVersion,
  steamBuildAt,
  steamBuildForManifest,
  steamBuildForReplay,
  steamHistoryGapAt,
  whyNoManifests,
} from './builds';

const Y11S3_3_HOTFIX = { '359551': '531256703915714247', '377237': '5625441307329154784' };
const LIVE = { '359551': '4626296325385318099', '377237': '3411406870158493012' };

describe('seasonOfVersion', () => {
  it.each([
    ['Y11S3_Alpha04', 'Y11S3'],
    ['Y8S1', 'Y8S1'],
    ['y8s4', 'Y8S4'],
    ['Y9S1Update3', 'Y9S1'],
    ['Y10S2_1', 'Y10S2'],
    ['Y10S2.1', 'Y10S2'],
    ['Y10S2_1_1', 'Y10S2'],
    ['  Y5S3 Patch 2 ', 'Y5S3'],
    ['Y05S3', 'Y5S3'],
    ['Year 8 Season 4', 'Y8S4'],
    ['Y8-S4', 'Y8S4'],
  ])('%s → %s', (v, s) => expect(seasonOfVersion(v)).toBe(s));

  it.each(['', 'Alpha04', '10030685', 'Y11S5', 'Y11S0', 'Y0S1', 'Y11S34', 'S3Y11', 'XY11S3'])(
    '%j → undefined',
    (v) => expect(seasonOfVersion(v)).toBeUndefined(),
  );
});

describe('seasons', () => {
  it('orders and steps seasons', () => {
    expect(compareSeasons('Y10S1', 'Y9S4')).toBeGreaterThan(0);
    expect(compareSeasons('Y11S3', 'Y11S3')).toBe(0);
    expect(compareSeasons('nope', 'Y1S1')).toBeLessThan(0);
    expect(nextSeason('Y8S4')).toBe('Y9S1');
    expect(nextSeason('Y11S3')).toBe('Y11S4');
    expect(nextSeason('x')).toBeUndefined();
  });

  it('SEASONS is ordered and seasonAt follows launch days', () => {
    for (let i = 1; i < SEASONS.length; i++) {
      expect(compareSeasons(SEASONS[i]!.id, SEASONS[i - 1]!.id)).toBeGreaterThan(0);
      expect(SEASONS[i]!.launch! > SEASONS[i - 1]!.launch!).toBe(true);
    }
    expect(seasonAt('2026-11-30T23:59:59Z')).toBe('Y11S3');
    expect(seasonAt('2026-12-01T00:00:00Z')).toBe('Y11S4');
    expect(seasonAt(Date.parse('2025-06-10T12:00:00Z'))).toBe('Y10S2');
    expect(seasonAt('2020-01-01')).toBeUndefined();
    expect(seasonAt('not a date')).toBeUndefined();
  });
});

describe('STEAM_BUILDS', () => {
  it('is ordered, unique and well-formed', () => {
    expect(STEAM_BUILDS.length).toBeGreaterThan(40);
    const ids = new Set<string>();
    for (let i = 0; i < STEAM_BUILDS.length; i++) {
      const b = STEAM_BUILDS[i]!;
      expect(b.manifests[SIEGE_DEPOTS.content]).toMatch(/^\d{1,20}$/);
      expect(ids.has(b.manifests[SIEGE_DEPOTS.content]!)).toBe(false);
      ids.add(b.manifests[SIEGE_DEPOTS.content]!);
      expect(Number.isNaN(Date.parse(b.from))).toBe(false);
      if (b.date) expect(b.date <= b.from).toBe(true); // created before it went public
      if (i > 0) expect(b.from > STEAM_BUILDS[i - 1]!.from).toBe(true);
      if (b.until) expect(b.until).toBe(STEAM_BUILDS[i + 1]!.from);
      if (b.verified) expect(b.sources).toContain(BUILD_SOURCES.depotDownloader);
      expect(b.sources.length).toBeGreaterThan(0);
    }
  });

  it('the live build is Y11S4 (public 2026-12-01), the one before it Y11S3', () => {
    const cur = currentBuild();
    expect(cur.manifests).toEqual(LIVE);
    expect(cur.from).toBe('2026-12-01T14:11:17Z');
    expect(cur.date).toBe('2026-11-25T22:52:33Z');
    expect(cur.season).toBe('Y11S4');
    expect(cur.until).toBeUndefined();
    expect(cur.codes).toEqual([10050079]); // Y11S4_Alpha05 replays, 2026-12-08
    expect(cur.files).toBe(483);
    expect(cur.bytes).toBe(52963963405);
    expect(CATALOG_CHECKED >= cur.from.slice(0, 10)).toBe(true);

    const prev = STEAM_BUILDS[STEAM_BUILDS.length - 2]!;
    expect(prev.manifests).toEqual(Y11S3_3_HOTFIX);
    expect(prev.season).toBe('Y11S3');
    expect(prev.until).toBe(cur.from);
    expect(prev.verified).toBe(true);
    expect(prev.date).toBe('2026-11-08T22:47:45Z');
    expect(prev.codes).toEqual([10030685, 10048442]);
  });

  it('labels season launches', () => {
    const launches = STEAM_BUILDS.filter((b) => b.patch?.endsWith('.0'));
    for (const b of launches) expect(b.patch!.replace(/\.0$/, '')).toBe(b.season);
    expect(launches.map((b) => b.patch)).toEqual(expect.arrayContaining(['Y10S2.0', 'Y11S3.0', 'Y11S4.0']));
  });

  it('finds builds by manifest of either depot', () => {
    expect(steamBuildForManifest('377237', '5625441307329154784')?.manifests).toEqual(Y11S3_3_HOTFIX);
    expect(steamBuildForManifest('359551', '1')).toBeUndefined();
  });
});

describe('steamBuildAt', () => {
  it('returns the build public at a time', () => {
    expect(steamBuildAt('2026-11-21T21:13:00Z')?.manifests).toEqual(Y11S3_3_HOTFIX);
    expect(steamBuildAt(1795714006049)?.manifests).toEqual(Y11S3_3_HOTFIX); // first 10048442 replay
    expect(steamBuildAt('2026-12-01T14:11:17Z')?.manifests).toEqual(LIVE);
    expect(steamBuildAt('2027-06-01T00:00:00Z')?.manifests).toEqual(LIVE);
    expect(steamBuildAt('2026-12-01T14:11:16Z')?.manifests).toEqual(Y11S3_3_HOTFIX);
  });

  it('is undefined before the history and inside gaps', () => {
    expect(steamBuildAt('2015-01-01T00:00:00Z')).toBeUndefined();
    expect(steamBuildAt('2026-06-15T00:00:00Z')).toBeUndefined(); // Y11S2 launch is not in the history
    expect(steamBuildAt('garbage')).toBeUndefined();
  });
});

describe('codes', () => {
  it('pairs both corpus codes with the Y11S3.3 hotfix build, not the live one', () => {
    for (const code of [10030685, 10048442]) {
      const b = buildForCode(code)!;
      expect(b.season).toBe('Y11S3');
      expect(b.versions).toEqual(['Y11S3_Alpha04']);
      expect(b.verified).toBe(true);
      expect(b.manifests).toEqual(Y11S3_3_HOTFIX);
      expect(manifestsForCode(code)).toEqual(Y11S3_3_HOTFIX);
      expect(b.public).toEqual({ from: '2026-11-12T14:13:21Z', until: '2026-12-01T14:11:17Z' });
      expect(b.date).toBe('2026-11-08T22:47:45Z');
    }
    expect(codesForManifest('359551', '531256703915714247')).toEqual([10030685, 10048442]);
    expect(buildForManifest('359551', '531256703915714247')?.code).toBe(10048442);
    expect(buildForManifest('359551', LIVE['359551'])?.code).toBe(10050079);
    expect(codesForManifest('359551', LIVE['359551'])).toEqual([10050079]);
  });

  it('GAME_BUILDS is newest first, unique, and every linked manifest is a known Steam build', () => {
    for (let i = 1; i < GAME_BUILDS.length; i++)
      expect(GAME_BUILDS[i]!.code).toBeLessThan(GAME_BUILDS[i - 1]!.code);
    for (const b of GAME_BUILDS) {
      expect(seasonOfVersion(b.season)).toBe(b.season);
      expect(b.sources?.length).toBeGreaterThan(0);
      const m = b.manifests[SIEGE_DEPOTS.content];
      if (m) {
        const s = steamBuildForManifest(SIEGE_DEPOTS.content, m)!;
        expect(s).toBeDefined();
        expect(s.codes).toContain(b.code);
        expect(s.season).toBe(b.season);
      }
      if (b.verified) expect(m).toBeDefined();
    }
  });

  it('manifestsForCode returns a copy', () => {
    const m = manifestsForCode(10030685)!;
    delete m['377237'];
    expect(manifestsForCode(10030685)).toEqual(Y11S3_3_HOTFIX);
  });

  it('links r6-dissect patch codes to the build of that patch day, unverified', () => {
    const y10s1 = buildForCode(8825661)!;
    expect(y10s1).toMatchObject({ season: 'Y10S1', label: 'Y10S1', seasonStart: true, verified: false });
    expect(y10s1.manifests).toEqual({ '359551': '8542711540144632540' });
    expect(steamBuildForManifest('359551', '8542711540144632540')).toMatchObject({
      patch: 'Y10S1.0',
      verified: true,
    });
    expect(steamBuildAt('2025-03-10T00:00:00Z')?.manifests['359551']).toBe('8542711540144632540');
    expect(steamBuildAt('2024-06-01T00:00:00Z')).toBeUndefined(); // gap after Y9S1
  });

  it('keeps r6-dissect season codes without manifests out of manifestsForCode', () => {
    expect(buildForCode(7408213)?.season).toBe('Y8S1');
    expect(buildForCode(7408213)?.seasonStart).toBe(true);
    expect(manifestsForCode(7408213)).toBeUndefined();
    expect(manifestsForCode(123)).toBeUndefined();
  });

  it('seasonOfCode', () => {
    expect(seasonOfCode(10030685)).toBe('Y11S3');
    expect(seasonOfCode(7500000)).toBe('Y8S1'); // between Y8S1 and the Y8S2 threshold
    expect(seasonOfCode(7380000)).toBe('Y7S4');
    expect(seasonOfCode(8250000)).toBe('Y9S1'); // after Y9S1Update3
    expect(seasonOfCode(7100000)).toBeUndefined(); // Y7S2 or Y7S3: no Y7S3 threshold
    expect(seasonOfCode(8950000)).toBeUndefined(); // Y10S1 or Y10S2.0
    expect(seasonOfCode(9500000)).toBeUndefined(); // between Y10S3_1 and Y11S3
    expect(seasonOfCode(10050000)).toBeUndefined(); // newer than the catalog
    expect(seasonOfCode(100)).toBeUndefined();
    expect(seasonOfCode(7500000.5)).toBeUndefined();
    expect(seasonOfCode(Number.NaN)).toBeUndefined();
  });

  it('classifyCode tells newer from unknown and older', () => {
    expect(classifyCode(10030685)).toMatchObject({ status: 'known', build: { code: 10030685 } });
    const newer = classifyCode(10100000);
    expect(newer.status).toBe('newer');
    if (newer.status === 'newer') {
      expect(newer.newestKnown.code).toBe(10050079);
      expect(newer.current.manifests).toEqual(LIVE);
    }
    expect(classifyCode(6000000)).toMatchObject({ status: 'older', oldestKnown: { code: 6884476 } });
    expect(classifyCode(10040000)).toMatchObject({
      status: 'unknown',
      before: { code: 10030685 },
      after: { code: 10048442 },
    });
    expect(classifyCode(undefined)).toEqual({ status: 'unknown' });
    expect(classifyCode(-5)).toEqual({ status: 'unknown' });
    expect(classifyCode(1.5)).toEqual({ status: 'unknown' });
  });
});

describe('steamBuildForReplay', () => {
  it('uses the paired code first', () => {
    const r = steamBuildForReplay({ code: 10048442, version: 'Y11S3_Alpha04', time: '2026-12-05T00:00:00Z' });
    expect(r).toMatchObject({ how: 'code', verified: true, build: { manifests: Y11S3_3_HOTFIX } });
  });

  it('falls back to the build public at the recording time', () => {
    const r = steamBuildForReplay({ code: 10049999, version: 'Y11S3_Alpha04', time: 1795714006049 });
    expect(r).toMatchObject({ how: 'time', verified: false, build: { manifests: Y11S3_3_HOTFIX } });
  });

  it('refuses a time-based build of another season', () => {
    const r = steamBuildForReplay({ code: 10049999, version: 'Y11S2_x', time: 1795714006049 });
    expect(r.how).toBe('none');
  });

  it('serves a newer code of the current season with the current build', () => {
    expect(steamBuildForReplay({ code: 10100000, version: 'Y11S4_Alpha01' })).toMatchObject({
      how: 'newer',
      build: { manifests: LIVE },
    });
    expect(steamBuildForReplay({ code: 10100000, version: 'Y12S1' }).how).toBe('none');
    expect(steamBuildForReplay({ code: 10100000 }).how).toBe('none');
    expect(steamBuildForReplay({}).how).toBe('none');
  });
});

// Unit 141: the corpus's older seasons (docs/units/141-old-builds.md).
const Y10S4_BUILD = { '359551': '8940650768731128085', '377237': '4803266074711338548' };
const Y11S1_BUILD = { '359551': '1467679724586919633' };

describe('old seasons of the corpus (unit 141)', () => {
  it('Y10S4 9429324 is the 2025-12-18 hotfix build, both depots, verified', () => {
    const b = buildForCode(9429324)!;
    expect(b).toMatchObject({ season: 'Y10S4', versions: ['Y10S4_01'], label: 'Y10S4.1', verified: true });
    expect(manifestsForCode(9429324)).toEqual(Y10S4_BUILD);
    expect(b.public).toEqual({ from: '2025-12-18T14:05:09Z', until: '2026-01-13T14:03:51Z' });
    expect(b.date).toBe('2025-12-15T19:52:07Z');
    expect(codesForManifest('359551', Y10S4_BUILD['359551'])).toEqual([9429324]);
    expect(buildForManifest('377237', Y10S4_BUILD['377237'])?.code).toBe(9429324);
    expect(steamBuildForManifest('359551', Y10S4_BUILD['359551'])).toMatchObject({
      files: 783,
      verified: true,
    });
    // first and last match (header starttime): inside the window, nowhere near its edges
    for (const t of ['2026-01-03T20:43:59Z', '2026-01-06T20:55:57Z'])
      expect(steamBuildAt(t)?.manifests).toEqual(Y10S4_BUILD);
    expect(steamBuildForReplay({ code: 9429324, version: 'Y10S4_01' })).toMatchObject({
      how: 'code',
      verified: true,
      build: { manifests: Y10S4_BUILD, season: 'Y10S4' },
    });
    expect(b.sources).toContain(BUILD_SOURCES.depotListings);
  });

  it('Y11S1 9636829 is the 2026-04-23 hotfix build, content depot only, verified', () => {
    const b = buildForCode(9636829)!;
    expect(b).toMatchObject({ season: 'Y11S1', versions: ['Y11S1_Alpha03'], verified: true });
    // the support depot's manifest of that window is unknown (SteamDB 377237 history gap); downloads need only 359551
    expect(manifestsForCode(9636829)).toEqual(Y11S1_BUILD);
    expect(b.notes).toMatch(/377237 \(support\) manifest of this window is unknown/);
    expect(b.public).toEqual({ from: '2026-04-23T13:04:15Z', until: '2026-05-05T13:04:10Z' });
    expect(steamBuildAt('2026-04-28T15:55:08Z')?.manifests).toEqual(Y11S1_BUILD);
    expect(steamBuildAt('2026-04-28T16:35:11Z')?.manifests).toEqual(Y11S1_BUILD);
    expect(steamBuildForManifest('359551', Y11S1_BUILD['359551'])).toMatchObject({
      files: 547,
      verified: true,
    });
    expect(steamBuildForReplay({ code: 9636829, version: 'Y11S1_Alpha03' })).toMatchObject({
      how: 'code',
      verified: true,
    });
  });

  it('Y9S3 8583286 and 8605680 have no manifests: recorded inside the 2024-03-12 … 2025-02-18 gap', () => {
    for (const code of [8583286, 8605680]) {
      const b = buildForCode(code)!;
      expect(b).toMatchObject({ season: 'Y9S3', versions: ['Y9S3'], verified: false, manifests: {} });
      expect(b.public).toBeUndefined();
      expect(manifestsForCode(code)).toBeUndefined();
      expect(seasonOfCode(code)).toBe('Y9S3');
      expect(steamBuildAt(`${b.seen![0]}T22:00:00Z`)).toBeUndefined();
      expect(steamBuildForReplay({ code, version: 'Y9S3', time: `${b.seen![0]}T22:00:00Z` }).how).toBe(
        'none',
      );
      const why = whyNoManifests(code)!;
      expect(why).toContain(`build ${code} (Y9S3) was recorded ${b.seen![0]}`);
      expect(why).toContain('no public manifest known from 2024-03-12 to 2025-02-18');
      expect(why).toMatch(/cannot be downloaded$/);
    }
    expect(buildForCode(8605680)?.seen).toEqual(['2024-11-14', '2024-11-27']); // UTC, not folder (local) dates
    expect(whyNoManifests(8583286)).toContain('was recorded 2024-11-06,');
    expect(classifyCode(8590000)).toMatchObject({
      status: 'unknown',
      before: { code: 8583286 },
      after: { code: 8605680 },
    });
    expect(seasonOfCode(8590000)).toBe('Y9S3');
  });

  it('10050079 is decoded with the Y11S4 profile (note)', () => {
    expect(buildForCode(10050079)?.notes).toContain('Y11S4 profile');
    expect(buildForCode(10050079)?.notes).not.toContain('Y11S3 profile');
  });
});

describe('whyNoManifests', () => {
  it('is undefined when the catalog has the manifests', () => {
    for (const code of [10050079, 10048442, 10030685, 9636829, 9429324, 8825661])
      expect(whyNoManifests(code)).toBeUndefined();
  });

  it('tells a gap, the time before the history, r6-dissect-only, newer, older and unknown apart', () => {
    // r6-dissect season codes: the launch day decides (Y9S4 launched 2024-12-04, inside the gap)
    // r6-dissect patch codes: any gap overlapping their season (Y9S1Update3 ran after the 2024-03-12 build)
    expect(whyNoManifests(8211379)).toMatch(
      /^build 8211379 \(Y9S1\) ran in Y9S1, when .* from 2024-03-12 to 2025-02-18/,
    );
    // an unknown code between the two Y9S3 builds ran in the same gap
    expect(whyNoManifests(8590000)).toMatch(
      /^build 8590000 \(Y9S3\) is not in this app's build catalog; it lies between builds 8583286 and 8605680, which ran when .* from 2024-03-12 to 2025-02-18\), so its game files cannot be downloaded$/,
    );
    expect(whyNoManifests(8673114)).toMatch(
      /^build 8673114 \(Y9S4\) ran in Y9S4, when .* from 2024-03-12 to 2025-02-18/,
    );
    expect(whyNoManifests(7601998)).toMatch(
      /^build 7601998 \(Y8S2\) ran in Y8S2, before .* \(it starts 2023-09-26\)/,
    );
    expect(whyNoManifests(9158643)).toMatch(/^build 9158643 \(Y10S2\) is known only from r6-dissect/);
    expect(whyNoManifests(7408213)).toMatch(/^build 7408213 \(Y8S1\) is known only from r6-dissect/); // no launch day
    expect(whyNoManifests(10100000)).toMatch(
      /newer than this app's build catalog \(newest known 10050079, checked/,
    );
    expect(whyNoManifests(6000000)).toMatch(/older than every build this app knows \(oldest 6884476, Y7S1\)/);
    expect(whyNoManifests(10040000)).toBe(
      "build 10040000 (Y11S3) is not in this app's build catalog, so its depot manifests are not known",
    );
    expect(whyNoManifests(9500000)).toBe(
      "build 9500000 is not in this app's build catalog, so its depot manifests are not known",
    );
    expect(whyNoManifests(-1)).toMatch(/not in this app's build catalog/);
  });
});

describe('steamHistoryGapAt', () => {
  it('finds the gaps of the known history', () => {
    expect(steamHistoryGapAt('2024-11-15T00:00:00Z')).toEqual({
      from: '2024-03-12T14:43:39Z',
      until: '2025-02-18T14:04:30Z',
    });
    expect(steamHistoryGapAt('2026-06-15T00:00:00Z')).toEqual({
      from: '2026-05-05T13:04:10Z',
      until: '2026-07-02T13:04:54Z',
    });
    expect(steamHistoryGapAt('2020-01-01T00:00:00Z')).toEqual({ until: '2023-09-26T14:14:45Z' });
    expect(steamHistoryGapAt('2026-01-05T00:00:00Z')).toBeUndefined();
    expect(steamHistoryGapAt('2027-01-01T00:00:00Z')).toBeUndefined(); // after the last build: current
    expect(steamHistoryGapAt('nope')).toBeUndefined();
  });
});
