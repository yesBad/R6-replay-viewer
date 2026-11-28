/**
 * Gadget effects from the forge (unit 42): resolve a replay entity's spawn resource uid
 * (`DeviceTrack.assetUid`) to its gadget archetype and visual effect family.
 *
 *   const r = resolveGadgetFx(forge, '359470845379'); // → { fx: 'smoke', archetype: '238373638727', … }
 *
 * Particle textures: the gadget archetypes reference meshes, materials, GUI icons and shared 0x47B2697D
 * blobs (animation-sized) but no particle-system or flipbook texture within five reference hops (BFS from
 * the smoke / frag archetypes, 103 nodes). The game's FX are not reachable by uid from gameplay data, so the
 * renderer draws procedural sprites (marked as fallback there). See docs/units/42-fx.md.
 */
import type { Forge } from '../core/forge';
import {
  ARCHETYPE_FX,
  type ArchetypeFx,
  fxForGadgetName,
  type GadgetFx,
  KIND_GADGET_ARCHETYPE,
} from './archetypes';

export { ARCHETYPE_FX, type ArchetypeFx, fxForGadgetName, type GadgetFx, KIND_GADGET_ARCHETYPE };

export interface ResolvedGadgetFx extends ArchetypeFx {
  assetUid: string;
  /** The table key that matched: the asset itself or its parent archetype. */
  archetype: string;
}

/** Minimal forge surface used here (so tests can pass a fake). */
export type ForgeLike = Pick<Forge, 'read' | 'kindOf'> & {
  reader: Pick<Forge['reader'], 'scanRefs'>;
};

/** Parent archetype uids referenced by an asset payload (refs of kind 0x963A496D, in payload order). */
export function archetypeParents(forge: ForgeLike, assetUid: string | bigint): string[] {
  const uid = BigInt(assetUid);
  const res = forge.read(uid);
  if (!res) return [];
  const out: string[] = [];
  for (const r of forge.reader.scanRefs(res.payload, { exclude: uid }))
    if (forge.kindOf(r.uid) === KIND_GADGET_ARCHETYPE) out.push(r.uid.toString());
  return out;
}

/** Effect of an asset: the asset's own entry, else the first parent archetype with an entry. */
export function resolveGadgetFx(forge: ForgeLike, assetUid: string | bigint): ResolvedGadgetFx | undefined {
  const key = BigInt(assetUid).toString();
  const own = ARCHETYPE_FX[key];
  if (own) return { ...own, assetUid: key, archetype: key };
  for (const p of archetypeParents(forge, key)) {
    const e = ARCHETYPE_FX[p];
    if (e) return { ...e, assetUid: key, archetype: p };
  }
  return undefined;
}

/** Resolve many asset uids → `{ assetUid: fx }` (unknown uids are left out). */
export function gadgetFxTable(forge: ForgeLike, assetUids: Iterable<string>): Record<string, GadgetFx> {
  const out: Record<string, GadgetFx> = {};
  for (const u of [...new Set(assetUids)].sort()) {
    const r = resolveGadgetFx(forge, u);
    if (r) out[u] = r.fx;
  }
  return out;
}
