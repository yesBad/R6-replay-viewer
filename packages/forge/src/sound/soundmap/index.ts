/**
 * SoundMap builder (sound.md): weapon bank classifier (BNK_S_W_<Class>_<Weapon>: 3P single/auto/
 * suppressed, 1P, reloads), curated weapon → bank table, category rules → SoundMap of SoundRecipes,
 * persisted to `<cacheDir>/sound/soundmap.json` by the sound job. OWNER: unit 17.
 *
 *   buildSoundMap(ctx, media)               real install (MediaIndex + unit 16 parseBank/resolveEvent)
 *   buildSoundMapFrom(provider, opts)       any SoundMapProvider (tests inject synthetic banks)
 */
import { WEAPONS } from '@r6/game-data';
import type { SoundMap } from '@r6/shared';
import type { JobContext, MediaIndex } from '../../contracts';
import { buildSoundMapFrom } from './build';
import { createForgeProvider, type ForgeProviderOptions } from './forgeProvider';

export { type BuildSoundMapOptions, buildSoundMapFrom, knownNames, soundMapStats } from './build';
export {
  classifyWeaponBank,
  GUNFIRE_PLUGIN_ID,
  idFamilies,
  orderFamily,
  type WeaponBankClassification,
  type WeaponEventRole,
} from './classify';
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
  FALLBACKS,
  NAMED_RULES,
  RULE_BANKS,
} from './rules';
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
  opts: ForgeProviderOptions = {},
): Promise<SoundMap> {
  if (!media.banks.length)
    ctx.log('soundmap: the media index lists no banks — the sound map will be empty (no recipes)');
  const provider = createForgeProvider(ctx, media, opts);
  const map = await buildSoundMapFrom(provider, {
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
  return map;
}
