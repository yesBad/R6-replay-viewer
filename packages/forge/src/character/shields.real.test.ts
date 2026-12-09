/**
 * Unit 83b real-data checks (R6_REAL=1): Clash's CCE, a pawn-rooted shield.
 *
 *  - Her slot-5 CCE item is a shield item with its held prefab, the CCE machine's carry clip (Idle,
 *    0x628B9F541B) and her FP hold with it (the set's substitute of 0x8D70A424, 0x628B9F7F86).
 *  - The CCE machine 0x5AE4E9D9A1 names its states; the carry clip plays in Idle, the one-frame retracted
 *    pose 0x62D4336B5B in Unequipped. The carry clip's first frame is retracted, its last extended.
 *  - The renderer's CCE constants (features/characters/shields.ts `SHIELD_MOUNTS` / `SHIELD_ANCHORS` /
 *    `CCE_PAWN`) are the solve of her FP hold at 0 s: the socket is LeftHand × SHIELD_GRIP (as the clip
 *    keys it), and with the shield unturned and its root at CCE_PAWN both grip bones sit on her hands.
 */
import { crc32 } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { KIND_ANIM_CLIP, parseClip } from '../animation/clip';
import { clipOwners } from '../animation/fp';
import { clipPose, type PoseRig } from '../animation/sheet';
import { type Forge, openForge } from '../core/forge';
import { kindOf, readSub } from './forgeRead';
import { fpItemSources } from './fpitems';
import { compose, decompose, invert, type Mat4, multiply, transformPoint, type V3 } from './math';
import { parseSkeleton } from './records';
import { SHIELD_CARRY_CLIP } from './shields';

const env = testEnv();

