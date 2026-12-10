/**
 * Opaque draw order by program. three sorts opaque draws by group order, render order, material id, then
 * front to back. Consecutive materials of one program (the map's hundreds of standard materials share a few
 * programs) then alternate with other programs in material-id order, and every program switch makes
 * `setProgram` refresh everything: camera uniforms, the lights, every material uniform, the texture units.
 * Sorting by the material's current program before its id keeps each program's draws together; within a
 * program the order is three's (material, then near to far), and render order still comes first.
 *
 * The program is the one the material last used (`properties.get(material).currentProgram`); a material not
 * drawn yet sorts as program 0. Only the order changes: depth testing makes the opaque image the same, except
 * which of two exactly coplanar opaque surfaces wins.
 *
 * Switch: `engine.experiment({ programSort: false })` restores three's order.
 */
import type * as THREE from 'three';

/**
 * `occluderFirst` (unit 46 follow-up, `engine.experiment({ occluderFirst })`): within a render order, the
 * map's merged chunks (walls, floors, the big occluders) draw before everything else, so the depth buffer
 * holds the rooms before the props, characters and pieces are shaded, and early depth rejects what the walls
 * hide. Depth testing keeps the image the same (but for exact coplanar ties).
 */
export const programSortFlags = { on: true, occluderFirst: false };

const occluderRank = new WeakMap<object, number>();
function rankOf(o: { name?: string } | undefined): number {
  if (!o) return 1;
  let r = occluderRank.get(o);
  if (r === undefined) {
    r = typeof o.name === 'string' && o.name.startsWith('chunk:') ? 0 : 1;
    occluderRank.set(o, r);
  }
  return r;
}

interface Item {
  groupOrder: number;
  renderOrder: number;
  material: THREE.Material;
  materialVariant?: number;
  z: number;
  id: number;
  object?: { name?: string };
  /** Unit 121 (`primeProgramIds`): the program id of `r6ProgM`, read once per render before the sort. */
  r6Prog?: number;
  r6ProgM?: THREE.Material | null;
}

type Props = { get(o: object): { currentProgram?: { id: number } } };

/**
 * Unit 121 (`renderWrap`): read each opaque item's current program id once, right before three sorts the list
 * (two `properties.get` WeakMap lookups per comparison before: ~9,000 comparisons a frame on real rounds).
 * The comparator uses an id only while the item still holds the material it was read for.
 */
export function primeProgramIds(renderer: THREE.WebGLRenderer, items: readonly Item[]): void {
  const props = renderer.properties as unknown as Props;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const m = it.material;
    it.r6ProgM = m;
    it.r6Prog = props.get(m).currentProgram?.id ?? 0;
  }
}

/** Forget the primed ids (`renderWrap` off: the comparator looks every program up again). */
export function clearProgramIds(items: readonly Item[]): void {
  for (let i = 0; i < items.length; i++) items[i].r6ProgM = null;
}

/** three's `painterSortStable` with the program id before the material id (see the file comment). */
export function programSort(renderer: THREE.WebGLRenderer): (a: Item, b: Item) => number {
  const props = renderer.properties as unknown as Props;
  const programOf = (it: Item, m: THREE.Material): number =>
    it.r6ProgM === m ? (it.r6Prog as number) : (props.get(m).currentProgram?.id ?? 0);
  return (a, b) => {
    if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
    if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
    if (programSortFlags.occluderFirst) {
      const ra = rankOf(a.object);
      const rb = rankOf(b.object);
      if (ra !== rb) return ra - rb;
    }
    const ma = a.material;
    const mb = b.material;
    if (ma.id !== mb.id) {
      if (programSortFlags.on) {
        const pa = programOf(a, ma);
        const pb = programOf(b, mb);
        if (pa !== pb) return pa - pb;
      }
      return ma.id - mb.id;
    }
    const va = a.materialVariant ?? 0;
    const vb = b.materialVariant ?? 0;
    if (va !== vb) return va - vb;
    if (a.z !== b.z) return a.z - b.z;
    return a.id - b.id;
  };
}
