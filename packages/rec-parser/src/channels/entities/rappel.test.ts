import { quatFromYawPitch } from '@r6/shared';
import { corpusRounds, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { PacketStream } from '../../core/PacketStream';
import { ENTITY_CLASS_SPAWN, ENTITY_CLASS_UPDATE, type EntityUpdate } from '../../core/rawTransforms';
import { decodePossession } from '../possession';
import { roundContext } from './cli';
import { decodePawns } from './index';
import { matchHooks, RAPPEL, RappelHookScan, rappelSpans } from './rappel';

type V = [number, number, number];
const cross = (a: V, b: V): V => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

/** Quaternion (x, y, z, w) of the frame whose +Y is `fwd` and +Z is `up` (orthonormal). */
function quatFrame(fwd: V, up: V): number[] {
  const r = cross(fwd, up);
  // columns r, fwd, up
  const m00 = r[0];
  const m11 = fwd[1];
  const m22 = up[2];
  const tr = m00 + m11 + m22;
  let x: number;
  let y: number;
  let z: number;
  let w: number;
  if (tr > 0) {
    const s = 2 * Math.sqrt(tr + 1);
    w = s / 4;
    x = (fwd[2] - up[1]) / s;
    y = (up[0] - r[2]) / s;
    z = (r[1] - fwd[0]) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    w = (fwd[2] - up[1]) / s;
    x = s / 4;
    y = (fwd[0] + r[1]) / s;
    z = (up[0] + r[2]) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    w = (up[0] - r[2]) / s;
    x = (fwd[0] + r[1]) / s;
    y = s / 4;
    z = (up[1] + fwd[2]) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    w = (r[1] - fwd[0]) / s;
    x = (up[0] + r[2]) / s;
    y = (up[1] + fwd[2]) / s;
    z = s / 4;
  }
  return [x, y, z, w];
}

const UPRIGHT = [...quatFromYawPitch(0.3, 0)];
const SEATED = quatFrame([0, 0, 1], [0, -1, 0]); // wall normal −Y
const AUSSIE = quatFrame([0, 0, -1], [0, -1, 0]);

function track(samples: [number, number[]][]) {
  return { t: samples.map((s) => s[0]), q: samples.flatMap((s) => s[1]) };
}

describe('rappelSpans', () => {
  it('quatFrame builds the frame it is asked for', () => {
    const [x, y, z, w] = SEATED;
    expect(1 - 2 * (x * x + y * y)).toBeCloseTo(0, 6); // up.z
    expect(2 * (y * z + w * x)).toBeCloseTo(1, 6); // fwd.z
  });

  it('finds a seated span from tilt to upright, with its wall normal', () => {
    const { t, q } = track([
      [10, UPRIGHT],
      [11, SEATED],
      [12, SEATED],
      [15, UPRIGHT],
    ]);
    const s = rappelSpans(t, q);
    expect(s).toHaveLength(1);
    expect(s[0].start).toBe(11);
    expect(s[0].end).toBe(15);
    expect(s[0].stances).toEqual([{ t: 11, stance: 'seated' }]);
    expect(s[0].normal[0]).toBeCloseTo(0, 6);
    expect(s[0].normal[1]).toBeCloseTo(-1, 6);
  });

  it('follows a stance change on the rope and leaves the span open when the track ends tilted', () => {
    const { t, q } = track([
      [1, UPRIGHT],
      [2, AUSSIE],
      [3, SEATED],
      [4, AUSSIE],
    ]);
    const s = rappelSpans(t, q);
    expect(s).toHaveLength(1);
    expect(s[0].end).toBeUndefined();
    expect(s[0].stances.map((x) => x.stance)).toEqual(['aussie', 'seated', 'aussie']);
    expect(s[0].normal[1]).toBeCloseTo(-1, 6);
  });

  it('ignores upright-only tracks and pitch-free yaw changes', () => {
    const { t, q } = track([
      [0, UPRIGHT],
      [1, [...quatFromYawPitch(2, 0)]],
      [2, [...quatFromYawPitch(-1, 0)]],
    ]);
    expect(rappelSpans(t, q)).toEqual([]);
  });

  it('keeps the stance while the body forward runs along the wall (hysteresis)', () => {
    const { t, q } = track([
      [0, SEATED],
      [1, quatFrame([1, 0, 0], [0, -1, 0])], // half-way through a turn: forward horizontal
      [2, SEATED],
    ]);
    expect(rappelSpans(t, q)[0].stances).toHaveLength(1);
  });
});

function upd(entityId: string, t: number, payload: Uint8Array, cls = ENTITY_CLASS_UPDATE): EntityUpdate {
  const dv = new DataView(payload.buffer);
  return { entityId, t, frame: 0, cls, mask: dv.getUint16(4, true), payload };
}

function spawnWith(tplLo: number, tplHi: number): Uint8Array {
  const b = new Uint8Array(120);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, ENTITY_CLASS_SPAWN, true);
  dv.setUint16(4, 0x7257, true);
  dv.setUint32(58, tplLo, true);
  dv.setUint32(62, tplHi, true);
  return b;
}

function moveTo(x: number, y: number, z: number): Uint8Array {
  const b = new Uint8Array(22);
  const dv = new DataView(b.buffer);
  dv.setUint32(0, ENTITY_CLASS_UPDATE, true);
  dv.setUint16(4, 0x180, true);
  dv.setFloat32(6, x, true);
  dv.setFloat32(10, y, true);
  dv.setFloat32(14, z, true);
  return b;
}

