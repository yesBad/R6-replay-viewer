/**
 * Gadget effects from the forge (unit 42): resolve a replay entity's spawn resource uid
 * (`DeviceTrack.assetUid`) to its gadget archetype and visual effect family.
 *
 *   const r = resolveGadgetFx(forge, '359470845379'); // → { fx: 'smoke', archetype: '238373638727', … }
 *
 * Particle textures (unit 44): particle effects (kind 94329D73) reference their sprite sheets through
 * TextureMapSpecs whose uids are often < 2^32, which the generic reference scan skips — so unit 42's search
 * found none. `effect.ts` reads them, `sprites.ts` names the sheets per particle role, `library.ts` builds
 * the sprite atlas the renderer uses (`<cache>/fx/`). See docs/research/fx.md.
 */
import type { Forge } from '../core/forge';
import {
  ARCHETYPE_FX,
  type ArchetypeFx,
  fxForGadgetName,
  type GadgetFx,
  KIND_GADGET_ARCHETYPE,
} from './archetypes';

// unit 44: particle sprite library
export { type EffectLut, type EffectTextureRef, effectLuts, effectTextureRefs, KIND_EFFECT } from './effect';
// unit 52: effect sets (lights, surface responses, mesh maps), renderer flags and sub-emitter events
export {
  effectSetLight,
  effectSetMeshMaps,
  KIND_EFFECT_SET,
  parseEffectSet,
  responseImpactEffect,
} from './effectSet';
export {
  decodeEmitter,
  effectEmitters,
  emitterEvents,
  FX_CURVE_SAMPLES,
  FX_MODULE,
  FX_RENDER_FIELDS,
  type FxGraph,
  type FxModule,
  parseEffectGraph,
  renderFlags,
} from './emitters';
export {
  buildFxLibrary,
  FX_LIBRARY_FILE,
  FX_LIBRARY_VERSION,
  type FxBuildOptions,
  type FxBuildSource,
  forgeFxSource,
  readEffectInfo,
  readFxLibrary,
  writeFxLibraryDir,
} from './library';
// unit 59: muzzle tables per weapon and barrel, blinding gadgets' screen effects
export {
  BARREL_SLOT,
  barrelSlot,
  type FxMuzzleSource,
  readMuzzleTable,
  resolveMuzzles,
  weaponFireRecord,
  weaponMuzzleTable,
} from './muzzle';
export { FX_SCREEN_DETONATIONS, readScreenEffect, readSetCurves, statusFadeTime } from './screen';
export {
  FX_BLOOD_EFFECTS,
  FX_DECODED_EFFECTS,
  FX_EFFECT_SETS,
  FX_GADGET_EFFECTS,
  FX_IMPACT_EFFECTS,
  FX_MUZZLE,
  FX_SPRITE_TABLE,
  type FxSpriteSpec,
  impactFamilyOf,
} from './sprites';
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
