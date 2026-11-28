import { describe, expect, it } from 'vitest';
import {
  joinSurfaceRecords,
  parseDecalSet,
  parseImpactFx,
  parseObjectSound,
  parseSoundSwitch,
  SURFACE_CLASS,
  type SurfaceRecords,
  WWISE_ID_MARKER,
  wwiseIdsAfterMarker,
} from './surfaces';

/** Little-endian byte builder for synthetic payloads (layouts as in surfaces.ts). */
class Bytes {
  b: number[] = [];
  u8(...x: number[]) {
    this.b.push(...x);
    return this;
  }
  u16(x: number) {
    return this.u8(x & 0xff, (x >>> 8) & 0xff);
  }
  u32(x: number) {
    return this.u8(x & 0xff, (x >>> 8) & 0xff, (x >>> 16) & 0xff, (x >>> 24) & 0xff);
  }
  u64(x: bigint) {
    return this.u32(Number(x & 0xffffffffn)).u32(Number(x >> 32n));
  }
  marker(id: number) {
    return this.u32(WWISE_ID_MARKER).u32(id);
  }
  done() {
    return new Uint8Array(this.b);
  }
}

const GROUP = 477349753;
const soundSwitch = (state: number) =>
  new Bytes()
    .u32(SURFACE_CLASS.soundSwitch)
    .u8(0, 0, 0xf8, 0xfb)
    .u32(0)
    .u32(0x437d2abe)
    .u32(0)
    .u32(0)
    .marker(state)
    .u32(0)
    .u32(0)
    .marker(GROUP)
    .marker(0)
    .marker(0)
    .done();
const impactFx = (sw: bigint, set: bigint) =>
  new Bytes()
    .u32(SURFACE_CLASS.impactFx)
    .u64(sw)
    .u64(0x5d162a39n)
    .u64(set)
    .u64(0x2ceaa12d4n)
    .u32(0)
    .u32(0)
    .done();
const decalSet = (...decals: bigint[]) => {
  const b = new Bytes().u32(SURFACE_CLASS.decalSet);
  for (const d of decals) b.u64(d);
  return b.done();
};
/** Object sound component: header (u32 n) then per slot `u32 1, u16 slot, F8 FB, …, marker + event`. */
const objectSound = (...slots: [number, number][]) => {
  const b = new Bytes().u32(SURFACE_CLASS.objectSound).u32(slots.length).u8(0xf8, 0xfb).u32(0);
  for (const [slot, ev] of slots)
    b.u32(1).u16(slot).u8(0xf8, 0xfb).u32(0).u32(0xa26278fd).u32(0).u32(0).marker(ev).u32(0);
  return b.done();
};
const objectSet = (...comps: bigint[]) => {
  const b = new Bytes().u32(SURFACE_CLASS.objectSoundSet).u32(comps.length);
  for (const c of comps) b.u8(0, 0xf8, 0xfb).u32(0).u64(c).u32(0);
  return b.done();
};

describe('surface payload parsers', () => {
  it('reads marker-prefixed Wwise ids and the sound switch [state, group]', () => {
    const p = soundSwitch(2512728136);
    expect(wwiseIdsAfterMarker(p)).toEqual([2512728136, GROUP, 0, 0]);
    expect(parseSoundSwitch(p)).toEqual({ stateId: 2512728136, groupId: GROUP });
    expect(parseSoundSwitch(new Bytes().marker(5).done())).toBeUndefined();
  });

  it('reads the impact FX entry and the decal set', () => {
    expect(parseImpactFx(impactFx(0x613b72f1fn, 0xa67ffee5n))).toEqual({
      switchUid: 0x613b72f1fn,
      decalSetUid: 0xa67ffee5n,
    });
    expect(parseImpactFx(new Uint8Array(12))).toBeUndefined();
    expect(parseDecalSet(decalSet(0x24d7f5f44n, 0x24d7f5f45n, 0n))).toEqual([0x24d7f5f44n, 0x24d7f5f45n]);
  });

  it('reads object sound slots and drops empty events', () => {
    expect(parseObjectSound(objectSound([1, 111], [2, 0], [3, 333]))).toEqual([
      { slot: 1, eventId: 111 },
      { slot: 3, eventId: 333 },
    ]);
  });
});

describe('joinSurfaceRecords', () => {
  const rec = (kind: number, payload: Uint8Array) => ({ kind, payload });
  const r: SurfaceRecords = {
    records: new Map([
      [0x10n, rec(SURFACE_CLASS.soundSwitch, soundSwitch(1000))],
      [0x11n, rec(SURFACE_CLASS.soundSwitch, soundSwitch(2000))],
      // a switch of another group is never the surface material
      [0x12n, rec(SURFACE_CLASS.soundSwitch, new Bytes().marker(9).marker(42).done())],
      [0x20n, rec(SURFACE_CLASS.decalSet, decalSet(0x24d7f5f44n, 0x24d7f5f45n))],
      [0x21n, rec(SURFACE_CLASS.decalSet, decalSet(0x2c339e262n))],
      [0x22n, rec(SURFACE_CLASS.decalSet, decalSet(0x200000001n))],
      [0x30n, rec(SURFACE_CLASS.impactFx, impactFx(0x10n, 0x20n))],
      [0x31n, rec(SURFACE_CLASS.impactFx, impactFx(0x11n, 0x21n))],
      [0x32n, rec(SURFACE_CLASS.impactFx, impactFx(0x12n, 0x22n))],
      // FX entry pointing at a missing decal set: ignored
      [0x33n, rec(SURFACE_CLASS.impactFx, impactFx(0x10n, 0x99n))],
      [0x40n, rec(SURFACE_CLASS.objectSound, objectSound([1, 7001], [5, 7005]))],
      [0x41n, rec(SURFACE_CLASS.objectSound, objectSound([1, 8001]))],
      [0x42n, rec(SURFACE_CLASS.objectSound, objectSound([2, 0]))],
      [0x50n, rec(SURFACE_CLASS.objectSoundSet, objectSet(0x41n, 0x40n))],
    ]),
    entityRefs: new Map([
      [441825224559n, [0x50n]],
      [441825228635n, [0x40n, 0x50n]],
      [7n, [0x42n]],
    ]),
  };
  const j = joinSurfaceRecords(r);

  it('maps decal types (low 32 bits, upper-case hex) to the material state of the majority group', () => {
    expect(j.groupId).toBe(GROUP);
    expect(j.impactTypes).toEqual({ '4D7F5F44': 1000, '4D7F5F45': 1000, C339E262: 2000 });
    expect(j.stats).toMatchObject({ impactFx: 4, soundSwitches: 3, decalSets: 3, states: 2, objectSets: 1 });
  });

  it('joins entities to object sound components directly and through component sets', () => {
    expect(j.objects.map((o) => o.uid)).toEqual(['40', '41']); // the component without events is dropped
    expect(j.entities).toEqual({ '441825224559': [0, 1], '441825228635': [0, 1] });
  });
});
