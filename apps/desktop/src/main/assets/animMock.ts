/**
 * R6_MOCK animation library (unit 45): a procedural standing knife swing (hit and miss) in the real library
 * format, so the renderer path (r6asset:// fetch → decode → clip FK on the skeleton → melee layer) is the
 * same as with the install. Rotations are bind-local (the mock skeleton binds have identity rotations):
 * the left arm draws back, stabs forward at 0.233 s (the game's impact phase) and recovers; the spine
 * turns the left shoulder into the stab. Not game data.
 */
import path from 'node:path';
import { crc32 } from '@r6/shared';
// TODO(integration): '@r6/forge' / '@r6/shared' once the indexes export the animation module / contract.
import {
  ANIM_LIBRARY_BIN,
  ANIM_LIBRARY_VERSION,
  type PackableClip,
  packClip,
  publishAnimLibrary,
} from '../../../../../packages/forge/src/animation/library';
import { ANIM_LIBRARY_DIR, type AnimLibrary } from '../../../../../packages/shared/src/contracts/animation';

type Q = [number, number, number, number];
const qx = (a: number): Q => [Math.sin(a / 2), 0, 0, Math.cos(a / 2)];
const qz = (a: number): Q => [0, 0, Math.sin(a / 2), Math.cos(a / 2)];

const TICKS = [0, 12, 28, 54, 90, 120];

function rotTrack(bone: string, keys: Q[]) {
  return {
    bone: crc32(bone) >>> 0,
    kind: 'rot' as const,
    ticks: Uint16Array.from(TICKS),
    values: Float64Array.from(keys.flat()),
  };
}

/** The procedural swing (`miss` recovers a little later). */
export function mockKnifeClip(miss: boolean): PackableClip {
  const r = miss ? 1.1 : 1;
  return {
    duration: 1,
    tracks: [
      rotTrack('Spine', [qz(0), qz(0.15), qz(-0.3), qz(-0.25 * r), qz(0), qz(0)]),
      rotTrack('LeftArm', [qx(0.9), qx(0.4), qx(1.5), qx(1.45), qx(0.9), qx(0.9)]),
      rotTrack('LeftForeArm', [qx(0.9), qx(1.6), qx(0.1), qx(0.15), qx(0.9), qx(0.9)]),
      // the gun hand stays up (lowered a little through the stab)
      rotTrack('RightArm', [qx(1), qx(0.9), qx(0.6), qx(0.6), qx(1), qx(1)]),
      rotTrack('RightForeArm', [qx(1.2), qx(1.2), qx(1.3), qx(1.3), qx(1.2), qx(1.2)]),
      {
        bone: 0xffffff0c,
        kind: 'scalar' as const,
        ticks: Uint16Array.from([0, 4, 100, 120]),
        values: Float64Array.from([1, 0, 0, 1]),
      },
    ],
  };
}

/** Write the mock library into `<cacheDir>/anims/` (atomic). */
export function writeMockAnimLibrary(cacheDir: string): AnimLibrary {
  const hit = packClip(mockKnifeClip(false));
  const miss = packClip(mockKnifeClip(true));
  const bin = new Uint8Array(hit.length + miss.length);
  bin.set(hit, 0);
  bin.set(miss, hit.length);
  const clip = (name: string, offset: number, length: number) => ({
    uid: '0',
    name,
    duration: 1,
    offset,
    length,
    tracks: mockKnifeClip(false).tracks.length,
    phases: [0, 28 / 120, 1],
  });
  const library: AnimLibrary = {
    format: 'r6-anims',
    version: ANIM_LIBRARY_VERSION,
    builtAt: new Date().toISOString(),
    mock: true,
    bin: ANIM_LIBRARY_BIN,
    clips: [clip('Knife_Hit', 0, hit.length), clip('Knife_Missed', hit.length, miss.length)],
    melee: [
      { kind: 'knife', posture: 'stand', outcome: 'hit', clip: 0 },
      { kind: 'knife', posture: 'stand', outcome: 'miss', clip: 1 },
    ],
  };
  publishAnimLibrary(path.join(cacheDir, ANIM_LIBRARY_DIR), { library, bin });
  return library;
}
