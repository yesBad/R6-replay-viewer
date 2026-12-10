/**
 * Unit 123: the forge-backed animation source reports why the melee machine was not found (forge not in the
 * index, TOCs the index walk skipped, reads that throw) instead of swallowing it. Synthetic forges
 * (core/testForge.ts): an index built with one fake Oodle, read with another.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Forge } from '../core/forge';
import { buildIndex, type ForgeIndex } from '../core/forgeIndex';
import { ForgeReader } from '../core/reader';
import { fakeOodle, writeSyntheticForge } from '../core/testForge';
import {
  animRewalkForges,
  buildAnimLibrary,
  forgeAnimSource,
  MELEE_STATE_MACHINE,
  searchMeleeMachine,
} from './library';

const roots: string[] = [];
afterEach(() => {
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

/** A game dir holding `forges` (name → assets of uids, TOCs compressed). */
function game(forges: Record<string, bigint[][]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-123-anim-'));
  roots.push(dir);
  for (const [name, assets] of Object.entries(forges))
    writeSyntheticForge(
      dir,
      name,
      assets.map((uids) => ({ uids, compressed: true })),
    );
  return dir;
}

/** The parts of a Forge the animation source uses. */
const forgeOf = (index: ForgeIndex, broken: boolean) =>
  ({ index, reader: new ForgeReader(index, fakeOodle({ broken })) }) as unknown as Forge;

describe('forgeAnimSource diagnostics (unit 123)', () => {
  it('counts reads that throw and names them in the melee search, without a wider scan', () => {
    const dir = game({ 'datapc64.forge': [[MELEE_STATE_MACHINE, 0x77n], [0x78n]] });
    const index = buildIndex(dir, { oodle: fakeOodle() });
    const src = forgeAnimSource(forgeOf(index, true));
    expect(src.read(MELEE_STATE_MACHINE)).toBeUndefined();
    expect(src.explain?.(MELEE_STATE_MACHINE)).toMatch(
      /^read failed in datapc64\.forge: Oodle: chunk 0 decompressed 0 of \d+$/,
    );
    expect(src.explain?.(0x1234n)).toBe('not in the forge index');
    const s = searchMeleeMachine(src);
    expect(s.found).toBeUndefined();
    expect(s.why[0]).toMatch(/^known uid 0x3465065301: read failed in datapc64\.forge: Oodle/);
    expect(s.why[1]).toMatch(
      /^datapc64\.forge: 0 state machines in 2 assets of 1 forge\(s\), none with the melee states; 2 assets failed to read \(datapc64\.forge asset 0: Oodle: chunk 0/,
    );
    expect(s.why).toHaveLength(2); // no on-demand scan after read failures
    expect(src.readErrors?.().count).toBeGreaterThanOrEqual(3);
    // the reader counts them too (the extract worker reports them per job)
    const reader = new ForgeReader(index, fakeOodle({ broken: true }));
    expect(() => reader.readAsset(0)).toThrow(/Oodle/);
    expect(() => reader.readAsset(1)).toThrow(/Oodle/);
    expect(reader.readErrors.count).toBe(2);
    expect(reader.readErrors.first).toMatch(
      /^datapc64\.forge asset 0: Oodle: chunk 0 decompressed 0 of \d+$/,
    );

    // the build goes on and reports the reads
    const lib = buildAnimLibrary(src).library;
    expect(lib.melee).toEqual([]);
    expect(lib.stats?.readErrors).toBeGreaterThanOrEqual(3);
    expect(lib.warnings?.[0]).toMatch(
      /^melee: state machine not found \(known uid 0x3465065301: read failed/,
    );
    expect(
      lib.warnings?.some((w) =>
        /^reads: \d+ assets failed to read \(first: datapc64\.forge asset 0: Oodle/.test(w),
      ),
    ).toBe(true);
  });

  it('says when the data forge is not in the index, and scans the on-demand forges', () => {
    const dir = game({
      'datapc64_ondemand.forge': [[0x77n]],
      'datapc64_pvp04_clubhouse_mod.forge': [[0x78n]],
    });
    const src = forgeAnimSource(forgeOf(buildIndex(dir, { oodle: fakeOodle() }), false));
    const s = searchMeleeMachine(src);
    expect(s.why).toEqual([
      'known uid 0x3465065301: not in the forge index',
      'datapc64.forge: datapc64.forge not in the forge index',
    ]);
    // a clean read of an indexed data forge without the machine scans the on-demand forges (never map forges)
    const dir2 = game({ 'datapc64.forge': [[0x76n]], 'datapc64_ondemand.forge': [[0x77n]] });
    const src2 = forgeAnimSource(forgeOf(buildIndex(dir2, { oodle: fakeOodle() }), false));
    const s2 = searchMeleeMachine(src2);
    expect(s2.why.slice(1)).toEqual([
      'datapc64.forge: 0 state machines in 1 assets of 1 forge(s), none with the melee states',
      'on-demand forges: 0 state machines in 1 assets of 1 forge(s), none with the melee states',
    ]);
  });

  it('names the TOCs the index walk left out of the data forge', () => {
    const dir = game({ 'datapc64.forge': [[MELEE_STATE_MACHINE], [0x78n]] });
    const index = buildIndex(dir, { oodle: fakeOodle({ broken: true }) });
    const s = searchMeleeMachine(forgeAnimSource(forgeOf(index, false)));
    expect(s.why[0]).toBe('known uid 0x3465065301: not in the forge index');
    // the worker walks the data forge again before building (once: a good walk indexes the machine)
    expect(animRewalkForges(index)).toEqual(['datapc64.forge']);
    const healed = buildIndex(dir, { oodle: fakeOodle(), previous: index, rewalk: ['datapc64.forge'] });
    expect(animRewalkForges(healed)).toEqual([]);
    expect(s.why[1]).toMatch(
      /^datapc64\.forge: 0 state machines in 0 assets of 1 forge\(s\), none with the melee states; the index walk skipped 2 TOCs \(Oodle: chunk 0 decompressed 0 of \d+ \(asset at 4096\)\)$/,
    );
  });
});
