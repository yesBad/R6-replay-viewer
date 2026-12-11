/**
 * R6_REAL=1 (unit 129): weapon and optic coverage through the app's own path (`buildAttachment` + validation).
 *   - always: the reference round's parts (Outback R02) and Glaz's EosHolo, plus every game-data operator's
 *     own weapons (the character export's input), on the default install (Y11S3);
 *   - R6_COVERAGE_PARTS=<parts.json> (from `bun run --cwd packages/rec-parser cli weapon-parts <MatchReplay>`):
 *     every replay weapon of the install's builds, slow. `R6_COVERAGE_CODES` picks the builds: codes separated by
 *     commas or spaces, or `all`; default the Y11S3 codes (`selectCoverageWeapons`, unit 141). For an older build
 *     (Y10S4 9429324, Y11S1 9636829) point R6_GAME_DIR and R6_FORGE_INDEX at a folder of that build (a depot
 *     download, unit 75) and its index: the parts must come from the forges of the build they were recorded on.
 *     Codes with no weapon in the file fail the test (legacy Y9S3 replays have no loadouts);
 *   - R6_GAME_DIR_Y11S4 + R6_FORGE_INDEX_Y11S4 (as in animation.real.test.ts): the same parts on Y11S4,
 *     whose Glaz EosHolo reticle is the new class-26 distance-field shader.
 * Outputs go to %TEMP%/r6-e2e/129; nothing is written to the game folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { OPERATORS } from '@r6/game-data';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { JobContext } from '../contracts';
import { type Forge, openForge } from '../core/forge';
import { type CoverageWeapon, checkOperatorWeapons, checkParts, selectCoverageWeapons } from './coverage';

const env = testEnv();

/** Outback R02 (unit 55), Glaz's OTs-03 and the Bearing 9 with their EosHolos (unit 129). */
const REFERENCE: CoverageWeapon[] = [
  {
    code: 0,
    slot: 2,
    weapon: 'R4-C',
    parts: {
      weapon: '445716566863',
      sight: '403332439097',
      barrel: '238373621081',
      underBarrel: '238373620242',
    },
    rounds: 1,
  },
  {
    code: 0,
    slot: 2,
    weapon: 'EosHolo',
    parts: { weapon: '445716566863', sight: '238373620560' },
    rounds: 1,
  },
  { code: 0, slot: 3, weapon: 'pistol', parts: { weapon: '309301426516' }, rounds: 1 },
  { code: 0, slot: 2, weapon: 'OTS-03', parts: { sight: '379128554145' }, rounds: 1 },
  { code: 0, slot: 2, weapon: 'BEARING 9', parts: { sight: '379793656710' }, rounds: 1 },
];

function jobCtx(forge: Forge, out: string): JobContext {
  return {
    forge,
    cacheDir: out,
    jobId: 'test',
    kind: 'attachments',
    force: true,
    textureTier: 2,
    progress: () => undefined,
    log: () => undefined,
  };
}

function operators() {
  return OPERATORS.filter((o) => o.heroNames?.length).map((o) => ({
    name: o.name,
    heroName: o.heroNames?.[0] as string,
  }));
}

describe.runIf(env.real && env.hasOodle && env.hasForgeIndex)(
  'weapon coverage (real game data, unit 129)',
  () => {
    let forge: Forge;
    const out = path.join(scratchDir('129'), 'real');
    beforeAll(async () => {
      forge = await openForge({ gameDir: env.gameDir, indexPath: env.forgeIndex, oodlePath: env.oodleDll });
    }, 300_000);
    afterAll(() => forge?.close());

    it('builds and validates the reference parts', async () => {
      const parts = await checkParts(jobCtx(forge, out), REFERENCE);
      const bad = [...parts.values()].filter((p) => p.verdict === 'fail');
      expect(bad.map((p) => `${p.key}: ${p.error}`)).toEqual([]);
      expect(parts.get('238373620242')?.verdict).toBe('empty'); // the REMOVE under-barrel
      expect(parts.get('379128554145')?.verdict).toBe('ok');
      expect(forge.reader.readErrors.count).toBe(0);
    }, 300_000);

    it("every game-data operator's own weapons decode (placeholders aside)", () => {
      const ops = checkOperatorWeapons(forge, operators());
      expect(ops.length).toBeGreaterThan(100);
      expect(
        ops.filter((o) => o.verdict === 'fail').map((o) => `${o.operator} ${o.slot}: ${o.error}`),
      ).toEqual([]);
    }, 300_000);

    const partsFile = process.env.R6_COVERAGE_PARTS;
    it.runIf(!!partsFile && fs.existsSync(partsFile))(
      'every replay weapon of the corpus (R6_COVERAGE_PARTS)',
      async () => {
        const doc = JSON.parse(fs.readFileSync(partsFile as string, 'utf8')) as { weapons: CoverageWeapon[] };
        const { codes, weapons } = selectCoverageWeapons(doc.weapons, process.env.R6_COVERAGE_CODES);
        console.log(
          `[129] coverage: ${weapons.length} weapons of builds ${codes === 'all' ? 'all' : codes.join(',')}`,
        );
        const parts = await checkParts(jobCtx(forge, path.join(out, 'corpus')), weapons, { skins: true });
        const bad = [...parts.values()].filter((p) => p.verdict === 'fail');
        expect(bad.map((p) => `${p.key}: ${p.error}`)).toEqual([]);
      },
      7_200_000,
    );
  },
);

const y11s4 = { dir: process.env.R6_GAME_DIR_Y11S4, index: process.env.R6_FORGE_INDEX_Y11S4 };
describe.skipIf(!env.real || !env.hasOodle || !y11s4.dir || !y11s4.index || !fs.existsSync(y11s4.index))(
  'weapon coverage on Y11S4 (real install, unit 129)',
  () => {
    let forge: Forge;
    const out = path.join(scratchDir('129'), 'y11s4');
    beforeAll(async () => {
      forge = await openForge({
        gameDir: y11s4.dir as string,
        indexPath: y11s4.index,
        oodlePath: env.oodleDll,
        refresh: false,
      });
    }, 300_000);
    afterAll(() => forge?.close());

    it('builds and validates the reference parts; the class-26 reticle has its mask', async () => {
      const parts = await checkParts(jobCtx(forge, out), REFERENCE);
      const bad = [...parts.values()].filter((p) => p.verdict === 'fail');
      expect(bad.map((p) => `${p.key}: ${p.error}`)).toEqual([]);
      const glaz = JSON.parse(
        fs.readFileSync(path.join(out, 'attachments', '379128554145', 'manifest.json'), 'utf8'),
      );
      expect(glaz.sight.reticles).toHaveLength(1);
      expect(glaz.sight.reticles[0].textureUrl).toMatch(/reticle_410419909526\.png$/);
      // the Bearing 9's EosHolo keeps its class-25 reticle and gains a coincident class-26 one
      const bearing = JSON.parse(
        fs.readFileSync(path.join(out, 'attachments', '379793656710', 'manifest.json'), 'utf8'),
      );
      expect(
        bearing.sight.reticles.map((r: { textureUrl: string }) => r.textureUrl.split('/').pop()),
      ).toEqual(['reticle_285665011321.png', 'reticle_410419909526.png']);
    }, 300_000);
  },
);
