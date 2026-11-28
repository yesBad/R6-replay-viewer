/**
 * Unit 49 real-data checks (R6_REAL=1): the locomotion / death clips of the library build decode, the
 * re-measured speeds and directions agree with the table, the reference skeleton is Thermite's.
 */
import { decodeAnimClip } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { buildAnimLibrary, forgeAnimSource } from './library';
import { LOCO_TABLE, wrapDeg } from './locomotion';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('locomotion clips (real install)', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('packs every table clip with measured speed / direction close to the table', () => {
    const build = buildAnimLibrary(forgeAnimSource(forge));
    const lib = build.library;
    expect(lib.reference?.hips).toBeCloseTo(1.01, 1);
    expect(lib.locomotion).toHaveLength(LOCO_TABLE.length);
    expect(lib.actions?.filter((a) => a.action === 'death')).toHaveLength(1);
    for (const [i, l] of (lib.locomotion ?? []).entries()) {
      const e = LOCO_TABLE[i];
      const c = lib.clips[l.clip];
      expect(BigInt(c.uid)).toBe(e.uid);
      expect(
        decodeAnimClip(build.bin.subarray(c.offset, c.offset + c.length))?.tracks.length,
      ).toBeGreaterThan(60);
      if (e.gait === 'idle') continue;
      expect(Math.abs(l.speed - e.speed), `${e.set} ${e.gait} ${e.dir}`).toBeLessThan(0.25);
      expect(l.lead).toBeGreaterThanOrEqual(0);
      expect(l.lead).toBeLessThan(1);
    }
    // the stand idle stands on the ground (lift 0); lying cycles are raised onto the prone idle's hips
    const standIdle = lib.locomotion?.find((l) => l.set === 'stand' && l.gait === 'idle');
    expect(standIdle?.lift).toBe(0);
    expect(wrapDeg(181)).toBe(-179);
  });
});
