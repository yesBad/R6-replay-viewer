import type { DepotStatus, GameBuild, InstallInfo } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { buildCovers, createBuildResolver, LIVE_BUILD_KEY, liveBuild } from './builds';
import { type InstallIdentity, installIdentity } from './identity';

// Both corpus codes are the Y11S3.3 Steam build (content manifest 531256703915714247, unit 73); the live
// Steam build 4626296325385318099 is Y11S4 with no replay code yet.
const OLD = 10030685;
const LIVE = 10048442; // the newer corpus code ("LIVE" = the install's code in these tests)
const Y11S3_CONTENT = '531256703915714247';
const Y11S4_CONTENT = '4626296325385318099';
const UNKNOWN = 10000001; // a code the catalog does not know
const V = 'Y11S3_Alpha04';
const WORLD = '123456';

const install = (o: Partial<InstallInfo> = {}): InstallInfo => ({
  exists: true,
  gameDir: 'C:\\Games\\Siege',
  source: 'steam',
  ...o,
});

function status(o: Partial<DepotStatus> = {}): DepotStatus {
  return {
    tool: { state: 'ready' },
    login: { state: 'remembered', username: '<user>' },
    builds: [],
    jobs: [],
    ...o,
  };
}

function resolver(o: {
  info?: InstallInfo;
  builds?: GameBuild[];
  st?: DepotStatus;
  identity?: InstallIdentity;
}) {
  return createBuildResolver({
    detect: async () => o.info ?? { exists: false },
    identity: async () => o.identity,
    depotBuilds: () => o.builds ?? [],
    depotStatus: () => o.st,
  });
}

const dlBuild = (code: number, scopes: string[]): GameBuild => ({
  key: String(code),
  codes: [code],
  label: `Y11S3 · ${code} (downloaded)`,
  source: 'depot',
  gameDir: `C:\\builds\\${code}`,
  complete: true,
  scopes,
});

describe('install identity', () => {
  it('uses the catalog by the content depot manifest', () => {
    expect(installIdentity({ manifests: { '359551': Y11S3_CONTENT } })).toEqual({
      code: LIVE,
      season: 'Y11S3',
      codeFrom: 'catalog',
    });
    expect(installIdentity({ manifests: { '359551': Y11S4_CONTENT } })).toEqual({
      code: 10050079,
      season: 'Y11S4',
      codeFrom: 'catalog',
    });
    // Known Steam build without a replay code: the season is exact, the code unknown (Y11S3.2).
    expect(installIdentity({ manifests: { '359551': '4418122303792612371' } })).toEqual({ season: 'Y11S3' });
  });

  it('falls back to the newest replay, unless the install was updated after it', () => {
    const newestReplay = { version: V, code: OLD, startTime: Date.UTC(2026, 10, 25, 22, 12) };
    expect(installIdentity({ newestReplay })).toEqual({ code: OLD, season: 'Y11S3', codeFrom: 'replay' });
    const unknownManifest = { '359551': '1' };
    const updatedAfter = Date.UTC(2026, 10, 25, 22, 52) / 1000;
    expect(installIdentity({ manifests: unknownManifest, lastUpdated: updatedAfter, newestReplay })).toEqual(
      {},
    );
    expect(
      installIdentity({ manifests: unknownManifest, lastUpdated: updatedAfter - 86_400, newestReplay }).code,
    ).toBe(OLD);
    expect(installIdentity({})).toEqual({});
  });
});

