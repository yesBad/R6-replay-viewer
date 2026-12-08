/**
 * Real replays (R6_REAL=1, no game needed): the 35 matches of MatchReplay/ through LibraryService with the real
 * header summariser and parser, and build resolution for codes 10030685 / 10048442 with no install (this machine)
 * and with a fake Steam install of the Y11S3.3 build (temp dir: appmanifest with content manifest 531256703915714247 + an empty
 * datapc64.forge). Evidence goes to %TEMP%/r6-e2e/76/real-replays.json. Counts and codes only, never player names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseRound, summarizeMatch } from '@r6/rec-parser';
import type { DepotStatus, InstallInfo, MatchSummary, ReplayBuildNeed } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBuildResolver } from '../install/builds';
import { discoverInstall } from '../install/discovery';
import { installIdentity } from '../install/identity';
import { LibraryService } from './service';
import { testDeps } from './testkit';

const env = testEnv();
const OLD = 10030685;
const LIVE = 10048442;
const TRUNCATED = 'Match-2026-11-30_21-40-24-4668';
/** What unit 75's depot stub reports on this branch: no tool installed yet, no Steam login. */
const stubDepotStatus = (): DepotStatus => ({
  tool: { state: 'missing' },
  login: { state: 'none' },
  builds: [],
  jobs: [],
});

/** A fake Steam library with Siege on the live content manifest (no game files, an empty datapc64.forge). */
export function makeFakeLiveInstall(base: string): string {
  const game = path.join(base, 'steamapps', 'common', "Tom Clancy's Rainbow Six Siege");
  fs.mkdirSync(game, { recursive: true });
  fs.writeFileSync(path.join(game, 'datapc64.forge'), '');
  fs.writeFileSync(
    path.join(base, 'steamapps', 'appmanifest_359550.acf'),
    [
      '"AppState"',
      '{',
      '\t"appid"\t\t"359550"',
      '\t"name"\t\t"Tom Clancy\'s Rainbow Six Siege"',
      '\t"installdir"\t\t"Tom Clancy\'s Rainbow Six Siege"',
      '\t"LastUpdated"\t\t"1764111153"',
      '\t"InstalledDepots"',
      '\t{',
      '\t\t"359551" { "manifest" "531256703915714247" "size" "52714908113" }',
      '\t\t"377237" { "manifest" "3411406870158493012" "size" "5700000" }',
      '\t}',
      '}',
    ].join('\n'),
  );
  return game;
}

