/**
 * Shared layout of the mock map ("mock_house") used by createMockRound and createMockMapScene,
 * so mock players walk on mock floors. Replay frame: metres, Z up.
 */
import type { FloorInfo } from '../contracts/maps';

export const MOCK_WORLD_ID = '900000000001';
export const MOCK_MAP_KEY = 'mock_house';
export const MOCK_MAP_NAME = 'Mock House';

/** Building footprint. */
export const MOCK_BUILDING = { minX: -15, maxX: 15, minY: -10, maxY: 10 };
/** Floor surface heights (top of slab). */
export const MOCK_FLOOR_Z = { B: -3.4, '1F': 0, '2F': 3.4, R: 6.8 } as const;
export const MOCK_FLOORS: FloorInfo[] = [
  { key: 'B', label: 'Basement', zMin: -5, zMax: -1.2 },
  { key: '1F', label: '1st Floor', zMin: -1.2, zMax: 2.2 },
  { key: '2F', label: '2nd Floor', zMin: 2.2, zMax: 5.6 },
  { key: 'R', label: 'Roof', zMin: 5.6, zMax: 50 },
];
/** Stairs 1F → 2F: ramp along +X from x=6 (z=0) to x=12 (z=3.4) within y ∈ [-9.5, -7]. */
export const MOCK_STAIRS = { x0: 6, x1: 12, y0: -9.5, y1: -7, z0: 0, z1: 3.4 };
/** Bomb site centres. */
export const MOCK_SITES = {
  A: { name: '2F Office', pos: [9, 5, 3.4] as [number, number, number] },
  B: { name: '1F Kitchen', pos: [-8, 5, 0] as [number, number, number] },
};
/** A defender security camera mounted on the 1F wall. */
export const MOCK_CAMERA = { pos: [14.5, 9.5, 2.6] as [number, number, number], yaw: (3 * Math.PI) / 4 };
