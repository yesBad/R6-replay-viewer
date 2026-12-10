/**
 * Real-data checks (R6_REAL=1): the melee state machine, its clips decoded and posed on Thermite's rig
 * (plausible human poses = decoder acceptance), and the library build. Writes the library and contact
 * sheets to %TEMP%/r6-e2e/45/real (never to the game folder).
 */
import fs from 'node:fs';
import path from 'node:path';
import { crc32, decodeAnimClip } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSub } from '../character/forgeRead';
import { translationOf } from '../character/math';
import { collectModel, resolveOperator } from '../character/resolve';
import { buildRig } from '../character/rig';
import { type Forge, openForge } from '../core/forge';
import { KIND_ANIM_CLIP, parseClip } from './clip';
import { namedClipRefs } from './graph';
import { buildAnimLibrary, findMeleeMachine, forgeAnimSource, publishAnimLibrary } from './library';
import { RAPPEL_TABLE } from './rappel';
import { clipPose, type PoseRig, poseRigFromNodes, renderPoseSheet } from './sheet';

const env = testEnv();
const THERMITE = '423855929';

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('animation clips (real install)', () => {
  let forge: Forge;
  let rig: PoseRig;
  const out = scratchDir(path.join('45', 'real'));
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    const op = resolveOperator(forge, THERMITE);
    const body = op?.items.find((i) => i.slot === 0);
    const m = collectModel(forge, body?.groups[0] ?? []);
    rig = poseRigFromNodes(buildRig(m.bindings, m.skeletons).nodes);
  });
  afterAll(() => forge?.close());

  const pos = (world: number[][], name: string) => {
    const i = rig.name.indexOf(name);
    return translationOf(world[i]);
  };

  it('finds the melee machine and decodes every clip it plays', () => {
    const sm = findMeleeMachine(forgeAnimSource(forge));
    expect(sm).toBeDefined();
    if (!sm) return;
    const refs = namedClipRefs(sm.payload, (u) => forge.kindOf(u) === KIND_ANIM_CLIP);
    expect(refs.length).toBeGreaterThan(60);
    expect(refs.filter((r) => r.name === 'Knife_Start').length).toBeGreaterThanOrEqual(3);
    let decoded = 0;
    for (const r of refs) {
      const s = readSub(forge, r.clip);
      const c = s ? parseClip(s.payload) : undefined;
      expect(c, r.clip.toString(16)).toBeDefined();
      if (c) decoded++;
    }
    expect(decoded).toBe(refs.length);
  });

  it('builds the library: knife hit / miss standing and prone, impact phase at 0.233 s', () => {
    const build = buildAnimLibrary(forgeAnimSource(forge));
    publishAnimLibrary(path.join(out, 'anims'), build);
    const lib = build.library;
    fs.writeFileSync(path.join(out, 'stats.json'), JSON.stringify(lib.stats, null, 1));
    expect(lib.warnings).toBeUndefined(); // unit 123: every section built
    for (const posture of ['stand', 'prone'] as const)
      for (const outcome of ['hit', 'miss'] as const) {
        const m = lib.melee.find((x) => x.kind === 'knife' && x.posture === posture && x.outcome === outcome);
        expect(m, `${posture} ${outcome}`).toBeDefined();
        const c = lib.clips[m?.clip ?? -1];
        expect(c.duration).toBeCloseTo(1, 3);
        expect(c.phases[1]).toBeCloseTo(28 / 120, 4);
        const d = decodeAnimClip(build.bin.subarray(c.offset, c.offset + c.length));
        expect(d?.tracks.length).toBeGreaterThan(80);
      }
  });

  it('poses the standing knife swing and the prone swing plausibly on Thermite', () => {
    const lib = buildAnimLibrary(forgeAnimSource(forge)).library;
    const uidOf = (posture: string) =>
      BigInt(
        lib.clips[
          lib.melee.find((x) => x.kind === 'knife' && x.posture === posture && x.outcome === 'hit')?.clip ?? 0
        ].uid,
      );
    const stand = parseClip(readSub(forge, uidOf('stand'))?.payload ?? new Uint8Array());
    const prone = parseClip(readSub(forge, uidOf('prone'))?.payload ?? new Uint8Array());
    expect(stand && prone).toBeTruthy();
    if (!stand || !prone) return;
    fs.writeFileSync(path.join(out, 'knife_stand.png'), renderPoseSheet(rig, stand));
    fs.writeFileSync(path.join(out, 'knife_prone.png'), renderPoseSheet(rig, prone));
    expect(rig.hash.includes(crc32('LeftHand') >>> 0)).toBe(true);

    // standing: upright head, feet on the floor, the knife (left) hand thrust forward at the impact
    // the left (knife) hand leaves the foregrip, draws back (0.1 s) and stabs forward at shoulder
    // height; the impact phase marker (28 ticks = 0.233 s) falls on the extension
    const rest = clipPose(rig, stand, 0);
    const back = clipPose(rig, stand, 0.1);
    const hit = clipPose(rig, stand, 28 / 120);
    expect(pos(rest, 'Head')[2]).toBeGreaterThan(1.35);
    expect(Math.abs(pos(rest, 'LeftFoot')[2])).toBeLessThan(0.2);
    const reach = (w: number[][]) => pos(w, 'LeftHand')[1] - pos(w, 'Hips')[1];
    expect(reach(hit)).toBeGreaterThan(reach(back) + 0.3);
    expect(reach(hit)).toBeGreaterThan(0.5);
    expect(pos(hit, 'LeftHand')[2]).toBeGreaterThan(1.2);
    // bone lengths are the rig's (rotation-only tracks): forearm length unchanged
    const len = (w: number[][]) => {
      const a = pos(w, 'LeftForeArm');
      const b = pos(w, 'LeftHand');
      return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
    };
    expect(len(hit)).toBeCloseTo(len(rest), 4);

    // prone (belly): hips and head near the floor
    const lying = clipPose(rig, prone, 0.3);
    expect(pos(lying, 'Hips')[2]).toBeLessThan(0.4);
    expect(pos(lying, 'Head')[2]).toBeLessThan(0.7);
  });
  it('unit 127: packs the rappel clips; the seated base pose hangs off the wall in the pawn frame', () => {
    const lib = buildAnimLibrary(forgeAnimSource(forge)).library;
    expect(lib.stats?.rappel).toBe(RAPPEL_TABLE.length);
    expect(lib.stats?.rappelInMachine).toBe(RAPPEL_TABLE.length);
    const idle = lib.rappel?.seated.idle;
    expect(idle).toBeDefined();
    const c = parseClip(readSub(forge, BigInt(lib.clips[idle ?? 0].uid))?.payload ?? new Uint8Array());
    expect(c).toBeDefined();
    if (!c) return;
    fs.writeFileSync(path.join(out, 'rappel_seated_idle.png'), renderPoseSheet(rig, c));
    // +Y along the wall (up), +Z out of it: Hips ≈ 0.85 m out and ≈ 0.5 m below the rope's root, the feet
    // on the wall below the Hips, the head above them
    const w = clipPose(rig, c, 0);
    const hips = pos(w, 'Hips');
    expect(hips[2]).toBeGreaterThan(0.6);
    expect(hips[1]).toBeLessThan(-0.3);
    for (const f of ['LeftFoot', 'RightFoot']) {
      expect(pos(w, f)[2]).toBeLessThan(0.35);
      expect(pos(w, f)[1]).toBeLessThan(hips[1]);
    }
    expect(pos(w, 'Head')[1]).toBeGreaterThan(hips[1] + 0.3);
    // the clip turns the pawn bone (Root → b_22E53C03 → Hips) ≈ 80° about +X, which the skinned skeletons
    // (rooted at the Hips) lack: the renderer applies it (characters/rappel.ts `pawnTurn`)
    const pawn = rig.name.indexOf('b_22E53C03');
    expect(pawn).toBeGreaterThanOrEqual(0);
    expect(c.tracks.some((t) => t.kind === 'rot' && t.bone >>> 0 === 0x22e53c03)).toBe(true);
    expect(w[pawn][6]).toBeLessThan(-0.9);
  });
});

