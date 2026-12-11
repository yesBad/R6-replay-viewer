/** @r6/forge — Siege `.forge` reader and asset extraction (Node: fs + koffi). */

export * from './animation';
export { assetCodeVersion, UI_BUILD_VERSION } from './assetVersions';
export {
  ATTACHMENT_BUILD_VERSION,
  attachmentKey,
  buildAttachment,
  buildAttachments,
  resolveAttachment,
} from './attachment';
export {
  buildGuiCatalog,
  extractKnownIcons,
  extractWeaponIcons,
  type KnownIcons,
  WEAPON_ICON_DIR,
  type WeaponIconFile,
} from './catalog';
export { buildCharacter } from './character';
export * from './contracts';
export * from './core/bytes';
export * from './core/container';
export * from './core/forge';
export * from './core/forgeIndex';
export * from './core/jobs';
export * from './core/oodle';
export * from './core/png';
export * from './core/preview';
export * from './core/reader';
export * from './core/selfCheck';
export * from './core/texture';
export * from './core/walker';
export * from './decal';
export * from './depot';
export { runUiJob } from './extract';
export { extractFonts } from './fonts';
export {
  archetypeParents,
  buildFxLibrary,
  type EffectLut,
  type EffectTextureRef,
  effectLuts,
  effectTextureRefs,
  FX_GADGET_EFFECTS,
  FX_IMPACT_EFFECTS,
  FX_LIBRARY_FILE,
  FX_LIBRARY_VERSION,
  FX_SPRITE_TABLE,
  type FxBuildOptions,
  type FxBuildSource,
  type FxSpriteSpec,
  forgeFxSource,
  type GadgetFx,
  gadgetFxTable,
  KIND_EFFECT,
  type ResolvedGadgetFx,
  readEffectInfo,
  readFxLibrary,
  resolveGadgetFx,
  resolveMuzzles,
  writeFxLibraryDir,
} from './fx';
export {
  buildGadget,
  buildGadgets,
  GADGET_BUILD_VERSION,
  type GadgetHints,
  gadgetInfo,
  gadgetKey,
  lookupGadgetInfo,
  resolveGadget,
} from './gadget';
export {
  assertValidMapScene,
  buildMapScene,
  buildMapSceneDetailed,
  exportMapSceneGlb,
  forgeSource,
  MAPSCENE_BUILD_VERSION,
  MapSceneEmptyError,
  MapSceneValidationError,
  validateMapScene,
  writeMapSceneFiles,
} from './mapscene';
export { readMaterial, readTextureMap } from './material';
export { decodeMesh } from './mesh';
export { extractOperatorImage } from './operator';
export { type PlayableAudio, plugToPlayable, wemToPlayable } from './sound/codecs';
export {
  type BuildMediaIndexOptions,
  buildMediaIndex,
  type MediaIndexWithMeta,
  mediaLookup,
  readMediaBytes,
} from './sound/media';
export { buildSoundMap } from './sound/soundmap';
export { loadNames, parseBank, resolveEvent } from './sound/wwise';
export {
  catalogueMapForges,
  ensureWorldIndexed,
  type MapForgeInfo,
  parseWorldMissing,
  readMapPlacements,
  type WorldMissingReason,
  WorldNotFoundError,
  worldPackageForges,
} from './world';
