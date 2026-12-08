/**
 * Which game build a local install is (unit 76): its replay build `code` and season.
 *
 *   1. The build catalog (`@r6/game-data` `buildForManifest`) by the content depot's manifest id from
 *      appmanifest_359550.acf `InstalledDepots` — exact.
 *   2. Else the newest replay header in the install's MatchReplay folder — the game recorded it, so it is
 *      the install's build unless Steam updated the install afterwards. With a known manifest that the
 *      catalog lacks, the replay (code and season) counts only when it was recorded after the acf's `LastUpdated`.
 */
import { buildForManifest, SIEGE_DEPOTS, seasonOfVersion, steamBuildForManifest } from '@r6/game-data';

export interface InstallIdentityInput {
  /** Depot id → manifest id (appmanifest `InstalledDepots`). */
  manifests?: Record<string, string>;
  /** appmanifest `LastUpdated`, epoch seconds. */
  lastUpdated?: number;
  /** Header of the newest replay in the install's MatchReplay folder. */
  newestReplay?: { version?: string; code?: number; startTime?: number };
}

export interface InstallIdentity {
  season?: string;
  code?: number;
  /** Where `code` came from: the catalog (by manifest) or the newest replay (a guess). */
  codeFrom?: 'catalog' | 'replay';
}

export function installIdentity(i: InstallIdentityInput): InstallIdentity {
  const content = i.manifests?.[SIEGE_DEPOTS.content];
  const cat = content ? buildForManifest(SIEGE_DEPOTS.content, content) : undefined;
  if (cat) return { code: cat.code, season: cat.season, codeFrom: 'catalog' };
  // A Steam build the catalog knows but no replay code yet (e.g. a new season): the season is still exact.
  const steam = content ? steamBuildForManifest(SIEGE_DEPOTS.content, content) : undefined;
  const r = i.newestReplay;
  const out: InstallIdentity = {};
  if (steam?.season) out.season = steam.season;
  const recordedAfterUpdate =
    !content ||
    i.lastUpdated === undefined ||
    (r?.startTime !== undefined && r.startTime >= i.lastUpdated * 1000);
  if (!r || !recordedAfterUpdate) return out;
  const season = r.version ? seasonOfVersion(r.version) : undefined;
  if (season && !steam) out.season = season;
  if (r.code) {
    out.code = r.code;
    out.codeFrom = 'replay';
  }
  return out;
}