const CLASH = 123464834988n;
const CCE_ITEM = 415620825710n;
const CCE_HELD = 415620824630n;
const CCE_SKELETON = 423193332030n;
const CCE_MACHINE = 0x5ae4e9d9a1n;
const CCE_RETRACTED = 0x62d4336b5bn;
const CCE_HOLD = 0x628b9f7f86n;
const SKELETONS = [0x5bab946dn, 0x5bab9657n];
const PAWN = 0x22e53c03;
const SOCKET = 0x59b3a6ea;
const GRIP_L = 0xc84eb665;
const GRIP_R = 0xf129073e;
const BOTTOM = 0x47ff9e8d;
const TOP = 0x4720b810;
/** The renderer's SHIELD_GRIP (LeftHand → SOCKET_FP_Shield). */
const GRIP = compose([0.03363, 0.00814, -0.00268], [0.71404, 0.69945, -0.01924, -0.02336]);
/** The renderer's CCE constants (features/characters/shields.ts). */
const MOUNT = [-0.2248, 0.1009, 0.6066, 0.7558];
const ANCHOR = [-0.1171, -0.0507, 1.1046];
const CCE_PAWN = [-0.0019, 0.3676, -0.0361];

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)("Clash's CCE (real install)", () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  }, 300_000);
  afterAll(() => forge?.close?.());

  /** Skeletons merged by bone hash (parents first). */
  const rigOf = (uids: bigint[]) => {
    const rig: PoseRig = { hash: [], name: [], parent: [], t: [], q: [] };
    const index = new Map<number, number>();
    for (const uid of uids) {
      const r = readSub(forge, uid);
      const k = r ? parseSkeleton(r.payload) : undefined;
      if (!k) throw new Error(`skeleton ${uid}`);
      const byUid = new Map(k.nodes.map((n) => [n.uid, n]));
      let left = k.nodes.filter((n) => !index.has(n.hash >>> 0));
      for (let guard = 0; left.length && guard < 64; guard++)
        left = left.filter((n) => {
          const ph = n.parentUid !== undefined ? byUid.get(n.parentUid)?.hash : undefined;
          const p = ph !== undefined ? index.get(ph >>> 0) : -1;
          if (p === undefined) return true;
          index.set(n.hash >>> 0, rig.hash.length);
          rig.hash.push(n.hash >>> 0);
          rig.name.push(String(n.hash >>> 0));
          rig.parent.push(p);
          rig.t.push([...n.localPos] as V3);
          rig.q.push([...n.localRot] as [number, number, number, number]);
          return false;
        });
    }
    return { rig, index };
  };
  const clip = (uid: bigint) => {
    const r = readSub(forge, uid);
    const c = r ? parseClip(r.payload) : undefined;
    if (!c) throw new Error(`clip ${uid}`);
    return c;
  };
  const point = (m: Mat4): V3 => transformPoint(m, [0, 0, 0]);
  const dist = (a: readonly number[], b: readonly number[]) =>
    Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

  it('her CCE is a shield item: held prefab, carry clip and FP hold', () => {
    const items = fpItemSources(forge, CLASH).filter((x) => x.kind === 'shield');
    const cce = items.find((x) => x.itemUid === CCE_ITEM);
    expect(cce?.slot).toBe(5);
    expect(cce?.shield?.held).toBe(CCE_HELD);
    expect(cce?.shield?.carry).toBe(SHIELD_CARRY_CLIP);
    expect(cce?.shield?.hold).toBe(CCE_HOLD);
    expect(cce?.shield?.fold).toBeUndefined();
  });

  it('the CCE machine plays the carry clip in Idle and the retracted pose in Unequipped', () => {
    const r = readSub(forge, CCE_MACHINE);
    if (!r) throw new Error('machine');
    const own = clipOwners(r.payload, (u) => kindOf(forge, u) === KIND_ANIM_CLIP);
    expect(own.find((o) => o.clip === SHIELD_CARRY_CLIP)?.state).toBe('Idle');
    expect(own.find((o) => o.clip === CCE_RETRACTED)?.state).toBe('Unequipped');
    expect(new TextDecoder('latin1').decode(r.payload)).toContain('Clash_ShieldExtension_Ratio');
  });

  it('the carry clip extends the shield: retracted first frame, extended (≈ bind) last frame', () => {
    const { rig, index } = rigOf([CCE_SKELETON]);
    const c = clip(SHIELD_CARRY_CLIP);
    const height = (w: Mat4[]) =>
      point(w[index.get(TOP) as number])[2] - point(w[index.get(BOTTOM) as number])[2];
    const bind = clipPose(rig, { ...c, tracks: [] }, 0);
    expect(height(clipPose(rig, c, 0))).toBeLessThan(0.75);
    expect(height(clipPose(rig, c, c.duration))).toBeCloseTo(height(bind), 2);
    expect(height(bind)).toBeGreaterThan(1.4);
  });

  it("the renderer's mount, anchor and pawn offset are the solve of her FP hold", () => {
    const body = rigOf(SKELETONS);
    const cce = rigOf([CCE_SKELETON]);
    const w = clipPose(body.rig, clip(CCE_HOLD), 0);
    const pawn = invert(w[body.index.get(PAWN) as number]) as Mat4;
    const at = (h: number) => multiply(pawn, w[body.index.get(h) as number]);
    const lh = at(crc32('LeftHand') >>> 0);
    const rh = at(crc32('RightHand') >>> 0);
    // the socket is LeftHand × SHIELD_GRIP, as the clip keys it
    const socket = multiply(lh, GRIP);
    expect(dist(point(socket), point(at(SOCKET)))).toBeLessThan(0.002);
    // both grips on the hands with the shield's root at CCE_PAWN, unturned
    const sb = clipPose(cce.rig, { ...clip(SHIELD_CARRY_CLIP), tracks: [] }, 0);
    const gl = point(sb[cce.index.get(GRIP_L) as number]);
    const gr = point(sb[cce.index.get(GRIP_R) as number]);
    const l = point(lh);
    const r = point(rh);
    const off = [0, 1, 2].map((k) => (l[k] - gl[k] + r[k] - gr[k]) / 2);
    off.forEach((v, k) => {
      expect(v).toBeCloseTo(CCE_PAWN[k], 3);
    });
    expect(dist(l, [gl[0] + off[0], gl[1] + off[1], gl[2] + off[2]])).toBeLessThan(0.01);
    expect(dist(r, [gr[0] + off[0], gr[1] + off[1], gr[2] + off[2]])).toBeLessThan(0.01);
    // mount = the socket's turn inverted; anchor = the socket in the shield's root frame
    const s = decompose(socket);
    const inv = [-s.q[0], -s.q[1], -s.q[2], s.q[3]];
    const n = Math.hypot(...MOUNT);
    const dot = Math.abs(inv.reduce((a, v, k) => a + (v * MOUNT[k]) / n, 0));
    expect(dot).toBeGreaterThan(0.99999);
    [0, 1, 2].forEach((k) => {
      expect(s.t[k] - off[k]).toBeCloseTo(ANCHOR[k], 3);
    });
  });
});
