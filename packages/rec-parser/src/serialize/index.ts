/**
 * RoundData disk cache. OWNER: unit 05.
 *   codec.ts  encodeRound / decodeRound (portable "R6RD" format, magic + version + meta block)
 *   cache.ts  createRoundCache(dir): per-`.rec` entries invalidated by source size + mtime + parser id
 */
export {
  createRoundCache,
  defaultParserId,
  type RoundCache,
  type RoundCacheOptions,
  type RoundCacheStats,
} from './cache';
export {
  decodeRound,
  encodeRound,
  ROUND_CACHE_VERSION,
  RoundCacheFormatError,
  type RoundCacheMeta,
  readRoundCacheMeta,
  roundCacheMetaBytes,
} from './codec';