/**
 * Unit 123: the Y11S4 build (10050079) and its clip layout. Opt-in: R6_GAME_DIR_Y11S4 (the build's folder) and
 * R6_FORGE_INDEX_Y11S4 (an index of it, built once with `R6_FORGE_INDEX=… R6_GAME_DIR=… bun src/cli.ts index`).
 */
const y11s4 = { dir: process.env.R6_GAME_DIR_Y11S4, index: process.env.R6_FORGE_INDEX_Y11S4 };
describe.skipIf(!env.real || !env.hasOodle || !y11s4.dir || !y11s4.index || !fs.existsSync(y11s4.index))(
  'animation library on Y11S4 (real install, unit 123)',
  () => {
    let forge: Forge;
    beforeAll(async () => {
      forge = await openForge({
        gameDir: y11s4.dir as string,
        indexPath: y11s4.index,
        oodlePath: env.oodleDll,
        refresh: false,
      });
    });
    afterAll(() => forge?.close());

    it('decodes the Y11S4 clip layout and builds every section', () => {
      const lib = buildAnimLibrary(forgeAnimSource(forge)).library;
      expect(lib.warnings).toBeUndefined();
      expect(lib.melee.length).toBe(22);
      expect(lib.locomotion?.length).toBe(24);
      expect(lib.deaths?.length).toBeGreaterThan(100);
      expect(Object.keys(lib.fp?.clips ?? {}).length).toBeGreaterThan(5);
      const knife = parseClip(readSub(forge, 0x75683002n)?.payload ?? new Uint8Array());
      expect(knife?.layout.y11s4).toBe(true);
      expect(knife?.tracks.length).toBe(121);
    });
  },
);
