/**
 * SoundMap builder (sound.md): weapon bank classifier (BNK_S_W_<Class>_<Weapon>: 3P single/auto/
 * suppressed, 1P, reloads), curated weapon → bank table, category rules → SoundMap of SoundRecipes,
 * persisted to `<cacheDir>/sound/soundmap.json` by the sound job. OWNER: unit 17.
 *
 *   buildSoundMap(ctx, media)               real install (MediaIndex + unit 16 parseBank/resolveEvent)
 *   buildSoundMapFrom(provider, opts)       any SoundMapProvider (tests inject synthetic banks)
 *
 * Unit 40 adds the destruction rules (destruction.ts) and the game-data scan they need (surfaces.ts):
 * impact decal → surface material, map entity → object sound components.
 */
import { WEAPONS } from '@r6/game-data';
import type { SoundMap } from '@r6/shared';
import type { JobContext, MediaIndex } from '../../contracts';
import { buildSoundMapFrom } from './build';
import { createForgeProvider, type ForgeProviderOptions } from './forgeProvider';
import { type SurfaceScan, scanSurfaces } from './surfaces';

/**
 * Version of the soundmap builder's output. The sound asset's code version (assetVersions.ts) should include
 * it so a rule change rebuilds cached sound maps. 2: unit 40 destruction categories, surface materials,
 * object sounds. 3: unit 131 game-parameter (RTPC) curves on loop layers. 4: unit 143 weapon hashes named
 * from the shot stream (`@r6/game-data` SHOT_HASHES) in `weaponHashToKey`. 5: unit 148 randomizer ranges on
 * layers, game-parameter defaults and the first-person input on curves, weapon switch and revive categories
 * (units 143 and 148 each went 3 → 4 on their own branches; the merge of both is 5).
 */
export const SOUNDMAP_BUILD_VERSION = 5;

export { type BuildSoundMapOptions, buildSoundMapFrom, knownNames, soundMapStats } from './build';
export {
  classifyWeaponBank,
  GUNFIRE_PLUGIN_ID,
  idFamilies,
  orderFamily,
  type WeaponBankClassification,
  type WeaponEventRole,
} from './classify';
export { destructionRules, destructionStats } from './destruction';
export { fnv1Lower, parseNameList } from './fnv';
export {
  containerKind,
  createForgeProvider,
  extractBankBlob,
  type ForgeProviderOptions,
  lpfToHz,
  readSoundTags,
  SOUND_TAGS_FILE,
  scanGunfireNames,
  soundTagFiles,
  USER_SOUND_TAGS_FILE,
  WWNAMES_FILES,
} from './forgeProvider';
export * from './provider';
export {
  ALL_CATEGORIES,
  AMBIENCE_BANKS,
  ambienceMapKey,
  CATEGORY_DEFAULTS,
  CURVES,
  categoryDefaults,
  DESTRUCTION_BANKS,
  DESTRUCTION_CATEGORIES,
  DESTRUCTION_DEFAULTS,
  DESTRUCTION_FALLBACKS,
  DESTRUCTION_NAMED_RULES,
  FALLBACKS,
  GAME_PARAM_ID_INPUTS,
  GAME_PARAM_INPUTS,
  INIT_BANK_ID,
  isDestructionCategory,
  NAMED_RULE_CONFIDENCE,
  NAMED_RULES,
  RULE_BANKS,
} from './rules';
export {
  joinSurfaceRecords,
  type ObjectSoundComponent,
  parseDecalSet,
  parseImpactFx,
  parseObjectSound,
  parseSoundSwitch,
  type ScanSurfacesOptions,
  SURFACE_CLASS,
  SURFACE_FORGES,
  type SurfaceRecords,
  type SurfaceScan,
  scanSurfaces,
  WWISE_ID_MARKER,
  wwiseIdsAfterMarker,
} from './surfaces';
export { createSyntheticProvider } from './synthetic';
export { buildVariants, voiceToLayer } from './variants';
export {
  classifyBankNames,
  lookupWeaponKey,
  normWeaponName,
  parseWeaponBankName,
  WEAPON_TABLE,
  type WeaponBankClass,
  type WeaponBankName,
  type WeaponRow,
  weaponEntries,
  weaponNameIndex,
} from './weapons';
export { WEAPON_UID_HINTS, type WeaponUidHint } from './weaponUids';

export async function buildSoundMap(
  ctx: JobContext,
  media: MediaIndex,
  opts: ForgeProviderOptions & { surfaces?: SurfaceScan | false } = {},
): Promise<SoundMap> {
  if (!media.banks.length)
    ctx.log('soundmap: the media index lists no banks — the sound map will be empty (no recipes)');
  const provider = createForgeProvider(ctx, media, opts);
  let surfaces = opts.surfaces || undefined;
  if (opts.surfaces === undefined && media.banks.length) {
    ctx.progress({ phase: 'soundmap', done: 0, total: 1, message: 'surface materials and object sounds' });
    try {
      surfaces = scanSurfaces(ctx.forge, { signal: ctx.signal, log: (m) => ctx.log(`soundmap: ${m}`) });
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      ctx.log(`soundmap: surface scan failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const map = await buildSoundMapFrom(provider, {
    surfaces,
    names: provider.names,
    weaponHashes: WEAPONS.map((w) => ({ hash: w.hash, name: w.name })),
    signal: ctx.signal,
    onProgress: (done, total, message) => ctx.progress({ phase: 'soundmap', done, total, message }),
  });
  const s = map.stats;
  if (s)
    ctx.log(
      `soundmap: ${s.recipes} recipes, ${s.categories.covered}/${s.categories.total} categories, ` +
        `${s.weaponBanks.classified}/${s.weaponBanks.loaded} weapon banks classified`,
    );
  const d = s?.destruction;
  if (d)
    ctx.log(
      `soundmap: destruction ${Object.entries(d.byCategory)
        .map(([c, n]) => `${c} ${n}`)
        .join(
          ', ',
        )} · ${d.impactTypes} impact types → ${d.materialStates} materials · ${d.objectSets} object sets / ` +
        `${d.objectEntities} entities · ${d.gadgets} gadgets${d.missing.length ? ` · missing ${d.missing.join(', ')}` : ''}`,
    );
  return map;
}