describe('build resolution', () => {
  it('the live install is a GameBuild with key live, its codes and manifests', () => {
    const b = liveBuild(
      install({ code: LIVE, season: 'Y11S3', manifests: { '359551': Y11S3_CONTENT }, buildId: '9' }),
    );
    expect(b).toMatchObject({
      key: LIVE_BUILD_KEY,
      source: 'steam',
      codes: [LIVE, OLD],
      season: 'Y11S3',
      buildId: '9',
      complete: true,
      manifests: { '359551': Y11S3_CONTENT },
    });
    expect(b?.label).toBe(`Steam install · Y11S3 · ${LIVE}`);
    expect(liveBuild({ exists: false })).toBeUndefined();
    expect(liveBuild(install({ source: 'env' }))?.source).toBe('env');
  });

  it('list(): local install first, then downloaded builds', async () => {
    const r = resolver({ info: install({ code: LIVE }), builds: [dlBuild(OLD, ['core'])] });
    expect((await r.list()).map((b) => b.key)).toEqual(['live', String(OLD)]);
    expect(await resolver({}).list()).toEqual([]);
  });

  it('no install: a catalogued code needs a login / download, an unknown one its manifests', async () => {
    const none = resolver({ st: status({ login: { state: 'none' } }) });
    let { need } = await none.resolve({ version: V, code: LIVE, worldId: WORLD });
    expect(need).toMatchObject({ available: false, missing: 'login', code: LIVE, season: 'Y11S3' });
    ({ need } = await none.resolve({ version: V, code: OLD, worldId: WORLD }));
    expect(need).toMatchObject({ available: false, missing: 'login', code: OLD });
    ({ need } = await none.resolve({ version: V, code: UNKNOWN, worldId: WORLD }));
    expect(need).toMatchObject({ available: false, missing: 'manifest', code: UNKNOWN });
    expect(need.reason).toContain('no game install found');

    ({ need } = await resolver({ st: status() }).resolve({ version: V, code: LIVE, worldId: WORLD }));
    expect(need).toMatchObject({ available: false, missing: 'build' });
    ({ need } = await resolver({ st: status({ tool: { state: 'error', error: 'sha mismatch' } }) }).resolve({
      version: V,
      code: LIVE,
    }));
    expect(need).toMatchObject({ missing: 'tool' });
    expect(need.reason).toContain('sha mismatch');
    ({ need } = await resolver({}).resolve({ version: V }));
    expect(need).toMatchObject({ missing: 'manifest' });
  });

  it('an install of the Y11S3.3 build serves both corpus codes; a Y11S4 install serves neither', async () => {
    const y11s3 = install({ code: LIVE, season: 'Y11S3', manifests: { '359551': Y11S3_CONTENT } });
    const r = resolver({ info: y11s3, identity: { codeFrom: 'catalog' } });
    const live = await r.resolve({ version: V, code: LIVE, worldId: WORLD });
    expect(live.build?.key).toBe('live');
    expect(live.need).toMatchObject({ available: true, buildKey: 'live', code: LIVE });
    const old = await r.resolve({ version: V, code: OLD, worldId: WORLD });
    expect(old.need).toMatchObject({ available: true, buildKey: 'live', code: OLD });
    expect(old.need.reason).toContain(`same files as ${LIVE}`);
    const unknown = await r.resolve({ version: V, code: UNKNOWN, worldId: WORLD });
    expect(unknown.need).toMatchObject({ available: false, missing: 'manifest' });
    expect(unknown.need.reason).toContain(`the game install is build ${LIVE}`);

    const y11s4 = install({ season: 'Y11S4', manifests: { '359551': Y11S4_CONTENT } });
    const r4 = resolver({ info: y11s4, st: status() });
    const res = await r4.resolve({ version: V, code: OLD, worldId: WORLD });
    expect(res.need).toMatchObject({ available: false, missing: 'build', code: OLD });
  });

  it('season match when a code is unknown on either side (weaker)', async () => {
    let r = resolver({ info: install({ season: 'Y11S3' }) });
    let res = await r.resolve({ version: V, code: OLD });
    expect(res.need).toMatchObject({ available: true, buildKey: 'live' });
    expect(res.need.reason).toMatch(/weaker match.*install/);
    expect((await r.resolve({ version: 'Y11S2_Foo', code: OLD })).need.available).toBe(false);

    r = resolver({ info: install({ season: 'Y11S3', code: LIVE }) });
    res = await r.resolve({ version: V });
    expect(res.need).toMatchObject({ available: true, buildKey: 'live' });
    expect(res.need.reason).toMatch(/weaker match.*replay/);
  });

  it('downloaded builds serve with core + the map (or all); core alone → missing map', async () => {
    expect(buildCovers(dlBuild(OLD, ['all']), WORLD)).toBe(true);
    expect(buildCovers(dlBuild(OLD, ['core', `map:${WORLD}`]), WORLD)).toBe(true);
    expect(buildCovers(dlBuild(OLD, [`map:${WORLD}`]), WORLD)).toBe(false);
    expect(buildCovers(dlBuild(OLD, ['core']), undefined)).toBe(true);

    let r = resolver({ builds: [dlBuild(LIVE, ['core', `map:${WORLD}`])], st: status() });
    let res = await r.resolve({ version: V, code: LIVE, worldId: WORLD });
    expect(res.need).toMatchObject({ available: true, buildKey: String(LIVE) });
    res = await r.resolve({ version: V, code: LIVE, worldId: '999' });
    expect(res.need).toMatchObject({ available: false, missing: 'map', buildKey: String(LIVE) });

    // Fallback rule: a matching local install wins over a downloaded copy.
    r = resolver({ info: install({ code: LIVE }), builds: [dlBuild(LIVE, ['all'])], st: status() });
    res = await r.resolve({ version: V, code: LIVE, worldId: WORLD });
    expect(res.need.buildKey).toBe('live');
  });

  // Unit 141: the corpus's older seasons. Y10S4 9429324 and Y11S1 9636829 are catalogued Steam builds; Y9S3 ran
  // inside a gap of the Steam history, so its manifests are unknown.
  it('old seasons: Y10S4 / Y11S1 need a download, Y9S3 a missing manifest with the reason', async () => {
    const none = resolver({ st: status({ login: { state: 'none' } }) });
    for (const [code, version, season] of [
      [9429324, 'Y10S4_01', 'Y10S4'],
      [9636829, 'Y11S1_Alpha03', 'Y11S1'],
    ] as const) {
      const { need } = await none.resolve({ version, code, worldId: WORLD });
      expect(need).toMatchObject({ available: false, missing: 'login', code, season });
      expect(need.reason).toContain(`downloading build ${code} needs a Steam login`);
      expect((await resolver({ st: status() }).resolve({ version, code })).need.missing).toBe('build');
    }
    for (const code of [8583286, 8605680]) {
      // even with the tool and a login: there is nothing to download
      const { need } = await resolver({ st: status() }).resolve({ version: 'Y9S3', code, worldId: WORLD });
      expect(need).toMatchObject({ available: false, missing: 'manifest', code, season: 'Y9S3' });
      expect(need.reason).toContain(`no game install found; build ${code} (Y9S3) was recorded 2024-11-`);
      expect(need.reason).toContain('no public manifest known from 2024-03-12 to 2025-02-18');
    }
    // an unknown code keeps a plain reason
    const { need } = await none.resolve({ version: V, code: UNKNOWN });
    expect(need.reason).toBe(
      "no game install found; build 10000001 is not in this app's build catalog, so its depot manifests are not known",
    );
  });

  it('old seasons: an install of the Y10S4 or Y11S1 build serves its code, not the other seasons', async () => {
    const cases = [
      { manifest: '8940650768731128085', code: 9429324, version: 'Y10S4_01', season: 'Y10S4' },
      { manifest: '1467679724586919633', code: 9636829, version: 'Y11S1_Alpha03', season: 'Y11S1' },
    ];
    for (const c of cases) {
      const id = installIdentity({ manifests: { '359551': c.manifest } });
      expect(id).toEqual({ code: c.code, season: c.season, codeFrom: 'catalog' });
      const r = resolver({
        info: install({ code: id.code, season: id.season, manifests: { '359551': c.manifest } }),
        identity: id,
        st: status(),
      });
      expect((await r.list())[0]).toMatchObject({ key: 'live', codes: [c.code], season: c.season });
      const own = await r.resolve({ version: c.version, code: c.code, worldId: WORLD });
      expect(own.need).toMatchObject({ available: true, buildKey: 'live', code: c.code });
      expect(own.need.reason).toBe(`the game install is build ${c.code}`);
      // the other old season and Y11S3 need their own build; Y9S3 cannot be had at all
      for (const other of cases.filter((x) => x !== c))
        expect((await r.resolve({ version: other.version, code: other.code })).need).toMatchObject({
          missing: 'build',
          reason: `the game install is build ${c.code}; build ${other.code} can be downloaded`,
        });
      expect((await r.resolve({ version: V, code: OLD })).need.missing).toBe('build');
      expect((await r.resolve({ version: 'Y9S3', code: 8605680 })).need).toMatchObject({
        missing: 'manifest',
      });
    }
  });

  it('a throwing depot service is treated as no downloads', async () => {
    const r = createBuildResolver({
      detect: async () => ({ exists: false }),
      depotBuilds: () => {
        throw new Error('not registered');
      },
      depotStatus: () => {
        throw new Error('not registered');
      },
    });
    expect(await r.list()).toEqual([]);
    expect((await r.resolve({ version: V, code: LIVE })).need).toMatchObject({ missing: 'tool' });
  });
});
