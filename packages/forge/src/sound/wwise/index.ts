/**
 * Wwise model (sound.md §3–4): HIRC v154 parser (strict per-object size check), event → action →
 * container resolution → WwiseVoice[]; FNV-1 names from wwnames (downloaded at first run into the cache,
 * never bundled) plus names embedded in banks. OWNER: unit 16.
 *
 *   const bank = parseBank(payload.subarray(16, 16 + size)); // bank blob (BKHD…) or the whole payload
 *   const banks = loadBanks(forge, { media });              // Map<bankId, WwiseBank>
 *   resolveEvent(banks, fnv1Lower('Play_S_G_Grenade_Frag_Explo'));
 *   eventVariants(banks, eventId);                          // SoundRecipe-shaped variants
 *   await ensureWwnames(cacheDir);                          // first run → <cacheDir>/sound/wwnames.txt
 *   const names = loadCachedNames(cacheDir, banks.values());
 */
import './types';

export {
  BANK_CLASS,
  type BankCheck,
  type BankChunk,
  bankBlob,
  checkBank,
  type GameParamDefault,
  type GlobalSettings,
  getObject,
  type HircIndexEntry,
  LANGUAGE_SFX,
  type ParsedBank,
  parseBank,
  parseBankOrThrow,
  readGlobalSettings,
  STMG_VERSION,
} from './bank';
export { type BankRef, type LoadBanksOptions, loadBanks, readBank, scanBankRefs } from './banks';
export * from './hirc';
export { bankNames, loadNames, nameOf, WWNAMES_ATTRIBUTION, WWNAMES_URL, wwiseId } from './names';
export {
  type EnsureWwnamesOptions,
  type EnsureWwnamesResult,
  ensureWwnames,
  loadCachedNames,
  WWNAMES_CACHE_FILE,
  wwnamesPath,
} from './namesCache';
export { BinReader, BinWriter, HircRangeError } from './reader';
export {
  attenuationInfo,
  banksWithObject,
  chainRtpcs,
  curveGainToDb,
  type EventVariants,
  eventVariants,
  findObject,
  type ResolvedAction,
  type ResolvedEvent,
  type ResolvedKind,
  type ResolvedNode,
  type ResolveOptions,
  refreshBankIndex,
  resolveEvent,
  resolveEventTree,
  rtpcCurve,
} from './resolve';
export type { WwiseAttenuation, WwiseRtpc } from './types';
