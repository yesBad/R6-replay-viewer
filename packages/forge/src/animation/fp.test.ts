/**
 * Unit 54: first-person records from synthetic bytes — animation-set entries (placeholder → weapon clip),
 * the set choice by a weapon appearance's clips, the role table (rifle bases, pistol fallbacks), the FP
 * melee owners, the FP sprint gate and the reload clips' ammo event key.
 */
import { crc32 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { type AnimClip, CURVE_EVENTS, clipEvents } from './clip';
import {
  clipOwners,
  clipRefsOf,
  FP_DRONE_CLIPS,
  FP_ITEM_ROLES,
  FP_PHONE_CLIPS,
  FP_WEAPON_ROLES,
  fpMeleeClips,
  fpSprintSpeed,
  itemRoles,
  parseAnimSet,
  parseMirrorTable,
  pickAnimSet,
  TP_ITEM_ROLES,
  TP_PHONE_CLIPS,
  TP_SET_ONLY,
  TP_THROW_CLIPS,
  TP_WEAPON_CLIPS,
  tpItemRoles,
  tpWeaponRoles,
  weaponRoles,
} from './fp';

/** Bytes writer in the state-machine layout of actions.test.ts. */
class Rec {
  readonly b: number[] = [0, 0, 0, 0];
  pad(n = 44) {
    for (let i = 0; i < n; i++) this.b.push(0x11);
    return this;
  }
  u64(v: bigint) {
    for (let i = 0n; i < 8n; i++) this.b.push(Number((v >> (8n * i)) & 0xffn));
    return this;
  }
  u32(v: number) {
    for (let i = 0; i < 4; i++) this.b.push((v >>> (8 * i)) & 0xff);
    return this;
  }
  f32(v: number) {
    const d = new DataView(new ArrayBuffer(4));
    d.setFloat32(0, v, true);
    for (let i = 0; i < 4; i++) this.b.push(d.getUint8(i));
    return this;
  }
  clip(uid: bigint) {
    this.b.push(0x0a);
    return this.u64(uid).pad();
  }
  name(s: string) {
    this.b.push(0xff, 0xff, 0xff, 0xff, s.length, 1, ...[...s].map((c) => c.charCodeAt(0)));
    return this.pad(8);
  }
  floatCond(value: number, variable: string) {
    this.b.push(0x6a, 0x4e, 0x2d, 0xb8, 0x03, 0x60, 0x00, 0x10);
    this.f32(value)
      .u32(0)
      .u32(crc32(variable) >>> 0)
      .f32(0.35);
    return this.pad(8);
  }
  variable(s: string) {
    this.u32(crc32(s) >>> 0);
    this.b.push(s.length, 1, ...[...s].map((c) => c.charCodeAt(0)));
    return this.pad(4);
  }
  /** Animation-set entry: `02 00 CF C0 23 71 05 78 00 0A <from> 00 0A <to> f32 0.2 00`. */
  entry(from: bigint, to: bigint) {
    this.b.push(0x02, 0x00, 0xcf, 0xc0, 0x23, 0x71, 0x05, 0x78, 0x00, 0x0a);
    this.u64(from);
    this.b.push(0x00, 0x0a);
    this.u64(to);
    this.f32(0.2);
    this.b.push(0);
    return this;
  }
  bytes() {
    return Uint8Array.from(this.b);
  }
}

describe('animation sets', () => {
  it('reads every from → to pair', () => {
    const p = new Rec()
      .pad(3)
      .entry(0x6a128f4cn, 0x57ec2fcf6n)
      .pad(5)
      .entry(0x6c327547n, 0x57ec2fcf2n)
      .bytes();
    expect(parseAnimSet(p)).toEqual([
      [0x6a128f4cn, 0x57ec2fcf6n],
      [0x6c327547n, 0x57ec2fcf2n],
    ]);
    expect(parseAnimSet(new Rec().pad(40).bytes())).toEqual([]);
  });

  it('picks the set sharing most clips with the appearance (ties: smaller, then lower uid)', () => {
    const sets = new Map<bigint, [bigint, bigint][]>([
      [
        10n,
        [
          [1n, 101n],
          [2n, 102n],
          [3n, 103n],
        ],
      ],
      [
        11n,
        [
          [1n, 101n],
          [2n, 102n],
        ],
      ],
      [
        12n,
        [
          [1n, 201n],
          [2n, 202n],
          [3n, 203n],
        ],
      ],
      [
        13n,
        [
          [1n, 101n],
          [4n, 104n],
        ],
      ],
    ]);
    const byTo = new Map<bigint, bigint[]>();
    for (const [uid, pairs] of sets) for (const [, to] of pairs) byTo.set(to, [...(byTo.get(to) ?? []), uid]);
    const idx = { sets, byTo };
    expect(pickAnimSet([101n, 102n, 103n, 999n], idx)?.uid).toBe(10n);
    expect(pickAnimSet([101n, 102n], idx)?.uid).toBe(11n);
    expect(pickAnimSet([201n, 202n], idx)?.uid).toBe(12n);
    expect(pickAnimSet([101n, 104n], idx)?.uid).toBe(13n);
    // one shared clip is not enough
    expect(pickAnimSet([104n], idx)).toBeUndefined();
    expect(pickAnimSet([], idx)).toBeUndefined();
  });

  it('maps placeholders to roles, first pair per role', () => {
    expect(
      weaponRoles([
        [0x6a128f4cn, 1n],
        [0x6c327547n, 2n],
        [0x5b946b93n, 3n],
        [0x5b94678bn, 4n],
        [0x5b9464cen, 5n],
        [0xbbe535ecn, 6n],
        [0x6a128f4cn, 7n],
        [0x7568227dn, 8n],
        [0x94a44ddbn, 9n],
      ]),
    ).toEqual({ hip: 1n, ads: 2n, reload: 3n, tactical: 4n, fireHip: 5n, fireAds: 6n, draw: 9n });
    // a one-handed pistol set: no rifle bases, only its own fire / reload clips
    expect(
      weaponRoles([
        [0x10b180b69n, 1n],
        [0x5b946b93n, 2n],
        [0xbbe535ecn, 3n],
        [0x6d763671n, 4n],
        [0x5b9464cen, 5n],
      ]),
    ).toEqual({ reload: 2n, fireAds: 3n, fireHip: 5n });
    expect(new Set(FP_WEAPON_ROLES.values()).size).toBe(7);
  });

  it('maps the FP gadget machine placeholders to item roles (unit 58)', () => {
    // Ash's claymore set (deployable) and the nitro cell set (throwable), first pair per role
    expect(
      itemRoles([
        [0x6d761c9fn, 1n],
        [0x6d761cabn, 2n],
        [0x762262n, 3n],
        [0xb1c599c9n, 4n],
        [0x94d940b8n, 5n],
        [0x94d940c0n, 6n],
        [0x654ec1a5n, 7n],
        [0x762262n, 8n],
      ]),
    ).toEqual({ equip: 1n, hold: 2n, deploy: 3n, deployCrouch: 4n, toDeploy: 5n, fromDeploy: 6n });
    expect(
      itemRoles([
        [0x7624e7n, 1n],
        [0x7624f3n, 2n],
        [0x7624ebn, 3n],
        [0x7624efn, 4n],
        [0x329604405n, 5n],
        [0x94a45126n, 6n],
      ]),
    ).toEqual({ equip: 1n, hold: 2n, throw: 3n, throwLow: 4n, throwProne: 5n, trigger: 6n });
    // weapon placeholders are not item roles and vice versa
    for (const k of FP_ITEM_ROLES.keys()) expect(FP_WEAPON_ROLES.has(k)).toBe(false);
    expect(Object.keys(FP_DRONE_CLIPS)).toEqual(['equip', 'hold', 'throw']);
    expect(Object.keys(FP_PHONE_CLIPS)).toEqual(['equip', 'hold', 'unequip']);
  });

  it('maps the 3P action machines placeholders to third-person item roles (unit 61)', () => {
    // Ash's claymore set 0xBD168A428 and Tubarão's canister set 0x5D5EB3BDB3 (3P pairs, first per role)
    expect(
      tpItemRoles([
        [0x6d761c9fn, 1n],
        [0x654ec1a5n, 0x909e05536n],
        [0x76225cn, 0x909e05252n],
        [0x654ed34an, 0x909e05256n],
        [0x654ed346n, 0x909e05256n],
        [0x2354181c07n, 0x30acf6da40n],
        [0x30acf6cc1bn, 0x30acf6dbacn],
        [0x2354181c07n, 9n],
      ]),
    ).toEqual({
      equip: 0x909e05536n,
      deploy: 0x909e05252n,
      deployCrouch: 0x909e05256n,
      deployProne: 0x909e05256n,
      aim: 0x30acf6da40n,
      aimCrouch: 0x30acf6dbacn,
    });
    expect(
      tpItemRoles([
        [0x10c70b84c9n, 0x5d5eb3c505n],
        [0x10c70b84cen, 0x5d5eb3c50cn],
      ]),
    ).toEqual({ throw: 0x5d5eb3c505n, throwLow: 0x5d5eb3c50cn });
    // a throwable keeps its own throws; one whose set leaves them alone (nitro cell set 0xBD168A40E) gets
    // the machine's; a set without 3P clips (and a non-throwable) gets none
    const canister: [bigint, bigint][] = [
      [0x2354181c07n, 0x5d5eb3c4f0n],
      [0x10c70b84c9n, 0x5d5eb3c505n],
    ];
    expect(tpItemRoles(canister, true)).toEqual({
      aim: 0x5d5eb3c4f0n,
      throw: 0x5d5eb3c505n,
      throwLow: 0x10c70b84cen,
    });
    const nitro: [bigint, bigint][] = [
      [0x2354181c07n, 0x39f6fa11d7n],
      [0x61240c63n, 0x2bc17ee4n],
    ];
    expect(tpItemRoles(nitro, true)).toEqual({ aim: 0x39f6fa11d7n, ...TP_THROW_CLIPS });
    expect(tpItemRoles(nitro)).toEqual({ aim: 0x39f6fa11d7n });
    expect(tpItemRoles([[0x7624e7n, 1n]], true)).toEqual({});
    for (const u of Object.values(TP_THROW_CLIPS)) expect(TP_ITEM_ROLES.has(u as bigint)).toBe(true);
    // 3P placeholders are neither FP item nor weapon roles
    for (const k of TP_ITEM_ROLES.keys()) {
      expect(FP_ITEM_ROLES.has(k)).toBe(false);
      expect(FP_WEAPON_ROLES.has(k)).toBe(false);
    }
    expect(TP_PHONE_CLIPS).toEqual({ hold: 0x254ccde3n, holdProne: 0x3296094f8n });
  });

  it('collects clip refs once each', () => {
    const p = new Rec().u64(0x200000n).u64(0x300000n).u64(0x200000n).u64(5n).bytes();
    const clips = new Set([0x200000n, 0x300000n, 5n]);
    expect(clipRefsOf(p, (u) => clips.has(u))).toEqual([0x200000n, 0x300000n]);
  });
});

describe('FP machines', () => {
  it('owns clips by the next state name and picks the melee clips', () => {
    const r = new Rec();
    // Knife_Start lists two clips before its name (no direct name for the first)
    r.clip(0x7568227dn).clip(0x7568227en).name('Knife_Start');
    r.clip(0x75682285n).name('Knife_Missed');
    r.clip(0x5974c62796n).name('Punch_Hit');
    r.clip(0x5974c6278fn).name('Punch_Missed');
    r.clip(0x999n).name('Idle');
    const clips = new Set([0x7568227dn, 0x7568227en, 0x75682285n, 0x5974c62796n, 0x5974c6278fn, 0x999n]);
    const isClip = (u: bigint) => clips.has(u);
    const p = r.bytes();
    expect(clipOwners(p, isClip).slice(0, 2)).toEqual([
      { clip: 0x7568227dn, state: 'Knife_Start' },
      { clip: 0x7568227en, state: 'Knife_Start' },
    ]);
    const m = fpMeleeClips(p, isClip);
    const of = (kind: string, outcome: string) =>
      m.find((x) => x.kind === kind && x.outcome === outcome)?.clip;
    expect(of('knife', 'hit')).toBe(0x7568227dn);
    expect(of('knife', 'miss')).toBe(0x75682285n);
    expect(of('punch', 'hit')).toBe(0x5974c62796n);
    expect(of('punch', 'miss')).toBe(0x5974c6278fn);
    expect(m).toHaveLength(4);
  });

  it('reads the sprint gate from the Sprint states conditions', () => {
    const r = new Rec();
    r.floatCond(4.5, 'PawnSpeed_Speed').name('Sprint_Start');
    r.floatCond(4.5, 'PawnSpeed_Speed').name('Sprint_Start_Left');
    r.floatCond(0.2, 'PawnSpeed_Speed').name('Walk');
    r.floatCond(9.9, 'PawnSpeed_Other').name('Sprint_Fast');
    r.floatCond(3.2, 'PawnSpeed_Speed').name('Sprint_Crouch');
    r.variable('PawnSpeed_Speed').variable('PawnSpeed_Other');
    expect(fpSprintSpeed(r.bytes())).toBe(4.5);
    const none = new Rec().floatCond(4.5, 'PawnSpeed_Speed').name('Sprint_Start');
    expect(fpSprintSpeed(none.bytes())).toBeUndefined();
  });
});

describe('clip events', () => {
  it('lists the non-zero keys of the event curve in time order', () => {
    const track = (bone: number, kind: 'u64' | 'pos', ticks: number[], values: number[]) => ({
      bone,
      code: 0,
      kind,
      ticks: Uint16Array.from(ticks),
      values: Float64Array.from(values),
      stored: values.length,
    });
    const c = {
      tracks: [
        track(CURVE_EVENTS, 'u64', [0, 240, 120], [0, 0, 54525971, 0, 7, 0]),
        track(0x1234, 'pos', [0], [1, 2, 3]),
      ],
    } as unknown as AnimClip;
    expect(clipEvents(c)).toEqual([
      { tick: 120, id: 7 },
      { tick: 240, id: 54525971 },
    ]);
  });
});

describe('3P weapon clips (unit 64)', () => {
  it('takes the set substitute of each 3P placeholder, else the placeholder', () => {
    const r = tpWeaponRoles([
      [0x224c47d2ffn, 0x23541bad9en],
      [0x6a128f4cn, 0x57ec2fcf6n],
      [0x235418a05bn, 0x29c0fcc45cn],
    ]);
    expect(r.ready).toBe(0x23541bad9en);
    expect(r.leanRight).toBe(0x29c0fcc45cn);
    expect(r.readyProne).toBe(TP_WEAPON_CLIPS.readyProne);
    expect(r.adsOffset).toBe(0x60946d67bcn);
    expect(tpWeaponRoles([])).toEqual(TP_WEAPON_CLIPS);
  });

  it('unit 68: holster, draw and the one-handed sweep from the set, the shield sweep only when replaced', () => {
    // Blitz's P12 set 0xBD168A2D5 replaces the one-handed sweep; a pistol set the draw (thigh draw)
    const r = tpWeaponRoles([
      [0x23541b7c6bn, 0x243ca791ben],
      [0xbdbcb106n, 0xbdbcb0fen],
      [0xbdbcb0fan, 0x6688b7f236n],
    ]);
    expect(r.oneHand).toBe(0x243ca791ben);
    expect(r.draw).toBe(0xbdbcb0fen);
    expect(r.holsterPistol).toBe(0x6688b7f236n);
    expect(r.holster).toBe(0xbdbcb102n);
    expect(r.drawShield).toBe(0x3dee7f0680n);
    expect(TP_SET_ONLY.has('oneHand')).toBe(true);
    expect(TP_SET_ONLY.has('draw')).toBe(false);
  });

  it('reads the mirror table entries (type 0x0C8755FC: hash, mirror hash, mode)', () => {
    const b: number[] = [];
    const u32 = (v: number) => {
      for (let i = 0; i < 4; i++) b.push((v >>> (8 * i)) & 0xff);
    };
    const entry = (a: string, m: string, mode: number) => {
      b.push(0x41, 0x00, 0xf8, 0xfb, 0, 0, 0, 0);
      u32(0x0c8755fc);
      u32(crc32(a));
      u32(crc32(m));
      u32(mode);
    };
    for (let i = 0; i < 7; i++) b.push(i);
    entry('Hips', 'Hips', 2);
    entry('LeftHand', 'RightHand', 4);
    expect(parseMirrorTable(Uint8Array.from(b))).toEqual([
      [crc32('Hips') >>> 0, crc32('Hips') >>> 0, 2],
      [crc32('LeftHand') >>> 0, crc32('RightHand') >>> 0, 4],
    ]);
    expect(parseMirrorTable(new Uint8Array(40))).toEqual([]);
  });
});
