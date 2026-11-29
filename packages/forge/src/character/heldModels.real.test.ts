/**
 * Unit 71 real-data checks (R6_REAL=1): the held models' data.
 *
 *  - The attach bones are named by the attach names of record 50757935782 (crc32): SOCKET_ATT_LHand
 *    b_D5ADDA99, SOCKET_ATT_LHandGun b_53A4F2D1, SOCKET_ATT_RHandGun b_3A95D1C8, SOCKET_FP_Shield b_59B3A6EA.
 *  - The melee knife is the operator's slot-12 item (fpanim `items[]` kind 'knife', model = the item).
 *  - The melee clips key SOCKET_ATT_LHand (child of LeftHand) to one constant grip, off its bind: the
 *    knife's frame (3P Knife_Hit 0x75683002, FP 0x7568227D).
 *  - The drone phone is the pawn's phone object (pawn config 664322146 @3991), every slot-16 phone derives
 *    from it; slot 10 is the rappel (descriptor "RAPPEL").
 *  - The 3P drone-use loop 0x254CCDE3 keys both hands' 3P attach bones onto the 3P socket b_02325860 (FK
 *    on the combined + 3P skeletons); the FP DroneTablet hold 0x254CE1A2 keys no attach bone and holds the
 *    FP socket b_DF9A0D3A between the hands, its z axis towards the eye (the phone's screen normal).
 */
import { crc32 } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseClip } from '../animation/clip';
import { clipPose, type PoseRig } from '../animation/sheet';
import { type Forge, openForge } from '../core/forge';
import { forgeWorldSource } from '../world/source';
import { readSub } from './forgeRead';
import { fpItemSources, PAWN_PHONE } from './fpitems';
import { parseOperator, parseSkeleton } from './records';

const env = testEnv();

