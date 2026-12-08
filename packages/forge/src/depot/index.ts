/**
 * DepotDownloader manifest listings and file selection (unit 74).
 *
 * `-manifest-only` writes `manifest_<depot>_<manifest>.txt` (real samples: docs/research/depot/). Selection
 * turns a listing into the files a scope needs, and `toFilelist` into DepotDownloader `-filelist` text.
 * `diffListings` tells which files two builds share. Pure functions: no file system or process access.
 * Report: docs/units/74-depot-filelist.md.
 */

export {
  type BankContent,
  classifyDepotPath,
  type DepotFileClass,
  type DepotFileRole,
  mapGroupOf,
} from './classify';
export { type DepotListingDiff, diffListings } from './diff';
export { filelistIncludes, filelistLine, type ParsedFilelist, parseFilelist, toFilelist } from './filelist';
export {
  DEPOT_FILE_FLAG,
  type DepotFile,
  type DepotListing,
  depotPathKey,
  isDepotDirectory,
  isDepotInstallScript,
  parseManifestListing,
} from './listing';
export { listMapGroups, MAP_FORGE_KEYS, type MapForgeKey, type MapGroupMatch, resolveMapGroup } from './maps';
export {
  DEFAULT_TEXTURE_TIER,
  type DepotSelection,
  type DepotSelectOptions,
  formatBytes,
  selectDepotFiles,
} from './select';
export { parseStreamingInstall, type StreamingInstall, streamingMissionOf } from './streaming';