describe.skipIf(!env.realReplays)('real MatchReplay: seasons, codes and builds (R6_REAL=1)', () => {
  let base: string;
  let lib: LibraryService;
  let list: MatchSummary[];
  const evidence: Record<string, unknown> = {};

  beforeAll(async () => {
    base = scratchDir(`76/real-${process.pid}`);
    fs.rmSync(base, { recursive: true, force: true });
    const d = testDeps({
      replayDir: env.replayDir,
      archiveDir: path.join(base, 'archive'),
      dataCache: path.join(base, 'cache'),
      extra: {
        summarize: (folder, source) => summarizeMatch(folder, source),
        parse: (file) => parseRound(file),
        detectInstall: async () => ({ exists: false, replayDir: env.replayDir }),
        resolveBuild: async (q) =>
          (
            await createBuildResolver({
              detect: async () => ({ exists: false }),
              depotBuilds: () => [],
              depotStatus: stubDepotStatus,
            }).resolve(q)
          ).need,
      },
    });
    lib = new LibraryService(d);
    list = await lib.list();
  }, 120_000);

  afterAll(async () => {
    await lib?.dispose();
    const out = path.join(scratchDir('76'), 'real-replays.json');
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2));
    console.log(`[76] evidence: ${out}`);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('lists all 35 matches with season and code, the truncated one included', () => {
    const folders = fs.readdirSync(env.replayDir).filter((f) => f.startsWith('Match-'));
    expect(list).toHaveLength(folders.length);
    const byCode: Record<string, number> = {};
    for (const m of list) {
      expect(m.season, m.matchId).toBe('Y11S3');
      expect(m.code, m.matchId).toBeGreaterThan(0);
      expect(m.format, m.matchId).toBe('full');
      byCode[String(m.code)] = (byCode[String(m.code)] ?? 0) + 1;
    }
    const truncated = list.find((m) => m.matchId === TRUNCATED);
    expect(truncated?.rounds).toHaveLength(5);
    evidence.matches = list.map((m) => ({
      matchId: m.matchId,
      version: m.version,
      season: m.season,
      code: m.code,
      format: m.format,
      rounds: m.rounds.length,
      map: m.mapName,
    }));
    evidence.byCode = byCode;
    console.log(`[76] ${list.length} matches by code: ${JSON.stringify(byCode)}`);
    if (folders.length === 35) expect(byCode).toEqual({ [OLD]: 23, [LIVE]: 12 });
  });

  it('resolves 10030685 and 10048442 with no install and with a fake live install', async () => {
    const worldOf = (code: number) => list.find((m) => m.code === code)?.worldId;
    const noDepot = { depotBuilds: () => [], depotStatus: stubDepotStatus };
    const results: Record<string, ReplayBuildNeed> = {};

    const none = createBuildResolver({ detect: async () => ({ exists: false }), ...noDepot });
    for (const code of [OLD, LIVE])
      results[`none:${code}`] = (
        await none.resolve({ version: 'Y11S3_Alpha04', code, worldId: worldOf(code) })
      ).need;
    // both codes are the Y11S3.3 Steam build (unit 73's catalog): downloadable after a Steam login
    expect(results[`none:${OLD}`]).toMatchObject({ available: false, missing: 'login' });
    expect(results[`none:${LIVE}`]).toMatchObject({ available: false, missing: 'login' });

    // The fake install goes through the real discovery (R6_GAME_DIR → appmanifest next to it) and identity.
    const game = makeFakeLiveInstall(path.join(base, 'fakeLib'));
    const r = await discoverInstall({ envDir: game, defaultDir: path.join(base, 'nope'), steamRoots: [] });
    const id = installIdentity({ manifests: r.manifests, lastUpdated: r.lastUpdated });
    const info: InstallInfo = { ...r.info, manifests: r.manifests, code: id.code, season: id.season };
    expect(info).toMatchObject({ exists: true, source: 'env', code: LIVE, season: 'Y11S3' });
    const live = createBuildResolver({ detect: async () => info, identity: async () => id, ...noDepot });
    for (const code of [OLD, LIVE])
      results[`live:${code}`] = (
        await live.resolve({ version: 'Y11S3_Alpha04', code, worldId: worldOf(code) })
      ).need;
    expect(results[`live:${LIVE}`]).toMatchObject({ available: true, buildKey: 'live' });
    // the install's content manifest serves both codes
    expect(results[`live:${OLD}`]).toMatchObject({ available: true, buildKey: 'live' });
    evidence.resolve = results;
    evidence.fakeInstall = { manifests: r.manifests, identity: id, builds: await live.list() };
    for (const [k, v] of Object.entries(results))
      console.log(
        `[76] resolve ${k}: ${v.available ? `available (${v.buildKey})` : `missing ${v.missing}`}: ${v.reason}`,
      );
  });

  it('the truncated match is listed and every round opens; damaged frame streams are reported', async () => {
    const rounds: Record<string, string> = {};
    for (let i = 0; i < 5; i++) {
      try {
        const rd = await lib.getRound({ matchId: TRUNCATED, roundIndex: i });
        const bad =
          rd.diagnostics.warnings.find((w) => /frame stream unreadable|truncated/i.test(w)) ??
          (rd.diagnostics.truncated ? `truncated ${JSON.stringify(rd.diagnostics.truncated)}` : undefined);
        rounds[`R0${i + 1}`] =
          `ok: ${rd.players.length} players, ${rd.duration.toFixed(0)} s, build ${rd.build?.available ? rd.build.buildKey : `missing ${rd.build?.missing}`}${bad ? `; ${bad}` : ''}`;
      } catch (e) {
        rounds[`R0${i + 1}`] = `error: ${(e as Error).message}`;
      }
    }
    evidence.truncated = rounds;
    console.log(`[76] ${TRUNCATED}: ${JSON.stringify(rounds, null, 1)}`);
    for (const k of ['R01', 'R02', 'R03', 'R04', 'R05']) expect(rounds[k]).toMatch(/^ok: 10 players/);
    // R05 (744,376 B) and R02 (696,939 B) end mid-frame-stream: the parser keeps what it holds and marks the
    // round truncated (unit 78: RoundData.diagnostics.truncated)
    expect(rounds.R05).toMatch(/truncated|frame stream unreadable/i);
  }, 300_000);

  it('a 10030685 round carries RoundData.build (no install, no login: a Steam login is needed)', async () => {
    const m = list.find((x) => x.code === OLD);
    if (!m) throw new Error('no 10030685 match');
    const rd = await lib.getRound({ matchId: m.matchId, roundIndex: 0 });
    evidence.oldRound = { matchId: m.matchId, build: rd.build };
    expect(rd.build).toMatchObject({ code: OLD, season: 'Y11S3', available: false });
    expect(['login', 'tool', 'build']).toContain(rd.build?.missing);
  }, 120_000);
});
