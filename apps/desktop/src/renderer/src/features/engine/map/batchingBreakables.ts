/**
 * Breakable objects → render elements (unit 35; pure, no GL).
 *
 * The MapScene lists each breakable object once (`manifest.breakables`, contracts/destruction.ts) with its
 * intact visual and pre-fractured pieces as flattened [placementGroup, instanceIndex] pairs. The renderer
 * draws every such (placement, instance) as one **element** with its own id, so a single object (or a single
 * piece) can be hidden, animated or cut without touching its neighbours in a merged chunk:
 *
 *  - element ids are dense, 0..elemCount-1 (intact elements first per object, then its pieces);
 *  - `byPlacement` gives the element id of every instance of a placement (-1 = not breakable);
 *  - fragment placements (`fragment: true`) are never drawn as ordinary map geometry; instances that no
 *    breakable references are orphans (counted, never drawn).
 *
 * Scenes built before phase 4 have no `breakables` table: objects are then derived from the `breakable`
 * placements (one object per entity uid, else per `breakableGroup`, else per instance) so the toggle,
 * per-object hiding and uid-targeted events still work. Derived objects are flagged `derived` and their
 * kind / procedural flag is a geometric guess (thin vertical slab → wall, thin horizontal → floor,
 * glass hint → glass, else prop), only used to decide whether holes can be cut.
 */
import type { Box3, BreakableKind, MapBreakable, MapSceneManifest } from '@r6/shared';

export interface BreakableObjectInfo {
  /** Runtime object index (position in `BreakableIndex.objects`). */
  index: number;
  /** `MapBreakable.id`, or the derived object's index. */
  id: number;
  /** World entity uid ('' when unknown). */
  uid: string;
  kind: BreakableKind;
  procedural: boolean;
  bounds: Box3;
  surface?: MapBreakable['surface'];
  /** Element ids of the intact visual. */
  intact: number[];
  /** Element ids of the pre-fractured pieces, in piece order (`DestructionEvent.pieces` index into this). */
  pieces: number[];
  /** Built from placements because the scene has no breakables table. */
  derived: boolean;
}

export interface BreakableIndex {
  source: 'manifest' | 'derived' | 'none';
  objects: BreakableObjectInfo[];
  elemCount: number;
  /** Element → object index. */
  elemObject: Int32Array;
  /** Element → piece index (-1 for intact elements). */
  elemPiece: Int32Array;
  elemPlacement: Int32Array;
  elemInstance: Int32Array;
  /** Placement index → element id per instance (-1 = ordinary geometry). */
  byPlacement: Map<number, Int32Array>;
  /** Entity uid → object index. */
  byUid: Map<string, number>;
  /** Placements flagged `fragment: true` (never drawn as ordinary geometry). */
  fragmentPlacements: Set<number>;
  issues: {
    /** Pairs pointing outside the placements / instance ranges. */
    badPairs: number;
    /** (placement, instance) referenced twice (first reference wins). */
    duplicatePairs: number;
    /** Fragment instances no breakable references (never drawn). */
    orphanFragments: number;
    /** Intact pairs pointing at fragment placements (kept, drawn as intact). */
    intactOnFragment: number;
  };
}

/** World bounds of one instance (the loader computes these from the instance matrices). */
export type InstanceBounds = (placement: number, instance: number) => Box3 | null;

const KINDS = new Set<BreakableKind>([
  'wall',
  'floor',
  'hatch',
  'barricade',
  'window',
  'glass',
  'prop',
  'other',
]);