const THERMITE = 423855929n;
const BLITZ = 350237867n;
/** A defender (its operator records hold a slot-16 phone). */
const DEFENDER = 423855857n;
const THERMITE_KNIFE = 243887658309n;
const KNIFE_BONE = 0xd5adda99;
const LEFT_3P = 0x53a4f2d1;
const RIGHT_3P = 0x3a95d1c8;
const SOCKET_3P = 0x02325860;
const SOCKET_FP = 0xdf9a0d3a;
const CAMERA = 0xa9cefd4a;
const SKELETONS = [0x5bab946dn, 0x5bab9657n];
const ATTACH_NAMES = 50757935782n;
const PAWN_CONFIG = 664322146n;
const ASH_RAPPEL = 238373640056n;

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('held models (real install)', () => {
  let forge: Forge;
  let rig: PoseRig;
  const index = new Map<number, number>();
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
    // the combined FP skeleton, then the 3P-only nodes (parents first)
    rig = { hash: [], name: [], parent: [], t: [], q: [] };
    for (const uid of SKELETONS) {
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
          rig.t.push([...n.localPos] as [number, number, number]);
          rig.q.push([...n.localRot] as [number, number, number, number]);
          return false;
        });
    }
  }, 300_000);
  afterAll(() => forge?.close?.());

  const clip = (uid: bigint) => {
    const r = readSub(forge, uid);
    const c = r ? parseClip(r.payload) : undefined;
    if (!c) throw new Error(`clip ${uid}`);
    return c;
  };

  /** u64 refs of a record's payload (little-endian, any offset). */
  const refsAt = (uid: bigint) => {
    const r = readSub(forge, uid);
    const out = new Map<bigint, number>();
    if (!r) return out;
    const d = new DataView(r.payload.buffer, r.payload.byteOffset, r.payload.byteLength);
    for (let o = 0; o + 8 <= r.payload.length; o++) out.set(d.getBigUint64(o, true), o);
    return out;
  };
  const text = (uid: bigint) => new TextDecoder('latin1').decode(readSub(forge, uid)?.payload);

  it('names the attach bones (crc32 of the attach names)', () => {
    const s = text(ATTACH_NAMES);
    // [bone name, as the record spells it]: the record writes the gun sockets "Lhand" / "Rhand"
    for (const [name, spelt, bone] of [
      ['SOCKET_ATT_LHand', 'SOCKET_ATT_RHand_To_SOCKET_ATT_LHand', KNIFE_BONE],
      ['SOCKET_ATT_RHand', 'SOCKET_ATT_RHand_To_SOCKET_ATT_LHand', 0x0a7df37a],
      ['SOCKET_ATT_LHandGun', 'SOCKET_ATT_LhandGun', LEFT_3P],
      ['SOCKET_ATT_RHandGun', 'SOCKET_ATT_RhandGun', RIGHT_3P],
      ['SOCKET_FP_Shield', 'Shield_To_SOCKET_FP_Shield', 0x59b3a6ea],
    ] as const) {
      expect(s).toContain(spelt);
      expect(crc32(name) >>> 0).toBe(bone);
      expect(index.has(bone)).toBe(true);
    }
  });

  it('the drone phone is the pawn phone; slot 10 is the rappel', () => {
    expect(refsAt(PAWN_CONFIG).get(PAWN_PHONE)).toBe(3991);
    // Blitz (attacker): no slot 16, the pawn phone; a defender: its slot-16 phone, derived from it
    const blitz = fpItemSources(forge, BLITZ).filter((x) => x.kind === 'phone');
    expect(blitz.map((x) => x.model)).toEqual([PAWN_PHONE]);
    const def = fpItemSources(forge, DEFENDER).filter((x) => x.kind === 'phone');
    expect(def).toHaveLength(1);
    expect(def[0].slot).toBe(16);
    expect(refsAt(def[0].itemUid).get(PAWN_PHONE)).toBe(115);
    // the slot-10 item's descriptor names the rappel
    const src = forgeWorldSource(forge);
    const ash = readSub(forge, 238373639841n);
    const slots = ash ? parseOperator(ash.payload)?.slots : undefined;
    expect(slots?.find((x) => x.slot === 10)?.itemUid).toBe(ASH_RAPPEL);
    const base = [...refsAt(ASH_RAPPEL).keys()].find((u) => src.kindOf(u) === 0x963a496d);
    const desc =
      base !== undefined ? [...refsAt(base).keys()].find((u) => src.kindOf(u) === 0x39fa6e4a) : undefined;
    expect(desc !== undefined && text(desc)).toContain('RAPPEL');
  });

  it('the knife is the operator slot-12 item, with its model', () => {
    const items = fpItemSources(forge, THERMITE);
    const knife = items.find((x) => x.kind === 'knife');
    expect(knife?.slot).toBe(12);
    expect(knife?.itemUid).toBe(THERMITE_KNIFE);
    expect(knife?.model).toBe(THERMITE_KNIFE);
    expect(fpItemSources(forge, BLITZ).some((x) => x.kind === 'knife' && x.model !== undefined)).toBe(true);
  });

  it('the melee clips key the left item bone to one constant knife grip, off its bind', () => {
    const k = index.get(KNIFE_BONE);
    if (k === undefined) throw new Error('knife bone not in the skeleton');
    const bind = rig.t[k];
    for (const uid of [0x75683002n, 0x7568227dn]) {
      const c = clip(uid);
      const pos = c.tracks.find((t) => t.bone >>> 0 === KNIFE_BONE && t.kind === 'pos');
      const rot = c.tracks.find((t) => t.bone >>> 0 === KNIFE_BONE && t.kind === 'rot');
      expect(pos && rot).toBeTruthy();
      if (!pos || !rot) continue;
      // constant over the clip
      for (let i = 1; i < pos.ticks.length; i++)
        for (let j = 0; j < 3; j++) expect(pos.values[3 * i + j]).toBeCloseTo(pos.values[j], 4);
      // ≥ 4 cm from the bind (the grip moves the item bone)
      const d = Math.hypot(pos.values[0] - bind[0], pos.values[1] - bind[1], pos.values[2] - bind[2]);
      expect(d).toBeGreaterThan(0.04);
    }
  });

  it('the 3P drone-use loop puts both hands’ item bones on the 3P socket', () => {
    const c = clip(0x254ccde3n);
    const [l, r, s] = [LEFT_3P, RIGHT_3P, SOCKET_3P].map((h) => index.get(h));
    if (l === undefined || r === undefined || s === undefined) throw new Error('3P item bones missing');
    for (const t of [0.5, 3, 6]) {
      const w = clipPose(rig, c, t);
      const at = (i: number) => [w[i][12], w[i][13], w[i][14]];
      const [pl, pr, ps] = [at(l), at(r), at(s)];
      expect(Math.hypot(pl[0] - ps[0], pl[1] - ps[1], pl[2] - ps[2])).toBeLessThan(0.002);
      expect(Math.hypot(pr[0] - ps[0], pr[1] - ps[1], pr[2] - ps[2])).toBeLessThan(0.002);
    }
  });

  it('the FP DroneTablet hold keys no attach bone; the FP socket faces the eye between the hands', () => {
    const c = clip(0x254ce1a2n);
    const items = new Set([KNIFE_BONE, 0x93d33837, 0x0a7df37a, LEFT_3P, RIGHT_3P]);
    expect(c.tracks.filter((t) => items.has(t.bone >>> 0))).toHaveLength(0);
    const [cam, s, l, r] = [CAMERA, SOCKET_FP, KNIFE_BONE, 0x0a7df37a].map((h) => index.get(h));
    if (cam === undefined || s === undefined || l === undefined || r === undefined) throw new Error('bones');
    const w = clipPose(rig, c, 1);
    // in the camera frame (rigid inverse of the camera's column-major matrix)
    const C = w[cam];
    const rel = (v: number[]) =>
      [0, 1, 2].map((i) => C[4 * i] * v[0] + C[4 * i + 1] * v[1] + C[4 * i + 2] * v[2]);
    const at = (i: number) => rel([w[i][12] - C[12], w[i][13] - C[13], w[i][14] - C[14]]);
    const [ps, pl, pr] = [at(s), at(l), at(r)];
    expect(ps[1]).toBeGreaterThan(0.1); // ahead of the eye
    expect(pl[0]).toBeLessThan(ps[0]); // between the hands' attach bones
    expect(pr[0]).toBeGreaterThan(ps[0]);
    const z = rel([w[s][8], w[s][9], w[s][10]]); // the socket's z axis = the phone's screen normal
    expect(z[1]).toBeLessThan(-0.95);
  });
});