describe('rope hooks', () => {
  it('collects the placed positions of hook entities only', () => {
    const scan = new RappelHookScan();
    scan.visit(upd('1', 40, spawnWith(RAPPEL.hookTemplateLo, RAPPEL.hookTemplateHi), ENTITY_CLASS_SPAWN));
    scan.visit(upd('2', 40, spawnWith(0x1234, 0x5a), ENTITY_CLASS_SPAWN));
    scan.visit(upd('1', 41, moveTo(0, 0, -100))); // pooled
    scan.visit(upd('1', 50, moveTo(5, 6, 12)));
    scan.visit(upd('2', 50, moveTo(5, 6, 12)));
    scan.visit(upd('1', 51, moveTo(5.5, 6, 12)));
    expect([...scan.hooks.keys()]).toEqual(['1']);
    expect(scan.hooks.get('1')).toEqual({ entityId: '1', t: [50, 51], pos: [5, 6, 12, 5.5, 6, 12] });
  });

  it('gives a span the nearest hook placed around its start', () => {
    const spans = [{ start: 50.3, end: 55, stances: [], normal: [0, -1, 0] as V }];
    const t = [49, 50.5, 54];
    const pos = [5, 4, 12, 5.2, 6, 10, 5.3, 6, 6];
    matchHooks(spans, t, pos, [
      { entityId: 'far', t: [50], pos: [20, 6, 12] },
      { entityId: 'near', t: [30, 50, 52, 70], pos: [0, 0, 0, 5, 6, 12, 5.4, 6, 12, 9, 9, 9] },
    ]);
    const h = spans[0] as { hook?: { entityId: string; t: Float32Array; pos: Float32Array } };
    expect(h.hook?.entityId).toBe('near');
    expect([...(h.hook?.t ?? [])]).toEqual([30, 50, 52]);
  });

  it('leaves a span without a hook when none is close', () => {
    const spans = [{ start: 50, stances: [], normal: [0, -1, 0] as V }];
    matchHooks(spans, [50], [0, 0, 5], [{ entityId: 'x', t: [50], pos: [10, 10, 10] }]);
    expect('hook' in spans[0]).toBe(false);
  });
});

// ── real data ──
const env = testEnv();
const VILLA = 'Match-2026-11-26_21-21-48-3440';

async function tracksOf(file: string) {
  const ps = await PacketStream.open(file);
  const ctx = roundContext(ps);
  Object.assign(ctx.pawnToPlayer, decodePossession(ps, ctx).pawnToPlayer);
  return { ctx, tracks: decodePawns(ps, ctx).tracks };
}

describe.skipIf(!env.realReplays)('rappel on real rounds', () => {
  it('Villa R07: three seated climbs, each with its hook on the edge above', async () => {
    const f = corpusRounds(VILLA).find((r) => r.endsWith('R07.rec'));
    expect(f).toBeDefined();
    if (!f) return;
    const { tracks } = await tracksOf(f);
    const all = tracks.flatMap((tr) => (tr.rappel ?? []).map((s) => ({ p: tr.playerIndex, s })));
    expect(all).toHaveLength(3);
    const p5 = all.find((x) => x.p === 5)?.s;
    expect(p5?.start).toBeCloseTo(74.3, 0);
    expect(p5?.end).toBeCloseTo(80.5, 0);
    expect(p5?.stances.map((x) => x.stance)).toEqual(['seated']);
    expect(p5?.normal[1]).toBeCloseTo(-1, 2);
    expect(p5?.hook?.pos[2]).toBeCloseTo(18.92, 1);
    for (const x of all) expect(x.s.hook).toBeDefined();
  }, 120_000);

  it('Villa R08: an Aussie descent from the roof edge', async () => {
    const f = corpusRounds(VILLA).find((r) => r.endsWith('R08.rec'));
    expect(f).toBeDefined();
    if (!f) return;
    const { tracks } = await tracksOf(f);
    const s = tracks.find((tr) => tr.playerIndex === 8)?.rappel?.find((x) => Math.abs(x.start - 99.5) < 1);
    expect(s?.stances[0].stance).toBe('aussie');
    expect(s?.end).toBeGreaterThan(102);
  }, 120_000);
  it.each([
    ['Y10S4', 'Match-2026-01-03_22-43-59-20320', 'R02.rec', 6, 61.6, ['seated', 'aussie', 'seated']],
    ['Y11S4', 'Match-2026-12-08_18-35-07-20168', 'R02.rec', 5, 60.9, ['seated', 'aussie']],
  ] as const)(
    '%s: stance changes on the rope',
    async (profile, folder, round, player, start, stances) => {
      const f = corpusRounds(folder).find((r) => r.endsWith(round));
      if (!f) return; // not every machine has every season
      const { ctx, tracks } = await tracksOf(f);
      expect(ctx.profile?.id).toBe(profile);
      const s = tracks
        .find((tr) => tr.playerIndex === player)
        ?.rappel?.find((x) => Math.abs(x.start - start) < 0.5);
      expect(s?.stances.map((x) => x.stance)).toEqual(stances);
      expect(s?.hook).toBeDefined();
    },
    120_000,
  );
});
