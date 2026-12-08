/**
 * Version dispatch (unit 78) on synthetic `.rec` files: full / legacy / unsupported routing of parseRound,
 * parseRoundCached, summarizeMatch, parseMatchFolder and `cli versions`, and truncated files. The legacy
 * parser (unit 79) is mocked: it claims `Y5`–`Y8` versions.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMockRound } from '@r6/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { formatVersionsReport, versionsReport } from '../cli/versions';
import { buildRec, fixtureRecords } from '../core/recFixture';
import { summarizeMatch } from '../core/summary';
import { UnsupportedReplayError } from '../core/version';
import { parseLegacyRound } from '../legacy';
import { parseMatchFolder, parseRound, parseRoundCached } from './index';

vi.mock('../legacy', () => ({
  isLegacyFormat: (h: { version: string }) => /^Y[5-8]S/.test(h.version),
  parseLegacyRound: vi.fn(async (_b: Uint8Array, o: { file?: string; roundIndex?: number }) => {
    const r = createMockRound(7);
    r.header.version = 'Y8S4_Legacy';
    r.file = o.file ?? '<memory>';
    return r;
  }),
}));

let root: string;
const folder = (name: string, files: Record<string, Uint8Array>) => {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, b] of Object.entries(files)) fs.writeFileSync(path.join(dir, `${name}-${f}.rec`), b);
  return dir;
};
const unfinished = () => {
  // header + frame table, then uninitialised memory where the locator count should be (as in the corpus)
  const { bytes, offsets } = buildRec({ records: fixtureRecords(20) });
  const b = bytes.slice(0, offsets.locators + 400);
  new DataView(b.buffer).setUint32(offsets.locators, 0x62a40060, true);
  return b;
};

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-78-'));
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('parseRound dispatch', () => {
  it('full: decodes with the Y11S3 profile and records it', async () => {
    const r = await parseRound(buildRec({ records: fixtureRecords(10) }).bytes);
    expect(r.diagnostics).toMatchObject({ profile: 'Y11S3', format: 'full' });
    expect(r.diagnostics.formatReason).toBeUndefined();
    expect(r.diagnostics.truncated).toBeUndefined();
    expect(r.diagnostics.decoders.container?.ok).toBe(true);
    expect(r.players).toHaveLength(2);
  });

  it('full, unverified: a newer season is decoded and says so', async () => {
    const r = await parseRound(buildRec({ version: 'Y12S1_Release', code: 12000000 }).bytes);
    expect(r.diagnostics).toMatchObject({ profile: 'Y11S4', format: 'full' });
    expect(r.diagnostics.formatReason).toMatch(/Y12S1 is newer than the verified Y11S4 layout/);
  });

  it('unsupported: throws UnsupportedReplayError with the version and season', async () => {
    const dir = folder('Match-2026-01-01_10-00-00-9', { R01: buildRec({ version: 'Y9S4_Update' }).bytes });
    const file = path.join(dir, 'Match-2026-01-01_10-00-00-9-R01.rec');
    const err = await parseRound(file).catch((e) => e);
    expect(err).toBeInstanceOf(UnsupportedReplayError);
    expect(err).toMatchObject({ version: 'Y9S4_Update', season: 'Y9S4', format: 'unsupported' });
    expect(err.message).toMatch(/^Match-2026-01-01_10-00-00-9-R01\.rec: Y9S4_Update .*predates Siege X/);
    await expect(parseRoundCached(file, { cache: path.join(root, 'cache') })).rejects.toBeInstanceOf(
      UnsupportedReplayError,
    );
    await expect(parseRound(buildRec({ magic: 'NOTAREC\0' }).bytes)).rejects.toThrow(/bad magic/);
    await expect(parseRound(buildRec({ containerVersion: 11, version: 'Y13S1' }).bytes)).rejects.toThrow(
      /container version 11 is not a known layout/,
    );
  });

  it('legacy: routed to parseLegacyRound, on the known container and on another one', async () => {
    vi.mocked(parseLegacyRound).mockClear();
    const a = await parseRound(buildRec({ version: 'Y8S4_Legacy' }).bytes, { roundIndex: 2 });
    expect(parseLegacyRound).toHaveBeenCalledTimes(1);
    expect(vi.mocked(parseLegacyRound).mock.calls[0][1]).toMatchObject({ roundIndex: 2 });
    expect(a.diagnostics).toMatchObject({ profile: 'legacy:Y8S4', format: 'legacy' });
    expect(a.diagnostics.formatReason).toMatch(/legacy parser/);
    const b = await parseRound(buildRec({ containerVersion: 5, version: 'Y5S1_Old' }).bytes);
    expect(b.diagnostics).toMatchObject({ profile: 'legacy:Y5S1', format: 'legacy' });
    expect(parseLegacyRound).toHaveBeenCalledTimes(2);
  });

  it('truncated: an unfinished file is a header-only round with the damage reported', async () => {
    const r = await parseRound(unfinished());
    expect(r.diagnostics.truncated).toMatchObject({ section: 'locator table', frameData: 'none' });
    expect(r.diagnostics.decoders.container).toMatchObject({ ok: false });
    expect(r.diagnostics.decoders.container?.note).toMatch(
      /unfinished file .*no frame data \(header-only round\)/,
    );
    expect(r.diagnostics.warnings.some((w) => w.startsWith('container: unfinished file'))).toBe(true);
    expect(r.diagnostics.profile).toBe('Y11S3');
    expect(r.duration).toBeCloseTo(4.9); // from the frame table
    expect(r.players).toHaveLength(2);
    expect(r.tracks.every((t) => t.t.length === 0)).toBe(true);
  });

  it('truncated: a cut frame stream keeps the records before the cut', async () => {
    const { bytes, offsets } = buildRec({ records: fixtureRecords(40), chunkSize: 64 });
    const r = await parseRound(bytes.subarray(0, offsets.frameBlob + 400));
    expect(r.diagnostics.truncated).toMatchObject({ section: 'frame stream', frameData: 'partial' });
    expect(r.diagnostics.decoders.container?.ok).toBe(false);
    expect(r.diagnostics.decoders.pawns).toBeDefined();
  });
});

describe('match summaries and folders', () => {
  it('a full match carries season, code and format; a truncated round is listed', async () => {
    const dir = folder('Match-2026-11-30_21-40-24-1', {
      R01: buildRec({ records: fixtureRecords(10) }).bytes,
      R02: unfinished(),
    });
    const s = await summarizeMatch(dir);
    expect(s).toMatchObject({ season: 'Y11S3', code: 10048442, format: 'full', version: 'Y11S3_Alpha04' });
    expect(s.formatReason).toBeUndefined();
    const m = await parseMatchFolder(dir);
    expect(m).toMatchObject({ season: 'Y11S3', code: 10048442, format: 'full', truncatedRounds: [1] });
    expect(m.rounds[1].diagnostics.truncated?.frameData).toBe('none');
  });

  it('an unknown layout is summarized from its identity, marked unsupported, and parseMatchFolder throws', async () => {
    const dir = folder('Match-2027-03-04_05-06-07-2', {
      R01: buildRec({ containerVersion: 9, version: 'Y12S2_Patch1', code: 11223344 }).bytes,
    });
    const s = await summarizeMatch(dir);
    expect(s).toMatchObject({
      format: 'unsupported',
      season: 'Y12S2',
      code: 11223344,
      version: 'Y12S2_Patch1',
    });
    expect(s.formatReason).toMatch(/container version 9 is not a known layout/);
    expect(s.players).toHaveLength(0);
    expect(new Date(s.startTime).getFullYear()).toBe(2027); // dated from the folder name
    const err = await parseMatchFolder(dir).catch((e) => e);
    expect(err).toBeInstanceOf(UnsupportedReplayError);
    expect(err).toMatchObject({ version: 'Y12S2_Patch1', season: 'Y12S2' });
  });

  it('one unsupported round does not hide the readable rounds of a match', async () => {
    const dir = folder('Match-2026-12-02_10-00-00-4', {
      R01: buildRec({ records: fixtureRecords(10) }).bytes,
      R02: buildRec({ containerVersion: 9, version: 'Y11S3_Alpha04' }).bytes,
    });
    const s = await summarizeMatch(dir);
    expect(s).toMatchObject({ format: 'full', season: 'Y11S3' });
    expect(s.formatReason).toMatch(/^round 2 unsupported: .*container version 9/);
    const m = await parseMatchFolder(dir);
    expect(m.rounds).toHaveLength(2);
    expect(m.rounds[0].diagnostics.format).toBe('full');
    expect(m.rounds[1].diagnostics).toMatchObject({ format: 'unsupported', profile: 'unsupported' });
    expect(m.rounds[1].diagnostics.decoders.container).toMatchObject({ ok: false });
    expect(m.rounds[1].roundIndex).toBe(1);
  });

  it('a legacy match on another container is summarized from the legacy parser', async () => {
    const dir = folder('Match-2020-01-01_10-00-00-3', {
      R01: buildRec({ containerVersion: 5, version: 'Y8S4_Legacy' }).bytes,
    });
    const s = await summarizeMatch(dir);
    expect(s).toMatchObject({ format: 'legacy', season: 'Y8S4' });
    expect(s.players.length).toBe(10); // from the (mocked) legacy RoundData
    const m = await parseMatchFolder(dir);
    expect(m.format).toBe('legacy');
    expect(m.rounds[0].diagnostics.format).toBe('legacy');
  });

  it('cli versions lists every match with its profile, support and failures', async () => {
    const rep = await versionsReport(root, false);
    const by = Object.fromEntries(rep.matches.map((m) => [m.match, m]));
    expect(by['Match-2026-11-30_21-40-24-1']).toMatchObject({
      season: 'Y11S3',
      codes: [10048442],
      profile: 'Y11S3',
      support: 'full',
      rounds: 2,
      truncatedRounds: [2],
    });
    expect(by['Match-2026-11-30_21-40-24-1'].failures[0]).toMatch(
      /R02\.rec: unfinished file .*locator table/,
    );
    expect(by['Match-2027-03-04_05-06-07-2']).toMatchObject({ support: 'unsupported', season: 'Y12S2' });
    expect(by['Match-2027-03-04_05-06-07-2'].failures[0]).toMatch(/unsupported: .*container version 9/);
    expect(by['Match-2020-01-01_10-00-00-3']).toMatchObject({ support: 'legacy', profile: 'legacy:Y8S4' });
    expect(rep.totals.truncatedRounds).toBe(1);
    const text = formatVersionsReport(rep);
    expect(text).toMatch(/Match-2026-11-30_21-40-24-1 +Y11S3_Alpha04 +Y11S3 +10048442 +Y11S3 +full +2 +R02/);
    const parsed = await versionsReport(path.join(root, 'Match-2026-11-30_21-40-24-1'), true);
    expect(parsed.matches).toHaveLength(1);
    expect(parsed.matches[0].truncatedRounds).toEqual([2]);
  });
});
