/**
 * Decals (phase 4, unit 41): replay decal definitions (forge kind 0x65F6B5B2) → decal materials and
 * textures, extracted once per install into `<cacheDir>/decals/` (format: @r6/shared contracts/decals.ts).
 * Not exported from the package index yet (owned by another unit): the desktop main process imports this
 * module by path until the coordinator adds `export * from './decal'` to packages/forge/src/index.ts.
 */
export {
  DECAL_DEF_MIN_PAYLOAD,
  type DecalDefRecord,
  decalDefUidOf,
  KIND_DECAL_DEF,
  parseDecalDef,
} from './def';
export {
  buildDecalLibrary,
  collectDecalDefs,
  DECAL_LIBRARY_FILE,
  DECAL_LIBRARY_VERSION,
  type DecalBuildOptions,
  type DecalBuildSource,
  type DecalSubFile,
  type DecalWriter,
  decalMaterialTextures,
  dirDecalWriter,
  forgeDecalSource,
  publishDecalLibrary,
  readDecalLibrary,
  writeDecalLibraryDir,
} from './library';
export { DECAL_SEED_UIDS } from './seeds';
