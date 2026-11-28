import type { DestructionEvent, MiscObject, RoundData } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import {
  buildDecalModel,
  DecalTimeline,
  decalFromMisc,
  decalSeed,
  deviceMovedAfter,
  FALLBACK_SCALE,
  fadeAlpha,
} from './model';

const IMPACT = { k: 2, type: '4D7F5F4A' }; // concrete bullet impact
const BLOOD = { k: 3, type: 'F51CEB4C' };
const TIMED = { k: 93, type: '1F866913' };
const uid = (k: number, t: string) => ((BigInt(k) << 32n) | BigInt(`0x${t}`)).toString();

function misc(
  t: number,
  pos: [number, number, number],
  o: Partial<MiscObject> & { d?: Record<string, number | string> } = {},
): MiscObject {
  const { d, ...rest } = o;
  return { kind: 'impact', t, pos, data: { ...IMPACT, nx: 1, ny: 0, nz: 0, size: 0.05, ...d }, ...rest };
}

type R = Pick<RoundData, 'events' | 'misc' | 'devices' | 'tracks'>;
const round = (o: Partial<R>): R => ({ events: [], misc: [], devices: [], tracks: [], ...o });
const destr = (t: number, o: Partial<DestructionEvent>): DestructionEvent =>
  ({ kind: 'destruction', t, action: 'break', ...o }) as DestructionEvent;

describe('decalFromMisc', () => {
  it('reads definition uid, position, unit normal, optional tangent / scale', () => {
    const d = decalFromMisc(misc(3, [1, 2, 3], { d: { nx: 0, ny: 0, nz: 1.5 }, entityId: '42' }));
    expect(d).toMatchObject({
      t: 3,
      def: uid(2, '4D7F5F4A'),
      pos: [1, 2, 3],
      normal: [0, 0, 1],
      target: '42',
    });
    expect(d?.scale).toEqual([1, 1]);
    expect(d?.scaleKnown).toBe(false);
    expect(d?.tangent).toBeUndefined();
    const b = decalFromMisc(
      misc(1, [0, 0, 0], { kind: 'blood', d: { ...BLOOD, bx: 0.1, by: 1, bz: 0, cu: 1.04, cv: 5.15 } }),
    );
    expect(b?.scale).toEqual([1.04, 5.15]);
    expect(b?.scaleKnown).toBe(true);
    // tangent orthogonalised against the normal (1, 0, 0) and normalised
    expect(b?.tangent?.[0]).toBeCloseTo(0, 6);
    expect(b?.tangent?.[1]).toBeCloseTo(1, 6);
  });

  it('falls back to corpus scale medians per definition without cu / cv', () => {
    const b = decalFromMisc(misc(1, [0, 0, 0], { kind: 'blood', d: { ...BLOOD } }));
    expect(b?.scale).toEqual(FALLBACK_SCALE[uid(3, 'F51CEB4C')]);
  });

  it('rejects other kinds and broken entries', () => {
    expect(decalFromMisc({ ...misc(1, [0, 0, 0]), kind: 'barricade' })).toBeUndefined();
    expect(decalFromMisc(misc(1, [0, 0, 0], { d: { nx: 0, ny: 0, nz: 0 } }))).toBeUndefined();
    expect(decalFromMisc(misc(1, [0, 0, 0], { d: { type: 'zz' } }))).toBeUndefined();
    expect(decalFromMisc({ kind: 'impact', t: 1, data: { ...IMPACT, nx: 1, ny: 0, nz: 0 } })).toBeUndefined();
  });

  it('seeds are stable and position / time dependent', () => {
    expect(decalSeed('1', [1, 2, 3], 4)).toBe(decalSeed('1', [1, 2, 3], 4));
    expect(decalSeed('1', [1, 2, 3], 4)).not.toBe(decalSeed('1', [1, 2, 3.01], 4));
  });
});

