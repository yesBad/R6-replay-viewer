/**
 * Destruction and melee (phase 4, coordinator). Additive: new event kinds in `GameEventMap` and an optional
 * `breakables` table on the MapScene manifest. Units 33 (replay), 34 (map scene) and 35 (renderer) meet here.
 *
 * Model: the map scene lists every breakable object once (`MapSceneManifest.breakables`). The replay
 * produces time-stamped `destruction` events against those objects (by map entity uid) and `melee`
 * events. The renderer folds every event with `t <= now` to get the state at any time, so seeking in
 * either direction is exact (no simulation state).
 *
 * Everything is in the replay frame (metres, Z up). Ids are decimal-string u64 (see common.ts).
 */
import type { U64, Vec3 } from './common';
import type { Box3 } from './mapscene';
import type { EventBase } from './replay';

/** What caused a hit, as far as the replay tells. */
export type DestructionCause = 'bullet' | 'shotgun' | 'melee' | 'explosion' | 'breach' | 'gadget' | 'unknown';

/**
 * A change to a map breakable (soft wall, floor, hatch, barricade, window, glass, prop) or to a
 * replicated breakable entity (a deployed barricade, a reinforcement, a gadget wall).
 *
 *  - `hole`:   a hole of `radius` metres around `pos` cut through a procedural surface (soft walls, floors,
 *              hatches). Holes accumulate. A `radius` large enough to cover the surface removes it.
 *  - `break`:  the object breaks: its intact visual goes away and its pre-fractured pieces (if any) show,
 *              or only the listed `pieces` break when the replay records per-piece state.
 *  - `damage`: a hit with no visible geometry change (useful for impact effects and sound).
 *  - `repair`: the object is whole again (state reset; e.g. a barricade re-deployed in the same spot).
 */
export interface DestructionEvent extends EventBase<'destruction'> {
  action: 'hole' | 'break' | 'damage' | 'repair';
  /** Map entity uid of the breakable object (= `MapBreakable.entityUid`), when resolved. */
  target?: U64;
  /** Replay entity id, when the breakable is a replicated entity (barricade / reinforcement / gadget). */
  entityId?: U64;
  /** Impact centre. */
  pos?: Vec3;
  /** Direction of travel of the hit (unit), or the surface normal when that is all that is known. */
  dir?: Vec3;
  /** Hole radius in metres (`hole`), or blast radius (`break` by explosion). */
  radius?: number;
  /** Pre-fractured piece indices (into `MapBreakable.fragments` pairs order) that broke. */
  pieces?: number[];
  cause?: DestructionCause;
  /** Player index of whoever caused it, when attributed. */
  player?: number;
  /**
   * (unit 33) Further impact points of the same hit, besides `pos`: shotgun pellets, or the points where
   * one shot crossed the object's faces / pieces. Each is a hole of `radius` like `pos`.
   */
  points?: Vec3[];
  /** (unit 33) Surface normal at `pos` (unit, on the side that was hit). */
  normal?: Vec3;
  /** (unit 33) Replay entity that dealt the hit (pawn, projectile, gadget), when recorded. */
  instigator?: U64;
  /** (unit 33) Damage resource uid of the hit (see `damageByUid` in @r6/game-data). */
  damageUid?: U64;
}

/** A melee swing (hit or miss). */
export interface MeleeEvent extends EventBase<'melee'> {
  player: number;
  /** Player index hit, when the swing hit a player. */
  victim?: number;
  /** Map entity uid / replay entity id that was hit (barricade, wall, gadget), when known. */
  target?: U64;
  /** Impact point, when known. */
  pos?: Vec3;
  /** Whether the swing connected with anything (undefined = unknown). */
  hit?: boolean;
  /**
   * (unit 43) How the event was derived: `destruction` = melee-category hits on a destructible object
   * (one event per swing), `kill` = a kill-feed kill with the melee weapon (when the same swing also hit
   * an object, that event gains the `victim` and keeps its `target` / `pos`). The replay records nothing
   * else for a swing: swings that miss or hit only indestructible geometry are absent, and so are
   * non-lethal hits on players (recorded only as health damage without an attacker). See
   * docs/units/43-melee-complete.md.
   */
  source?: 'destruction' | 'kill';
}

declare module './replay' {
  interface GameEventMap {
    destruction: DestructionEvent;
    melee: MeleeEvent;
  }
}

export type BreakableKind = 'wall' | 'floor' | 'hatch' | 'barricade' | 'window' | 'glass' | 'prop' | 'other';

/**
 * A runtime-cut surface: a slab of `thickness` metres around the plane through `center` with unit
 * `normal`, `size[0]` metres along `u` and `size[1]` along `normal × u` (unit 34, additive). For vertical
 * surfaces `u` is horizontal, so `size` is (width, height).
 */
export interface MapBreakableSurface {
  center: Vec3;
  normal: Vec3;
  size: [number, number];
  thickness: number;
  /** In-plane axis of `size[0]` (unit length). */
  u?: Vec3;
  /**
   * Index of the pre-fractured piece (into the `fragments` pairs order) whose slab realises this surface
   * (e.g. a hatch's boards); absent = the surface is part of the intact visual.
   */
  piece?: number;
  /** Vertices of the authored outline (4 = rectangle; more = shaped outline, e.g. floors around stairs). */
  outlineVertices?: number;
}

/** One breakable object of a map (a world entity with a breakable group or visual list). */
export interface MapBreakable {
  /** Index in `MapSceneManifest.breakables`. */
  id: number;
  /** World entity uid (matches replay decal targets and `DestructionEvent.target`). */
  entityUid: U64;
  kind: BreakableKind;
  /**
   * Runtime-cut surface (soft walls, floors, hatches without pre-fractured pieces): hits cut holes.
   * Otherwise the object swaps from its intact visual to its pieces when it breaks.
   */
  procedural: boolean;
  /** Intact visual instances, as flattened pairs [placementGroup, instanceIndex, …]. */
  intact: number[];
  /**
   * Pre-fractured pieces, as flattened pairs [placementGroup, instanceIndex, …], in piece order. These
   * placement groups have `fragment: true` and are hidden until the object (or the piece) breaks.
   */
  fragments?: number[];
  /** World bounds of the intact visual. */
  bounds: Box3;
  /**
   * Procedural surfaces: the surface's mid-plane. `normal` is unit length; `size` is the extent along the
   * surface (width, height) and `thickness` across it, all in metres.
   */
  surface?: MapBreakableSurface;
  /**
   * Every runtime-cut surface of the object, `surface` first (unit 34, additive; present when there is
   * more than one, e.g. both boards of a hatch or both faces of a combined soft wall).
   */
  surfaces?: MapBreakableSurface[];
  /**
   * Impact profiles of the object (forge resources 0x2FDE1A62: impact sound, particles, bullet-hole decal
   * types and materials), for sound (unit 40) and decals (unit 41). Unit 34, additive.
   */
  surfaceTypes?: U64[];
}

declare module './mapscene' {
  interface MapSceneManifest {
    /** Breakable objects; absent in scenes built before phase 4. */
    breakables?: MapBreakable[];
  }
  interface MapPlacementGroup {
    /** Pre-fractured breakable pieces: hidden until their object breaks (see `MapBreakable.fragments`). */
    fragment?: boolean;
  }
}