function emptyBox(): Box3 {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

function growBox(b: Box3, o: Box3): void {
  for (let a = 0; a < 3; a++) {
    if (o.min[a] < b.min[a]) b.min[a] = o.min[a];
    if (o.max[a] > b.max[a]) b.max[a] = o.max[a];
  }
}

function validBox(b: Box3 | undefined | null): b is Box3 {
  return (
    !!b &&
    [0, 1, 2].every((a) => Number.isFinite(b.min[a]) && Number.isFinite(b.max[a]) && b.min[a] <= b.max[a])
  );
}

/**
 * Geometric guess for a derived object: thin slab (< 0.45 m across, > 0.7 m along both other axes) =
 * wall (vertical) or floor (horizontal); glass material hint = glass; anything else = prop.
 */
export function guessKind(bounds: Box3, glass: boolean): { kind: BreakableKind; procedural: boolean } {
  if (glass) return { kind: 'glass', procedural: false };
  const e = [0, 1, 2].map((a) => bounds.max[a] - bounds.min[a]);
  const order = [0, 1, 2].sort((p, q) => e[p] - e[q]);
  const thin = e[order[0]] < 0.45 && e[order[1]] > 0.7 && e[order[2]] > 0.7;
  if (!thin) return { kind: 'prop', procedural: false };
  return order[0] === 2 ? { kind: 'floor', procedural: true } : { kind: 'wall', procedural: true };
}

/** Build the element table. `glassMaterial(id)` tells derived objects apart (optional). */
export function buildBreakableIndex(
  manifest: Pick<MapSceneManifest, 'placements'> & { breakables?: MapBreakable[] },
  instanceBounds: InstanceBounds,
  glassMaterial: (materialId: number) => boolean = () => false,
): BreakableIndex {
  const placements = manifest.placements ?? [];
  const byPlacement = new Map<number, Int32Array>();
  const fragmentPlacements = new Set<number>();
  placements.forEach((p, i) => {
    if (p?.fragment) fragmentPlacements.add(i);
  });
  const issues = { badPairs: 0, duplicatePairs: 0, orphanFragments: 0, intactOnFragment: 0 };
  const elemObject: number[] = [];
  const elemPiece: number[] = [];
  const elemPlacement: number[] = [];
  const elemInstance: number[] = [];
  const objects: BreakableObjectInfo[] = [];
  const byUid = new Map<string, number>();

  const slot = (pg: number, inst: number): Int32Array | null => {
    const p = placements[pg];
    if (!p || !Number.isInteger(pg) || !Number.isInteger(inst) || inst < 0 || inst >= p.count) return null;
    let arr = byPlacement.get(pg);
    if (!arr) {
      arr = new Int32Array(p.count).fill(-1);
      byPlacement.set(pg, arr);
    }
    return arr;
  };
  const addElem = (obj: number, piece: number, pg: number, inst: number): number => {
    const arr = slot(pg, inst);
    if (!arr) {
      issues.badPairs++;
      return -1;
    }
    if (arr[inst] >= 0) {
      issues.duplicatePairs++;
      return -1;
    }
    const e = elemObject.length;
    arr[inst] = e;
    elemObject.push(obj);
    elemPiece.push(piece);
    elemPlacement.push(pg);
    elemInstance.push(inst);
    return e;
  };

  const table = Array.isArray(manifest.breakables) ? manifest.breakables : null;
  let source: BreakableIndex['source'] = 'none';
  if (table?.length) {
    source = 'manifest';
    for (const b of table) {
      if (!b) continue;
      const index = objects.length;
      const intact: number[] = [];
      const pieces: number[] = [];
      const bounds = emptyBox();
      const pairs = Array.isArray(b.intact) ? b.intact : [];
      for (let k = 0; k + 1 < pairs.length; k += 2) {
        if (fragmentPlacements.has(pairs[k])) issues.intactOnFragment++;
        const e = addElem(index, -1, pairs[k], pairs[k + 1]);
        if (e < 0) continue;
        intact.push(e);
        const ib = instanceBounds(pairs[k], pairs[k + 1]);
        if (validBox(ib)) growBox(bounds, ib);
      }
      const frag = Array.isArray(b.fragments) ? b.fragments : [];
      for (let k = 0; k + 1 < frag.length; k += 2) {
        const e = addElem(index, k / 2, frag[k], frag[k + 1]);
        // keep piece numbering aligned with the pair order even when a pair is bad
        pieces.push(e);
      }
      const uid = b.entityUid !== undefined && b.entityUid !== null ? String(b.entityUid) : '';
      objects.push({
        index,
        id: typeof b.id === 'number' ? b.id : index,
        uid,
        kind: KINDS.has(b.kind) ? b.kind : 'other',
        procedural: !!b.procedural,
        bounds: validBox(b.bounds) ? b.bounds : bounds,
        surface: b.surface,
        intact,
        pieces,
        derived: false,
      });
      if (uid && !byUid.has(uid)) byUid.set(uid, index);
    }
  } else {
    // derived: group breakable (non-fragment) instances by entity uid, else breakableGroup, else instance
    const groups = new Map<string, { pg: number; inst: number }[]>();
    placements.forEach((p, pg) => {
      if (p?.kind !== 'breakable' || fragmentPlacements.has(pg)) return;
      for (let i = 0; i < p.count; i++) {
        const uid = p.entityUids?.[i];
        const key =
          uid !== undefined && uid !== null && String(uid) !== ''
            ? `u${uid}`
            : p.breakableGroup !== undefined
              ? `g${p.breakableGroup}`
              : `i${pg}:${i}`;
        let g = groups.get(key);
        if (!g) {
          g = [];
          groups.set(key, g);
        }
        g.push({ pg, inst: i });
      }
    });
    if (groups.size) source = 'derived';
    for (const [key, list] of groups) {
      const index = objects.length;
      const intact: number[] = [];
      const bounds = emptyBox();
      let glass = false;
      for (const { pg, inst } of list) {
        const e = addElem(index, -1, pg, inst);
        if (e < 0) continue;
        intact.push(e);
        const ib = instanceBounds(pg, inst) ?? placements[pg].bounds;
        if (validBox(ib)) growBox(bounds, ib);
        if ((placements[pg].materials ?? []).some((m) => glassMaterial(m))) glass = true;
      }
      if (!intact.length) continue;
      const uid = key.startsWith('u') ? key.slice(1) : '';
      const guess = validBox(bounds)
        ? guessKind(bounds, glass)
        : { kind: 'other' as const, procedural: false };
      objects.push({ index, id: index, uid, ...guess, bounds, intact, pieces: [], derived: true });
      if (uid && !byUid.has(uid)) byUid.set(uid, index);
    }
  }
  for (const pg of fragmentPlacements) {
    const p = placements[pg];
    const arr = byPlacement.get(pg);
    for (let i = 0; i < p.count; i++) if (!arr || arr[i] < 0) issues.orphanFragments++;
  }
  return {
    source,
    objects,
    elemCount: elemObject.length,
    elemObject: Int32Array.from(elemObject),
    elemPiece: Int32Array.from(elemPiece),
    elemPlacement: Int32Array.from(elemPlacement),
    elemInstance: Int32Array.from(elemInstance),
    byPlacement,
    byUid,
    fragmentPlacements,
    issues,
  };
}

/** True when any instance of `placement` belongs to a procedural (hole-cut) object. */
export function placementIsProcedural(index: BreakableIndex, placement: number): boolean {
  const arr = index.byPlacement.get(placement);
  if (!arr) return false;
  for (const e of arr) if (e >= 0 && index.objects[index.elemObject[e]]?.procedural) return true;
  return false;
}