describe('buildDecalModel', () => {
  it('sorts by time (ties keep replay order) and skips pawn / device targets', () => {
    const m = buildDecalModel(
      round({
        misc: [
          misc(5, [0, 0, 0]),
          misc(1, [1, 0, 0]),
          misc(1, [2, 0, 0]),
          misc(2, [3, 0, 0], { entityId: '900' }), // pawn
          misc(2, [4, 0, 0], { entityId: '901' }), // drone
          { kind: 'barricade', t: 0, entityId: '7', data: { despawn: 9 } },
        ],
        tracks: [{ presence: [{ start: 0, pawnEntityId: '900' }] } as unknown as RoundData['tracks'][number]],
        devices: [
          { entityId: '901', kind: 'drone', t: new Float32Array([0]), pos: new Float32Array(3), spawn: 0 },
        ],
      }),
    );
    expect(m.decals.map((d) => d.pos[0])).toEqual([1, 2, 0]);
    expect(m.decals.map((d) => d.i)).toEqual([0, 1, 2]);
    expect(m.stats).toMatchObject({ entries: 5, decals: 3, pawnTargets: 1, deviceTargets: 1, invalid: 0 });
  });

  it('removes decals when their target breaks (no piece list), not before they appear', () => {
    const m = buildDecalModel(
      round({
        misc: [misc(2, [0, 0, 0], { entityId: '55' }), misc(12, [0, 0, 0], { entityId: '55' })],
        events: [destr(1, { target: '55' }), destr(10, { target: '55' })],
      }),
    );
    expect(m.decals[0]).toMatchObject({ t: 2, removeAt: 10, removedBy: 'break' });
    expect(m.decals[1].removeAt).toBe(Number.POSITIVE_INFINITY);
  });

  it('keeps decals on a partial (piece-list) break', () => {
    const m = buildDecalModel(
      round({
        misc: [misc(2, [0, 0, 0], { entityId: '55' })],
        events: [destr(5, { target: '55', pieces: [0] })],
      }),
    );
    expect(m.decals[0].removeAt).toBe(Number.POSITIVE_INFINITY);
  });

  it('removes decals inside a later hole, but not the rim of the hole its own shot made', () => {
    const hole = (t: number, pos: [number, number, number], radius: number) =>
      destr(t, { action: 'hole', target: '55', pos, radius });
    const m = buildDecalModel(
      round({
        misc: [
          misc(2, [0, 0, 0], { entityId: '55' }), // inside the t=8 hole
          misc(3, [0, 1, 0], { entityId: '55' }), // outside
          misc(4, [0, 2, 0], { entityId: '55' }), // own shot: 1 cm hole at the same time / place
        ],
        events: [hole(8, [0, 0.1, 0], 0.3), hole(4, [0, 2, 0], 0.01)],
      }),
    );
    expect(m.decals.map((d) => [d.removeAt, d.removedBy ?? null])).toEqual([
      [8, 'hole'],
      [Number.POSITIVE_INFINITY, null],
      [Number.POSITIVE_INFINITY, null],
    ]);
  });

  it('matches replay entity ids too (barricade despawn, destruction entityId)', () => {
    const m = buildDecalModel(
      round({
        misc: [
          misc(1, [0, 0, 0], { entityId: '7' }),
          { kind: 'barricade', t: 0, entityId: '7', data: { despawn: 6 } },
        ],
      }),
    );
    expect(m.decals[0]).toMatchObject({ removeAt: 6, removedBy: 'despawn' });
    const e = buildDecalModel(
      round({
        misc: [misc(1, [0, 0, 0], { entityId: '8' })],
        events: [destr(3, { target: '99', entityId: '8' })],
      }),
    );
    expect(e.decals[0].removeAt).toBe(3);
  });

  it('ends timed definitions after fade in + hold + out', () => {
    const lib = { defs: [{ uid: uid(93, '1F866913'), fade: { in: 0.25, hold: 1.25, out: 0.5 } }] } as never;
    const m = buildDecalModel(
      round({ misc: [misc(10, [0, 0, 0], { kind: 'decal', d: { ...TIMED } })] }),
      lib,
    );
    expect(m.decals[0].removeAt).toBeCloseTo(12, 6);
    expect(m.decals[0].removedBy).toBe('fade');
  });

  it('device decals (opt-in) go when the device moves or despawns', () => {
    const dev = {
      entityId: '901',
      kind: 'gadget' as const,
      t: new Float32Array([0, 1, 2, 3]),
      pos: new Float32Array([0, 0, 0, 0, 0, 0.05, 0, 0, 0.05, 1, 0, 0]),
      spawn: 0,
      despawn: 20,
    };
    const m = buildDecalModel(
      round({ misc: [misc(1.5, [0, 0, 0], { entityId: '901' })], devices: [dev] }),
      null,
      [],
      {
        deviceDecals: true,
      },
    );
    expect(m.decals[0]).toMatchObject({ removeAt: 3, removedBy: 'moved' });
    expect(deviceMovedAfter(dev, 3.5, [0, 0, 0])).toBeUndefined();
  });

  it('adds injected entries', () => {
    const m = buildDecalModel(round({ misc: [misc(1, [0, 0, 0])] }), null, [misc(0.5, [9, 9, 9])]);
    expect(m.decals.map((d) => d.pos[0])).toEqual([9, 0]);
  });
});

