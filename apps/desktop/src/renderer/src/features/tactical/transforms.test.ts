import { createMockRound, quatFromYawPitch } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { initials, operatorLabels } from './icons';
import { northPointer } from './Minimap';
import {
  buildFan,
  buildRibbon,
  clampHalfHeight,
  deathMarks,
  deviceTeam,
  dragToWorld,
  floorDim,
  forwardXY,
  horizontalFov,
  markerZ,
  metresPerPixel,
  minimapProject,
  mountHeight,
  ribbonIndices,
  sampleTrail,
  screenToWorld,
  worldToScreen,
  yawOf,
  ZOOM_MAX_HALF,
  ZOOM_MIN_HALF,
  zoomAt,
} from './transforms';

const round = createMockRound(1);

describe('overhead framing', () => {
  it('maps NDC ↔ world (north up, +X right)', () => {
    const c: [number, number] = [10, -4];
    expect(screenToWorld([0, 0], c, 20, 2)).toEqual([10, -4]);
    expect(screenToWorld([1, 1], c, 20, 2)).toEqual([50, 16]);
    const p: [number, number] = [3, 7];
    const back = screenToWorld(worldToScreen(p, c, 20, 2), c, 20, 2);
    expect(back[0]).toBeCloseTo(3, 9);
    expect(back[1]).toBeCloseTo(7, 9);
  });

  it('zooms about an anchor that stays on the same screen point', () => {
    const c: [number, number] = [0, 0];
    const anchor: [number, number] = [8, 6];
    const ndc = worldToScreen(anchor, c, 25, 1.6);
    const next = zoomAt(c, 25, 10, anchor);
    const ndc2 = worldToScreen(anchor, next, 10, 1.6);
    expect(ndc2[0]).toBeCloseTo(ndc[0], 9);
    expect(ndc2[1]).toBeCloseTo(ndc[1], 9);
  });

  it('drags the map with the cursor and clamps zoom', () => {
    // dragging right/down moves the view centre left/up (world −X / +Y)
    expect(dragToWorld(10, 10, 0.5)).toEqual([-5, 5]);
    expect(metresPerPixel(25, 500)).toBeCloseTo(0.1, 9);
    expect(clampHalfHeight(1)).toBe(ZOOM_MIN_HALF);
    expect(clampHalfHeight(1e4)).toBe(ZOOM_MAX_HALF);
  });
});

describe('minimap projection (centred, heading up)', () => {
  it('puts the point ahead of the player at the top, whatever the heading', () => {
    for (const yaw of [0, Math.PI / 2, -2.2, 3]) {
      const f = forwardXY(yaw);
      const ahead = minimapProject({ centre: [5, 5], yaw, range: 30, size: 200 }, [
        5 + f[0] * 15,
        5 + f[1] * 15,
      ]);
      expect(ahead[0]).toBeCloseTo(100, 6);
      expect(ahead[1]).toBeCloseTo(50, 6);
    }
  });

  it('keeps the player right-hand side on the right', () => {
    // facing +X (yaw −90°): world −Y is on the right
    const p = minimapProject({ centre: [0, 0], yaw: -Math.PI / 2, range: 10, size: 100 }, [0, -10]);
    expect(p[0]).toBeCloseTo(100, 6);
    expect(p[1]).toBeCloseTo(50, 6);
    // north-up: +X right, +Y up, range = edge
    const q = minimapProject({ centre: [0, 0], yaw: 0, range: 10, size: 100 }, [10, 10]);
    expect(q).toEqual([100, 0]);
  });

  it('follows a mirrored world root (sx = −1): screen right flips, ahead stays up', () => {
    const q = minimapProject({ centre: [0, 0], yaw: 0, range: 10, size: 100, sx: -1 }, [10, 10]);
    expect(q).toEqual([0, 0]);
    expect(screenToWorld([1, 0], [0, 0], 10, 1, -1)).toEqual([-10, 0]);
    expect(dragToWorld(10, 0, 0.5, -1)).toEqual([5, 0]);
    const [nx] = northPointer(-Math.PI / 2, 200, -1);
    expect(nx).toBeGreaterThan(100);
  });

  it('points the N marker at world +Y', () => {
    const [x, y] = northPointer(0, 200);
    expect(x).toBeCloseTo(100, 6);
    expect(y).toBeLessThan(100);
    // facing east: north is to the left
    const [x2, y2] = northPointer(-Math.PI / 2, 200);
    expect(x2).toBeLessThan(100);
    expect(y2).toBeCloseTo(100, 6);
  });
});

