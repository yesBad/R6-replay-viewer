/**
 * Unit 51 real-data checks (R6_REAL=1): the death machine's branches and thresholds, the measured
 * landings of the directional groups, the DBNO entries ending on the DBNO idle pose and the revive clip.
 */
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSub } from '../character/forgeRead';
import { translationOf } from '../character/math';
import { type Forge, openForge } from '../core/forge';
import { DBNO_MACHINE, floatConditions, machineVariables } from './actions';
import { KIND_ANIM_CLIP, parseClip } from './clip';
import { buildAnimLibrary, forgeAnimSource, heroPoseRig } from './library';
import { wrapDeg } from './locomotion';
import { clipPose } from './sheet';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('death / DBNO clips (real install)', () => {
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

  it('packs the death machine branches with their thresholds and landings', () => {
    const lib = buildAnimLibrary(forgeAnimSource(forge)).library;
    expect(lib.deathParams).toEqual({ moving: 1.5, fast: 3.01, backward: 90 });
    const deaths = lib.deaths ?? [];
    const n = (f: (d: (typeof deaths)[number]) => boolean) => deaths.filter(f).length;
    expect(n((d) => d.cause === 'explosion')).toBe(12);
    expect(n((d) => d.cause === 'shotgun')).toBe(10);
    expect(n((d) => d.cause === 'melee')).toBe(1);
    expect(n((d) => d.posture === 'stand' && d.zone === 'upperBody')).toBe(17);
    expect(n((d) => d.posture === 'stand' && d.zone === 'head')).toBe(36);
    expect(n((d) => d.motion === 'fast')).toBe(12);
    expect(n((d) => d.motion === 'slow')).toBe(12);
    expect(n((d) => d.motion === 'backward')).toBe(3);
    expect(n((d) => d.posture === 'dbno')).toBe(2);
    expect(n((d) => d.posture === 'prone' || d.posture === 'proneBack')).toBe(2);
    // crouched head shots land away from the side the shot came from
    const away = { front: 180, back: 0, left: 90, right: -90 } as const;
    for (const d of deaths.filter((x) => x.posture === 'crouch' && x.zone === 'head' && x.side)) {
      const side = d.side as keyof typeof away;
      expect(Math.abs(wrapDeg(d.fall - away[side])), d.state).toBeLessThan(65);
    }
    // the clips end on the ground
    for (const d of deaths.filter((x) => x.posture !== undefined && x.posture !== 'dbno'))
      expect(d.rest, d.state).toBeLessThan(0.3);
  });

  it('DBNO entries end on the DBNO idle pose; the revive clip has its phase markers', () => {
    const lib = buildAnimLibrary(forgeAnimSource(forge)).library;
    const rig = heroPoseRig(forge);
    expect(rig).toBeDefined();
    if (!rig) return;
    const clipOf = (i: number) => {
      const s = readSub(forge, BigInt(lib.clips[i].uid));
      return s && s.kind === KIND_ANIM_CLIP ? parseClip(s.payload) : undefined;
    };
    const idleA = lib.actions?.find((a) => a.action === 'dbnoIdle');
    const idle = idleA ? clipOf(idleA.clip) : undefined;
    expect(idle).toBeDefined();
    if (!idle) return;
    const body = rig.name
      .map((x, i) => (/^(Hips|Spine|Neck|Head|Left|Right)/.test(x) ? i : -1))
      .filter((i) => i >= 0);
    const ref = clipPose(rig, idle, 0).map(translationOf);
    const entries = lib.actions?.filter((a) => a.action === 'dbnoEntry') ?? [];
    expect(entries).toHaveLength(20);
    for (const e of entries) {
      const c = clipOf(e.clip);
      if (!c) throw new Error('entry clip');
      const end = clipPose(rig, c, c.duration).map(translationOf);
      let d = 0;
      for (const i of body) d += Math.hypot(...[0, 1, 2].map((k) => end[i][k] - ref[i][k])) / body.length;
      expect(d, lib.clips[e.clip].name).toBeLessThan(0.05);
    }
    expect(lib.actions?.filter((a) => a.action === 'dbnoCrawl').map((a) => a.dir)).toEqual([0, 180, -90, 90]);
    // the DBNO machine switches crawl states at the midpoints between those directions (renderer sectorWeights)
    const m = readSub(forge, DBNO_MACHINE);
    expect(m).toBeDefined();
    if (!m) return;
    const yaw = machineVariables(m.payload).get('PawnRotation_Move_yaw') ?? 0;
    expect([...new Set(floatConditions(m.payload, yaw))].sort((a, b) => a - b)).toEqual([-135, -45, 45, 135]);
    const revive = lib.actions?.find((a) => a.action === 'revive');
    expect(revive && lib.clips[revive.clip].phases.length).toBeGreaterThanOrEqual(3);
  });
});