describe('DecalTimeline', () => {
  const decals = buildDecalModel(
    round({
      misc: [
        misc(1, [0, 0, 0], { entityId: '1' }),
        misc(2, [1, 0, 0]),
        misc(3, [2, 0, 0]),
        misc(4, [3, 0, 0]),
      ],
      events: [destr(3.5, { target: '1' })],
    }),
  ).decals;

  it('is exact in both seek directions', () => {
    const tl = new DecalTimeline(decals);
    expect(tl.visibleAt(0.5)).toEqual([]);
    expect(tl.visibleAt(1)).toEqual([0]);
    expect(tl.visibleAt(3.2)).toEqual([0, 1, 2]);
    expect(tl.visibleAt(3.5)).toEqual([1, 2]); // removed at the break
    expect(tl.visibleAt(100)).toEqual([1, 2, 3]);
    expect(tl.visibleAt(1.5)).toEqual([0]); // seek back
    expect(tl.visibleAt(Number.NaN)).toEqual([]);
  });

  it('keeps only the newest `cap` decals', () => {
    const tl = new DecalTimeline(decals, 2);
    expect(tl.visibleAt(3.2)).toEqual([1, 2]);
    expect(tl.visibleAt(100)).toEqual([2, 3]);
  });

  it('key changes exactly when the visible set does', () => {
    const tl = new DecalTimeline(decals);
    const key = (t: number) => tl.keyAt(t);
    expect(key(1.2)).toBe(key(1.9));
    expect(key(1.9)).not.toBe(key(2));
    expect(key(3.4)).not.toBe(key(3.5));
    expect(key(50)).toBe(key(500));
  });

  it('scales to a full round', () => {
    const many = buildDecalModel(
      round({ misc: Array.from({ length: 5000 }, (_, i) => misc(i * 0.05, [i, 0, 0])) }),
    ).decals;
    const tl = new DecalTimeline(many, 2048);
    const t0 = performance.now();
    let n = 0;
    for (let t = 0; t < 250; t += 0.5) n += tl.visibleAt(t).length;
    expect(n).toBeGreaterThan(0);
    expect(tl.visibleAt(1000)).toHaveLength(2048);
    expect(tl.visibleAt(1000)[2047]).toBe(4999);
    expect(performance.now() - t0).toBeLessThan(500);
  });
});

describe('fadeAlpha', () => {
  const f = { in: 0.25, hold: 1.25, out: 0.5 };
  it('fades in, holds, fades out', () => {
    expect(fadeAlpha(10, undefined, 99)).toBe(1);
    expect(fadeAlpha(10, f, 9)).toBe(0);
    expect(fadeAlpha(10, f, 10.125)).toBeCloseTo(0.5, 6);
    expect(fadeAlpha(10, f, 11)).toBe(1);
    expect(fadeAlpha(10, f, 11.75)).toBeCloseTo(0.5, 6);
    expect(fadeAlpha(10, f, 13)).toBe(0);
  });
});