describe('cones and headings', () => {
  it('derives yaw from a view quaternion', () => {
    for (const yaw of [0, 1, -2.5]) expect(yawOf(quatFromYawPitch(yaw, 0.3))).toBeCloseTo(yaw, 6);
    const f = forwardXY(-Math.PI / 2);
    expect(f[0]).toBeCloseTo(1, 9);
    expect(f[1]).toBeCloseTo(0, 9);
  });

  it('converts vertical to horizontal FOV', () => {
    expect((horizontalFov(60, 16 / 9) * 180) / Math.PI).toBeCloseTo(91.49, 1);
    expect(horizontalFov(60, 1)).toBeCloseTo(Math.PI / 3, 9);
  });

  it('builds a symmetric fan along +Y', () => {
    const f = buildFan(Math.PI / 2, 8, 0.5);
    expect(f.positions.length).toBe(10 * 3);
    expect(f.indices.length).toBe(8 * 3);
    expect(f.alphas[0]).toBe(0.5);
    expect(f.alphas[5]).toBe(0);
    // first rim vertex at yaw −45° → (+sin45, cos45); last at +45° → (−sin45, cos45)
    expect(f.positions[3]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(f.positions[4]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(f.positions[9 * 3]).toBeCloseTo(-Math.SQRT1_2, 6);
    // every rim vertex on the unit circle
    for (let i = 1; i < 10; i++)
      expect(Math.hypot(f.positions[i * 3], f.positions[i * 3 + 1])).toBeCloseTo(1, 6);
  });
});

describe('trails', () => {
  const out = new Float32Array(51 * 3);
  const opts = { seconds: 5, step: 0.1, maxJump: 4 };

  it('samples the last seconds of a moving player, oldest first, ending at the current position', () => {
    // MockBravo walks (−35, 4) → (−15, 4) between 45 s and 62 s
    const n = sampleTrail(round.tracks[1], 60, opts, out);
    expect(n).toBe(51);
    expect(out[(n - 1) * 3]).toBeCloseTo(-35 + (20 * 15) / 17, 1);
    expect(out[0]).toBeLessThan(out[(n - 1) * 3]);
    expect(out[1]).toBeCloseTo(4, 3);
  });

  it('stops at the spawn (presence start) and before it', () => {
    expect(sampleTrail(round.tracks[1], 46, opts, out)).toBe(11);
    expect(sampleTrail(round.tracks[1], 40, opts, out)).toBe(0);
    expect(sampleTrail(undefined, 60, opts, out)).toBe(0);
  });

  it('builds a fading ribbon of the requested width', () => {
    const pts = Float32Array.from([0, 0, 0, 0, 1, 0, 0, 2, 0]);
    const pos = new Float32Array(6 * 3);
    const al = new Float32Array(6);
    const idx = buildRibbon(pts, 3, 0.25, 7, 0.8, pos, al);
    expect(idx).toBe(12);
    expect(Array.from(pos.slice(0, 6))).toEqual([-0.25, 0, 7, 0.25, 0, 7]);
    expect(al[0]).toBe(0);
    expect(al[4]).toBeCloseTo(0.8, 6);
    expect(al[2]).toBeGreaterThan(0);
    expect(al[2]).toBeLessThan(0.8);
    expect(Array.from(ribbonIndices(3))).toEqual([0, 1, 2, 1, 3, 2, 2, 3, 4, 3, 5, 4]);
    expect(buildRibbon(pts, 1, 0.25, 7, 0.8, pos, al)).toBe(0);
  });
});

describe('round-derived markers', () => {
  it('places death X markers at the victim position at kill time', () => {
    const d = deathMarks(round);
    expect(d.size).toBe(6);
    const bravo = d.get(1);
    expect(bravo?.t).toBe(70);
    expect(bravo?.pos[0]).toBeCloseTo(-12, 1);
    expect(bravo?.pos[1]).toBeCloseTo(4, 3);
    expect(d.get(9)?.pos[2]).toBeCloseTo(3.4, 3); // Kapkan dies on 2F
    expect(deathMarks(round)).toBe(d); // cached
  });

  it('colours devices by owner team, cameras by the defenders', () => {
    expect(deviceTeam(round, { owner: 0, kind: 'drone' })).toBe(0);
    expect(deviceTeam(round, { owner: 7, kind: 'gadget' })).toBe(1);
    expect(deviceTeam(round, { kind: 'camera' })).toBe(1);
    expect(deviceTeam(round, { kind: 'blackEye' })).toBe(1);
    expect(deviceTeam(round, { kind: 'projectile' })).toBeUndefined();
    expect(mountHeight('camera')).toBeGreaterThan(1);
    expect(mountHeight('drone')).toBe(0);
  });

  it('keeps markers under the clip plane and dims other floors', () => {
    expect(markerZ(0, 1.6)).toBeCloseTo(0.3, 9);
    expect(markerZ(3.4, 1.6)).toBeCloseTo(1.55, 9);
    expect(markerZ(3.4, Number.POSITIVE_INFINITY)).toBeCloseTo(3.7, 9);
    expect(floorDim('1F', '1F')).toBe(1);
    expect(floorDim('2F', '1F')).toBeLessThan(0.5);
    expect(floorDim(undefined, '1F')).toBe(1);
  });

  it('labels operators with initials, three letters on collisions', () => {
    expect(initials('THERMITE')).toBe('TH');
    expect(initials(undefined)).toBe('?');
    expect(operatorLabels(['THERMITE', 'THATCHER', 'ASH', 'jäger'])).toEqual(['THE', 'THA', 'AS', 'JÄ']);
  });
});
