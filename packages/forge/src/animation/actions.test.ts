/**
 * Unit 51: death / DBNO / revive machines read from synthetic state-machine records (post-order names
 * after their clips, transition conditions, variable table) and the death clip landing measurement.
 */
import { crc32 } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  classifyDbno,
  classifyDeaths,
  deathParams,
  findMachines,
  floatConditions,
  machineVariables,
  measureFall,
  scopeOf,
  stateGroups,
  stateNames,
} from './actions';
import type { AnimClip } from './clip';
import { KIND_STATE_MACHINE } from './graph';

/** Writes a record: `clip(uid)` = `0A <u64>`, `name(s)` = `FF FF FF FF <len> 01 <s>`, padding between. */
class Rec {
  private b: number[] = [0, 0, 0, 0];
  readonly clips = new Set<bigint>();
  pad(n = 44) {
    for (let i = 0; i < n; i++) this.b.push(0x11);
    return this;
  }
  clip(uid: bigint) {
    this.clips.add(uid);
    this.b.push(0x0a);
    for (let i = 0n; i < 8n; i++) this.b.push(Number((uid >> (8n * i)) & 0xffn));
    return this.pad();
  }
  name(s: string) {
    this.b.push(0xff, 0xff, 0xff, 0xff, s.length, 1, ...[...s].map((c) => c.charCodeAt(0)));
    return this.pad(8);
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
  bytes() {
    return Uint8Array.from(this.b);
  }
}

/** A cut-down death machine in the game's layout (post-order: children, then the parent's name). */
function deathRecord(): Rec {
  const r = new Rec();
  // Explosion > Stand_and_Crouch > {Back, Front}
  r.clip(0x101n).clip(0x102n).name('Back');
  r.clip(0x103n).name('Front');
  r.name('Stand_and_Crouch').name('Explosion');
  // Melee > DefaultDeath
  r.clip(0x6c3254ddn).name('DefaultDeath').name('Melee');
  // Shotgun > {Left}
  r.clip(0x201n).clip(0x201n).name('Left').name('Shotgun');
  // Bullets > StandingStill > Standing {UpperBody, Head, Legs}; Crouch > Cr_Back > {Head, Leg}
  r.clip(0x301n).clip(0x302n).name('UpperBody_Randomized');
  r.clip(0x311n).name('Head_Randomized');
  r.clip(0x321n).name('Legs_Randomized');
  r.name('Standing');
  r.clip(0x331n).name('Head');
  r.clip(0x332n).name('Leg');
  r.name('Cr_Back').name('Crouch').name('StandingStill');
  // Bullets > Moving > death_Forward {Fast, Slow}, death_Backward {Slow}, Reorient_Front
  r.clip(0x401n).name('Fast');
  r.clip(0x402n).name('Slow');
  r.floatCond(3.01, 'PawnSpeed_CachedHighSpeed').name('death_Forward');
  r.clip(0x403n).name('Slow').name('death_Backward');
  r.clip(0x404n).name('Reorient_Front');
  r.floatCond(90, 'PawnRotation_Move_yaw').floatCond(-90, 'PawnRotation_Move_yaw').name('Moving');
  r.floatCond(1.5, 'PawnSpeed_CachedHighSpeed').name('Bullets');
  // BearTrap (not a death of the replay), Incapacitated > {Back, Front}, lying deaths
  r.clip(0x501n).name('BearTrap').name('BearTrap');
  r.clip(0x6c3254ddn).name('Head').name('Other');
  r.clip(0x601n).name('Back');
  r.clip(0x601n).name('kcaB');
  r.clip(0x602n).name('Front').name('Incapacitated');
  r.clip(0x701n).name('Prone');
  r.clip(0x702n).name('Prone_Back').name('Prone_NoDeathAnims');
  r.variable('PawnSpeed_CachedHighSpeed').variable('PawnRotation_Move_yaw').variable('HitReaction_HitSide');
  return r;
}

describe('state machine records', () => {
  it('groups clips under the name that follows them; ancestors are later names', () => {
    const r = deathRecord();
    const p = r.bytes();
    const { names, groups } = stateGroups(p, (u) => r.clips.has(u));
    expect(stateNames(p)[0].name).toBe('Back');
    const back = groups[0];
    expect(back.name).toBe('Back');
    expect(back.clips).toEqual([0x101n, 0x102n]);
    expect(groups.find((g) => g.name === 'Stand_and_Crouch')?.clips).toEqual([]);
    expect(scopeOf(names, back.index, new Set(['Explosion', 'Melee']))).toBe('Explosion');
  });

  it('reads the variable table (CRC32 names) and float conditions; death thresholds', () => {
    const p = deathRecord().bytes();
    const vars = machineVariables(p);
    expect(vars.get('PawnSpeed_CachedHighSpeed')).toBe(crc32('PawnSpeed_CachedHighSpeed') >>> 0);
    expect(floatConditions(p, vars.get('PawnRotation_Move_yaw') ?? 0)).toEqual([90, -90]);
    const dp = deathParams(p);
    expect(dp?.moving).toBeCloseTo(1.5, 3);
    expect(dp?.fast).toBeCloseTo(3.01, 3);
    expect(dp?.backward).toBe(90);
    expect(deathParams(new Uint8Array(64))).toBeUndefined();
  });

  it('classifies the death machine by branch, posture, side, zone and motion', () => {
    const r = deathRecord();
    const { names, groups } = stateGroups(r.bytes(), (u) => r.clips.has(u));
    const d = classifyDeaths(names, groups);
    const of = (uid: number) => d.filter((e) => e.uid === BigInt(uid));
    expect(of(0x101)[0]).toMatchObject({ cause: 'explosion', side: 'back', state: 'Back/Explosion' });
    expect(of(0x6c3254dd)[0]).toMatchObject({ cause: 'melee' });
    // a clip listed twice in one random group is one entry
    expect(of(0x201)).toHaveLength(1);
    expect(of(0x201)[0]).toMatchObject({ cause: 'shotgun', side: 'left' });
    expect(of(0x302)[0]).toMatchObject({
      cause: 'bullet',
      posture: 'stand',
      zone: 'upperBody',
      motion: 'still',
    });
    expect(of(0x311)[0]).toMatchObject({ zone: 'head', posture: 'stand' });
    expect(of(0x321)[0]).toMatchObject({ zone: 'legs' });
    expect(of(0x331)[0]).toMatchObject({ posture: 'crouch', side: 'back', zone: 'head' });
    expect(of(0x331)[0].state).toBe('Head/Cr_Back/Crouch/StandingStill/Bullets');
    expect(of(0x332)[0]).toMatchObject({ posture: 'crouch', side: 'back', zone: 'legs' });
    expect(of(0x401)[0]).toMatchObject({ cause: 'bullet', motion: 'fast' });
    expect(of(0x402)[0]).toMatchObject({ motion: 'slow' });
    expect(of(0x403)[0]).toMatchObject({ motion: 'backward' });
    // turn transitions, the bear trap and the incapacitated Head (DefaultDeath) are not deaths here
    expect(of(0x404)).toHaveLength(0);
    expect(of(0x501)).toHaveLength(0);
    expect(of(0x6c3254dd)).toHaveLength(1);
    expect(of(0x601)).toEqual([expect.objectContaining({ posture: 'dbno', side: 'back' })]);
    expect(of(0x602)[0]).toMatchObject({ posture: 'dbno', side: 'front' });
    expect(of(0x701)[0]).toMatchObject({ posture: 'prone' });
    expect(of(0x701)[0].cause).toBeUndefined();
    expect(of(0x702)[0]).toMatchObject({ posture: 'proneBack' });
  });

  it('classifies the DBNO entries, idle, crawl and the revived player', () => {
    const db = new Rec();
    // the plain DBNO entry (by hit side) is not used; Entry_Oriented per posture is
    db.clip(0x801n).name('Front').name('Stand').name('DBNO');
    db.clip(0x811n).clip(0x812n).name('Stand');
    db.clip(0x821n).name('Crouch');
    db.clip(0x831n).name('Prone_Back');
    db.clip(0x841n).name('Prone_Belly').name('Prone').name('Entry_Oriented').name('Entry');
    db.clip(0x851n).name('Idle_BackLt').name('BasePose');
    db.clip(0x861n).name('Forward');
    db.clip(0x862n).name('Backward');
    db.clip(0x863n).name('Leftward');
    db.clip(0x864n).name('Rightward').name('Nav_BackLt').name('Nav');
    const rv = new Rec();
    rv.clip(0x901n).name('Incapacitated_Revive_Slave').name('Front_Pose');
    rv.clip(0x902n).name('Incapacitated_Revive_Slave').name('Back_Pose');
    const isClip = (u: bigint) => db.clips.has(u) || rv.clips.has(u);
    const e = classifyDbno(stateGroups(db.bytes(), isClip), stateGroups(rv.bytes(), isClip));
    const pick = (a: string) =>
      e.filter((x) => x.action === a).map((x) => [Number(x.uid), x.posture ?? x.dir]);
    expect(pick('dbnoEntry')).toEqual([
      [0x811, 'stand'],
      [0x812, 'stand'],
      [0x821, 'crouch'],
      [0x831, 'proneBack'],
      [0x841, 'prone'],
    ]);
    expect(pick('dbnoIdle')).toEqual([[0x851, undefined]]);
    expect(pick('dbnoCrawl')).toEqual([
      [0x861, 0],
      [0x862, 180],
      [0x863, -90],
      [0x864, 90],
    ]);
    expect(pick('revive')).toEqual([[0x902, undefined]]);
    expect(classifyDbno(undefined, undefined)).toEqual([]);
  });

  it('finds moved machines by their state names in one scan', () => {
    const r = deathRecord();
    const p = r.bytes();
    let scans = 0;
    const src = {
      read: () => undefined,
      stateMachines: (fn: (uid: bigint, payload: Uint8Array) => void) => {
        scans++;
        fn(7n, new Uint8Array(8));
        fn(9n, p);
      },
    };
    const m = findMachines(src, {
      death: { uid: 1n, names: ['UpperBody_Randomized', 'Cr_Back'] },
      dbno: { uid: 2n, names: ['Idle_BackLt'] },
    });
    expect(m.death?.uid).toBe(9n);
    expect(m.dbno).toBeUndefined();
    expect(scans).toBe(1);
    const known = findMachines(
      { read: (u) => (u === 1n ? { kind: KIND_STATE_MACHINE, payload: p } : undefined) },
      { death: { uid: 1n, names: ['Cr_Back'] } },
    );
    expect(known.death?.uid).toBe(1n);
  });
});

describe('death clip landing', () => {
  it('Hips travel heading, distance and rest height', () => {
    const c = {
      duration: 1,
      tracks: [
        {
          bone: crc32('Hips') >>> 0,
          kind: 'pos',
          ticks: Uint16Array.from([0, 120]),
          values: Float64Array.from([0, 0, 0.95, 0.3, -0.3, 0.15]),
        },
      ],
    } as unknown as AnimClip;
    const m = measureFall(c);
    expect(m.fall).toBeCloseTo(135, 1);
    expect(m.travel).toBeCloseTo(0.424, 3);
    expect(m.rest).toBeCloseTo(0.15, 3);
    expect(measureFall({ duration: 1, tracks: [] } as unknown as AnimClip)).toEqual({
      fall: 0,
      travel: 0,
      rest: 0,
    });
  });
});
