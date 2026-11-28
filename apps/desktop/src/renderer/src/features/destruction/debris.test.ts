import { describe, expect, it } from 'vitest';
import { GRAVITY, landingXY, type PieceInput, pieceMotion, pieceOffset, pieceSeed } from './debris';

const base: PieceInput = {
  pivot: [13, 2.8, 4.2],
  half: [0.3, 0.125, 0.2],
  floorZ: 3.4,
  kind: 'prop',
  cause: 'explosion',
  pos: [12, 2, 3.5],
  radius: 3,
  seed: pieceSeed(4, 7),
};

describe('pieceMotion', () => {
  it('is deterministic per (object, piece) and differs between pieces', () => {
    expect(pieceMotion(base)).toEqual(pieceMotion(base));
    expect(pieceMotion({ ...base, seed: pieceSeed(4, 8) })).not.toEqual(pieceMotion(base));
  });

  it('lands with the lowest point on the floor and stays there', () => {
    const m = pieceMotion(base);
    const land = pieceOffset(m, m.tLand);
    expect(base.pivot[2] + land.offset[2] - Math.min(...base.half)).toBeCloseTo(base.floorZ, 6);
    expect(pieceOffset(m, m.tLand + 5)).toEqual(land); // settled (props never fade)
    expect(pieceOffset(m, 0).offset).toEqual([0, 0, 0]);
    expect(pieceOffset(m, -1).offset).toEqual([0, 0, 0]); // before the break: rest pose
    // mid-flight it is between rest and landing
    const mid = pieceOffset(m, m.tLand / 2);
    expect(mid.angle).toBeCloseTo(m.omega * (m.tLand / 2), 9);
  });

  it('blasts push pieces away from the blast centre; melee follows the hit direction', () => {
    for (let k = 0; k < 12; k++) {
      const m = pieceMotion({ ...base, seed: pieceSeed(4, k) });
      const away = [base.pivot[0] - (base.pos?.[0] ?? 0), base.pivot[1] - (base.pos?.[1] ?? 0)];
      expect(m.v0[0] * away[0] + m.v0[1] * away[1]).toBeGreaterThan(0);
    }
    const melee = pieceMotion({ ...base, cause: 'melee', dir: [1, 0, 0], pos: undefined });
    expect(melee.v0[0]).toBeGreaterThan(0);
    const blast = pieceMotion(base);
    expect(Math.hypot(blast.v0[0], blast.v0[1])).toBeGreaterThan(Math.hypot(melee.v0[0], melee.v0[1]) * 0.8);
  });

  it('glass and barricade debris fade after landing; ballistic formula matches', () => {
    const g = pieceMotion({ ...base, kind: 'glass' });
    expect(g.fadeAt).toBeGreaterThan(g.tLand);
    expect(pieceOffset(g, g.fadeAt + g.fadeDur).scale).toBe(0);
    const b = pieceMotion({ ...base, kind: 'barricade' });
    expect(b.fadeAt).toBeGreaterThan(b.tLand + 1);
    const t = Math.min(0.1, g.tLand);
    const o = pieceOffset(g, t).offset;
    expect(o[2]).toBeCloseTo(g.v0[2] * t - 0.5 * GRAVITY * t * t, 9);
    const [lx, ly] = landingXY(base.pivot, g);
    expect(lx).toBeCloseTo(base.pivot[0] + g.v0[0] * g.tLand, 9);
    expect(ly).toBeCloseTo(base.pivot[1] + g.v0[1] * g.tLand, 9);
  });

  it('a piece already at floor level does not fly', () => {
    const m = pieceMotion({ ...base, pivot: [0, 0, 3.4], floorZ: 3.6 });
    expect(m.tLand).toBe(0);
  });
});
