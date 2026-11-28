/**
 * Unit 54 real-data checks (R6_REAL=1): the FP section of the animation library (skeleton, generic
 * clips, FP melee, sprint gate) and the per-weapon sets of the corpus weapons, measured on the camera
 * bone frame: the aimed base puts the weapon socket on the view axis, the hip base off to the right,
 * the reload clip's ammo event, and the one-handed pistol set whose fire clip starts on its base pose.
 */
import { ANIM_EVENT_AMMO } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readSub } from '../character/forgeRead';
import { buildFpAnims } from '../character/fpanim';
import { invert, multiply, translationOf } from '../character/math';
import { type Forge, openForge } from '../core/forge';
import { KIND_ANIM_CLIP, parseClip } from './clip';
import { FP_BONES, FP_SKELETON, fpSkeletonFrom, weaponAnimSet } from './fp';
import { buildAnimLibrary, forgeAnimSource } from './library';
import { clipPose, type PoseRig } from './sheet';

const env = testEnv();

/** Reference round weapons: Tubarão MPX / secondary, Thermite 556xi / pistol. */
const MPX = 399508304836n;
const TUB_PISTOL = 399508304858n;
const XI = 238373642430n;
const TH_PISTOL = 238373642431n;

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('first-person clips (real install)', () => {
  let forge: Forge;
  let rig: PoseRig;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    const s = readSub(forge, FP_SKELETON);
    const k = s ? fpSkeletonFrom(FP_SKELETON, s.payload) : undefined;
    if (!k) throw new Error('FP skeleton missing');
    const n = k.hash.length;
    rig = {
      hash: k.hash,
      name: k.hash.map(String),
      parent: k.parent,
      t: Array.from({ length: n }, (_, i) => [k.t[3 * i], k.t[3 * i + 1], k.t[3 * i + 2]]),
      q: Array.from({ length: n }, (_, i) => [k.q[4 * i], k.q[4 * i + 1], k.q[4 * i + 2], k.q[4 * i + 3]]),
    };
  });
  afterAll(() => forge?.close());

  /** Weapon socket relative to the camera bone at clip time t. */
  const socket = (uid: bigint, t = 0): [number, number, number] => {
    const s = readSub(forge, uid);
    const c = s && s.kind === KIND_ANIM_CLIP ? parseClip(s.payload) : undefined;
    if (!c) throw new Error(`clip ${uid}`);
    const w = clipPose(rig, c, t);
    const cam = invert(w[rig.hash.indexOf(FP_BONES.camera)]);
    if (!cam) throw new Error('camera');
    return translationOf(multiply(cam, w[rig.hash.indexOf(FP_BONES.weapon)]));
  };

  it('packs the FP skeleton, generic clips, melee and the sprint gate', () => {
    const fp = buildAnimLibrary(forgeAnimSource(forge)).library.fp;
    expect(fp).toBeDefined();
    if (!fp) return;
    expect(fp.skeleton.hash).toHaveLength(104);
    expect(fp.skeleton.hash).toContain(FP_BONES.camera);
    expect(fp.skeleton.hash).toContain(FP_BONES.weapon);
    expect(Object.keys(fp.clips).sort()).toEqual(
      ['draw', 'fireAds', 'fireHip', 'idle', 'nav', 'reload', 'sprint', 'tactical', 'throw'].sort(),
    );
    expect(fp.sprintSpeed).toBe(4.5);
    expect(fp.melee.map((m) => `${m.kind}.${m.outcome}`).sort()).toEqual(
      expect.arrayContaining(['knife.hit', 'knife.miss']),
    );
  });

  it('finds the weapon sets and their base poses', () => {
    const mpx = weaponAnimSet(forge, MPX);
    expect(mpx?.set).toBe(50757936065n);
    const hip = socket(mpx!.roles.hip!);
    const ads = socket(mpx!.roles.ads!);
    // aimed: socket on the view axis; hip: to the right
    expect(Math.abs(ads[0])).toBeLessThan(0.002);
    expect(hip[0]).toBeGreaterThan(0.05);
    for (const it of [XI, TH_PISTOL]) {
      const r = weaponAnimSet(forge, it)?.roles;
      expect(r?.hip && r.ads && r.reload).toBeTruthy();
      expect(Math.abs(socket(r!.ads!)[0])).toBeLessThan(0.002);
    }
  });

  it('one-handed pistol set: no rifle bases, its fire clip starts on the base pose', () => {
    const r = weaponAnimSet(forge, TUB_PISTOL)?.roles;
    expect(r?.hip).toBeUndefined();
    expect(r?.ads).toBeUndefined();
    expect(r?.fireHip && r.fireAds).toBeTruthy();
    // the set's 0x6D763671 substitute (0x1F43DF2B) = the hip fire clip's first frame
    const base = socket(0x1f43df2bn);
    const fire = socket(r!.fireHip!);
    for (let i = 0; i < 3; i++) expect(fire[i]).toBeCloseTo(base[i], 3);
    expect(Math.abs(socket(r!.fireAds!)[0])).toBeLessThan(0.002);
  });

  it('builds per-weapon clips with the reload ammo event', () => {
    const b = buildFpAnims(forge, [
      { slot: 2, itemUid: MPX },
      { slot: 3, itemUid: TUB_PISTOL },
    ]);
    expect(b.asset.weapons.map((w) => w.set !== undefined)).toEqual([true, true]);
    const reload = b.asset.clips[b.asset.weapons[0].clips.reload ?? -1];
    const ammo = reload?.events?.filter((e) => e.id === ANIM_EVENT_AMMO) ?? [];
    expect(ammo.length).toBeGreaterThan(0);
    expect(ammo[0].t).toBeGreaterThan(0.5);
    expect(ammo[0].t).toBeLessThan(reload.duration);
    expect(b.bin.length).toBeGreaterThan(100_000);
  });
});
