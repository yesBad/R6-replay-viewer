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

/**
 * Breakables of the mock map (unit 35), shared by createMockMapScene (`breakables` table) and
 * createMockRound (`destruction` / `melee` events, misc barricades). Map entity uids are decimal U64.
 */
export const MOCK_BREAKABLES = {
  /** 1F soft wall at x = 0, y ∈ [4, 9.7], z ∈ [0, 3.1] (0.3 m thick): bullet, shotgun, melee, breach holes. */
  softWall: { uid: '9100001', center: [0, 6.85, 1.55] as [number, number, number] },
  /** 2F soft floor panel x ∈ [−13, −8], y ∈ [−9, −4] around the hatch (top z = 3.4). */
  floor: { uid: '9100002', center: [-10.5, -6.5, 3.25] as [number, number, number] },
  /** 2F hatch x ∈ [−11, −10], y ∈ [−7, −6] (0.1 m thick, top z = 3.4). */
  hatch: { uid: '9100003', center: [-10.5, -6.5, 3.35] as [number, number, number] },
  /** Map barricade (in the map scene, with 6 pre-fractured planks) in the 1F west door y ∈ [7, 9]. */
  barricade: { uid: '9100004', center: [-14.85, 8, 1.1] as [number, number, number] },
  /** 2F cabinet north of the y = 2 wall with 12 pre-fractured pieces. */
  cabinet: { uid: '9100005', center: [13.2, 2.65, 4.0] as [number, number, number] },
} as const;

/** Replay-entity barricades (misc `barricade`): A sits in the map barricade, B only exists in the replay. */
export const MOCK_BARRICADE_ENTITIES = {
  /** Matches MOCK_BREAKABLES.barricade by position (west door y ∈ [7, 9]); broken by melee at 64 s. */
  A: { entityId: '4027338752', pos: [-14.85, 8, 0] as [number, number, number], despawn: 64 },
  /** Not in the map (placeholder / provider model) in the west door y ∈ [−1, 1]; broken at 50.6 s. */
  B: { entityId: '4027338753', pos: [-14.85, 0, 0] as [number, number, number], despawn: 50.6 },
} as const;
