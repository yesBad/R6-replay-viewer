/**
 * The Y10S4 version profile (docs/research/rec-y10s4.md): support rule, constants and parseRound dispatch on
 * synthetic `.rec` files. Real Y10S4 replays are checked in match/y10s4.real.test.ts (R6_REAL=1).
 */
import { describe, expect, it } from 'vitest';
import { CAM, CAM_Y10S4 } from '../channels/entities/pawnPayload';
import { POSS, POSS_Y10S4 } from '../channels/possession/parse';
import { parseRound } from '../match';
import { formatSupport, PROFILES, profileFor, Y9S3, Y10S4, Y11S3, Y11S4 } from './profiles';
import { buildRec, fixtureRecords } from './recFixture';

describe('Y10S4 profile', () => {
  it('build 9429324 is full and verified with the Y10S4 profile', () => {
    const p = profileFor({ version: 'Y10S4_01', code: 9429324, containerVersion: 8 });
    expect(p).toMatchObject({ id: 'Y10S4', support: 'full', verified: true, season: 'Y10S4' });
    expect(p.reason).toBeUndefined();
    expect(p.profile).toBe(Y10S4);
    expect(p.constants).toBe(Y10S4.constants);
  });

  it('another Y10S4 build, or none, is decoded with the Y10S4 profile, unverified, with a reason', () => {
    const other = profileFor({ version: 'Y10S4_02', code: 9394857, containerVersion: 8 });
    expect(other).toMatchObject({ id: 'Y10S4', support: 'full', verified: false });
    expect(other.reason).toMatch(
      /build 9394857 was not verified \(verified: 9429324\); decoded with the Y10S4 profile/,
    );
    const none = formatSupport({ version: 'Y10S4_01', containerVersion: 8 });
    expect(none).toMatchObject({ id: 'Y10S4', support: 'full', verified: false });
    expect(none.reason).toMatch(/no build code/);
  });

  it('Y11S1 is decoded with the Y10S4 layout (measured, not verified per build)', () => {
    const p = profileFor({ version: 'Y11S1_Release', code: 9636829, containerVersion: 8 });
    expect(p).toMatchObject({ id: 'Y10S4', support: 'full', verified: false, season: 'Y11S1' });
    expect(p.profile).toBe(Y10S4);
    expect(p.reason).toMatch(/Y11S1 measured as the Y10S4 layout/);
  });

  it('the unmeasured neighbouring seasons keep their routing (Y10S3, Y11S2 legacy; Y11S3 full)', () => {
    for (const version of ['Y10S1_Release', 'Y10S2_Release', 'Y10S3_Release', 'Y11S2_Release'])
      expect(formatSupport({ version, code: 9500000, containerVersion: 8 }).support).toBe('legacy');
    expect(profileFor({ version: 'Y11S3_Alpha04', code: 10030685, containerVersion: 8 }).profile).toBe(Y11S3);
    expect(profileFor({ version: 'Y11S4_Alpha05', code: 10050079, containerVersion: 8 }).profile).toBe(Y11S4);
    // a Y10S4 header on an unknown container is not the Y10S4 layout
    expect(formatSupport({ version: 'Y10S4_01', code: 9429324, containerVersion: 9 }).id).not.toBe('Y10S4');
  });

  it('the Y10S4 constants are the Y11S3 ones except the possession and camera layouts', () => {
    const a = Y10S4.constants;
    const b = Y11S3.constants;
    expect(a.possession).toBe(POSS_Y10S4);
    expect(b.possession).toBe(POSS);
    expect(a.pawn.camFlags).toBe(CAM_Y10S4);
    expect(b.pawn.camFlags).toBe(CAM);
    expect(a.channels).toBe(b.channels);
    expect(a.propertyTree.props).toBe(b.propertyTree.props);
    expect(a.propertyTree).toEqual(b.propertyTree);
    expect(a.weapons.hashes).toBe(b.weapons.hashes);
    expect(a.pawn.bones).toBe(b.pawn.bones);
    expect(a.destruction).toEqual(b.destruction);
    expect(Object.isFrozen(Y10S4)).toBe(true);
    // oldest first; the newest (Y11S4) stays the fallback for unknown full ids
    expect(PROFILES).toEqual([Y9S3, Y10S4, Y11S3, Y11S4]);
  });

  it('parseRound decodes a Y10S4 file with the full decoders and records the profile', async () => {
    const r = await parseRound(
      buildRec({ version: 'Y10S4_01', code: 9429324, records: fixtureRecords(10) }).bytes,
    );
    expect(r.diagnostics).toMatchObject({ profile: 'Y10S4', format: 'full' });
    expect(r.diagnostics.formatReason).toBeUndefined();
    expect(r.diagnostics.decoders.container?.ok).toBe(true);
    expect(r.diagnostics.decoders.pawns?.ok).toBe(true);
    expect(r.players).toHaveLength(2);
  });
});
