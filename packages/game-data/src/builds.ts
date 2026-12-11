/**
 * Game build catalog (unit 73).
 *
 * A replay header carries `version` (`Y11S3_Alpha04`) and a build `code` (`10030685`). On Steam (app 359550) a
 * game build is a pair of depot manifests: 359551 (the whole game: RainbowSix.exe + every forge) and 377237 (small
 * support files). This module maps between replay codes, seasons and Steam manifests.
 *
 * Two tables:
 * - `STEAM_BUILDS`: every public Steam build we know (SteamDB depot history, each manifest fetched with
 *   DepotDownloader `-manifest-only`), oldest first.
 * - `GAME_BUILDS`: replay build codes (our replay corpus + r6-dissect's season codes), each linked to the Steam
 *   build it ran on when known.
 *
 * Method, sources and the per-patch update procedure: docs/research/game-builds.md.
 * The season codes `Y7S1` … `Y10S3_1` are from r6-dissect `dissect/version.go` (MIT, © redraskal).
 *
 * Browser-safe: no Node imports.
 */

/** Steam app id of Rainbow Six Siege. */
export const SIEGE_APP_ID = 359550;

/** Steam depots of app 359550 (coordinator, DepotDownloader 3.4.0 `-manifest-only`, 2026-12-08). */
export const SIEGE_DEPOTS = {
  /** The game: RainbowSix.exe, 285 forges, 483 files, 52,963,963,405 bytes (manifest 4626296325385318099). */
  content: '359551',
  /** Readme only (2016). */
  readme: '359552',
  /** Small support files: install vdf, defaultargs.dll, streaminginstall.ini, readmes (5.7 MB). */
  support: '377237',
} as const;

/** Day the catalog was last checked against SteamDB and DepotDownloader (UTC). */
export const CATALOG_CHECKED = '2026-12-08';

/** Where the catalog's facts come from (cited by `sources`). */
export const BUILD_SOURCES = {
  steamdb359551:
    'https://steamdb.info/depot/359551/ (manifest history; Wayback snapshots in docs/research/game-builds.md)',
  steamdb377237:
    'https://steamdb.info/depot/377237/ (manifest history; Wayback snapshots in docs/research/game-builds.md)',
  depotDownloader: 'DepotDownloader 3.4.0 -manifest-only, 2026-12-08 (docs/research/depot/manifests.tsv)',
  depotListings:
    'DepotDownloader 3.4.0 -manifest-only, 2026-12-11: listings docs/research/depot/manifest_359551_<id>.txt (unit 141)',
  steamNews:
    'https://store.steampowered.com/news/app/359550 (ISteamNews/GetNewsForApp; dates in docs/research/game-builds.md)',
  r6Dissect: 'https://github.com/redraskal/r6-dissect/blob/main/dissect/version.go (MIT)',
  replays: 'MatchReplay/ replay headers (version, code, starttime), table in docs/research/game-builds.md',
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Seasons

export interface SeasonInfo {
  /** `Y11S3`. */
  id: string;
  /** Operation name. */
  name?: string;
  /** Launch day on Steam (UTC, `YYYY-MM-DD`): the launch announcement or patch-notes addendum. */
  launch?: string;
  sources: string[];
}

/** Seasons with a known launch day (Steam news), oldest first. */
export const SEASONS: SeasonInfo[] = [
  { id: 'Y8S2', name: 'Dread Factor', launch: '2023-05-31', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y8S3', name: 'Heavy Mettle', launch: '2023-08-29', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y8S4', name: 'Deep Freeze', launch: '2023-12-06', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y9S1', name: 'Deadly Omen', launch: '2024-03-12', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y9S2', name: 'New Blood', launch: '2024-06-11', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y9S3', name: 'Twin Shells', launch: '2024-09-10', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y9S4', name: 'Collision Point', launch: '2024-12-04', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y10S1', name: 'Prep Phase', launch: '2025-03-04', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y10S2', name: 'Siege X', launch: '2025-06-10', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y10S3', name: 'High Stakes', launch: '2025-09-02', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y10S4', name: 'Tenfold Pursuit', launch: '2025-12-02', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y11S1', name: 'Silent Hunt', launch: '2026-03-03', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y11S2', name: 'System Override', launch: '2026-06-02', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y11S3', name: 'Split Fire', launch: '2026-09-01', sources: [BUILD_SOURCES.steamNews] },
  { id: 'Y11S4', name: 'Vital Signal', launch: '2026-12-01', sources: [BUILD_SOURCES.steamNews] },
];

const SEASON_RE = /^\s*Y(?:EAR)?[\s_-]*(\d{1,2})[\s_-]*S(?:EASON)?[\s_-]*([1-4])(?!\d)/i;

/**
 * Season of a header `version`: `Y11S3_Alpha04` → `Y11S3`. Also the older and looser forms (`Y8S1`, `y8s4`,
 * `Y9S1Update3`, `Y10S2_1`, `Y10S2.1`, `Y5S3 Patch 2`, `Year 8 Season 4`). Undefined when it is not a season.
 */
export function seasonOfVersion(version: string): string | undefined {
  const m = SEASON_RE.exec(version);
  if (!m) return undefined;
  const year = Number(m[1]);
  return year >= 1 ? `Y${year}S${Number(m[2])}` : undefined;
}

function seasonKey(s: string): number {
  const m = /^Y(\d+)S(\d+)/i.exec(s);
  return m ? Number(m[1]) * 100 + Number(m[2]) : -1;
}

/** Orders `Y<year>S<season>` ids; unknown ids sort first. */
export function compareSeasons(a: string, b: string): number {
  return seasonKey(a) - seasonKey(b);
}

/** The season after `season` (`Y8S4` → `Y9S1`). */
export function nextSeason(season: string): string | undefined {
  const m = /^Y(\d+)S([1-4])$/i.exec(season);
  if (!m) return undefined;
  const y = Number(m[1]);
  const s = Number(m[2]);
  return s === 4 ? `Y${y + 1}S1` : `Y${y}S${s + 1}`;
}

/**
 * The season of the UTC day of `time` (ISO or epoch ms), from `SEASONS` launch days. Day-level: on a launch day it
 * already names the new season, although the old build stays public until the patch goes live (about 14:00 UTC);
 * for a replay time prefer `steamBuildAt(time)?.season`.
 */
export function seasonAt(time: string | number): string | undefined {
  const day = isoDay(time);
  if (!day) return undefined;
  let found: string | undefined;
  for (const s of SEASONS) if (s.launch && s.launch <= day) found = s.id;
  return found;
}

function isoDay(time: string | number): string | undefined {
  const d = new Date(time);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------------------------------------------
// Steam builds

/** One public Steam build of app 359550: what Steam served between `from` and `until`. */
export interface SteamBuildInfo {
  /** depot id → manifest id. 359551 always; 377237 when its history is known. */
  manifests: Record<string, string>;
  /** When it became Steam's public build (UTC ISO; SteamDB depot history). */
  from: string;
  /** When the next public build replaced it. Undefined for the live build, or when the next one is not known. */
  until?: string;
  /** True when the next public build is unknown (a gap in the history), so `until` is unknown. */
  gapAfter?: boolean;
  /** Creation date of the 359551 manifest (UTC ISO; DepotDownloader `Manifest ID / date`). */
  date?: string;
  /** Season live when it became public. */
  season?: string;
  /** Patch label when it is a season launch or numbered patch (`Y11S3.3`); hotfixes have none. */
  patch?: string;
  /** Replay build codes seen with this build. */
  codes: number[];
  /** 359551 file count and bytes on disk (DepotDownloader). */
  files?: number;
  bytes?: number;
  /** True when every manifest was fetched with DepotDownloader `-manifest-only`. */
  verified: boolean;
  sources: string[];
  notes?: string;
}

interface SteamRow {
  from: string;
  m359551: string;
  m377237?: string;
  date?: string;
  files?: number;
  bytes?: number;
  verified: boolean;
  patch?: string;
}

/** `from m359551 m377237 created files bytes v [patch]`, `-` = unknown, `v` = verified with DepotDownloader. */
function parseRow(line: string): SteamRow {
  const parts = line.split(' ');
  const [from, m359551, m377237, date, files, bytes, verified, patch] = parts;
  const opt = (s: string | undefined) => (s && s !== '-' ? s : undefined);
  const num = (s: string | undefined) => (opt(s) ? Number(s) : undefined);
  const bad =
    parts.length < 7 ||
    parts.length > 8 ||
    !from ||
    Number.isNaN(Date.parse(from)) ||
    !/^\d{1,20}$/.test(m359551 ?? '') ||
    (opt(m377237) !== undefined && !/^\d{1,20}$/.test(m377237!)) ||
    (opt(date) !== undefined && Number.isNaN(Date.parse(date!))) ||
    [num(files), num(bytes)].some((n) => n !== undefined && !Number.isSafeInteger(n)) ||
    (verified !== 'v' && verified !== '-');
  if (bad || !from || !m359551) throw new Error(`bad build row: ${line}`);
  return {
    from,
    m359551,
    m377237: opt(m377237),
    date: opt(date),
    files: num(files),
    bytes: num(bytes),
    verified: verified === 'v',
    patch: opt(patch),
  };
}

/**
 * Public builds, oldest first, one per line: public-from (UTC), 359551 manifest, 377237 manifest, 359551 creation
 * date, files, bytes on disk, `v` when fetched with DepotDownloader, patch label. Generated from the SteamDB history
 * and DepotDownloader `-manifest-only` (docs/research/game-builds.md "Adding a build"). `GAPS_AFTER` marks where
 * the history is incomplete.
 */
const STEAM_ROWS: SteamRow[] = [
  // <steam-builds>
  '2023-09-26T14:14:45Z 4687217675313436213 - - - - -',
  '2023-10-10T13:55:46Z 3005637025719884427 - - - - -',
  '2023-11-02T14:08:02Z 7834975795756188323 - - - - -',
  '2023-11-14T15:37:56Z 8261172581406753170 - - - - -',
  '2023-12-06T15:02:14Z 4120012700594876112 - - - - - Y8S4.0',
  '2023-12-12T14:34:14Z 2864858815171190508 - - - - -',
  '2023-12-14T14:04:52Z 7924714545170578579 - - - - -',
  '2024-01-23T14:27:27Z 4574383586964654724 - - - - - Y8S4.2',
  '2024-02-15T14:40:54Z 4957295777170965935 - - - - -',
  '2024-03-12T14:43:39Z 6892428288436295143 - 2024-03-06T20:29:45Z 517 58432961634 v Y9S1.0',
  '2025-02-18T14:04:30Z 4642385321366227870 - 2025-02-12T18:36:37Z 485 55316615874 v',
  '2025-03-04T14:42:06Z 8542711540144632540 - 2025-02-26T19:48:14Z 531 56749537216 v Y10S1.0',
  '2025-03-24T13:04:56Z 1124664615834747603 - 2025-03-17T23:47:30Z 433 54934116851 v Y10S1.1',
  '2025-04-01T13:05:12Z 1501131478465634136 - 2025-03-26T18:33:51Z 442 54949456303 v Y10S1.2',
  '2025-04-15T13:07:38Z 4314737994484415168 - 2025-04-08T18:36:04Z 451 54981226155 v Y10S1.3',
  '2025-04-16T15:02:34Z 2619322944995294928 - 2025-04-15T20:21:19Z 451 54984718138 v',
  '2025-05-08T14:49:13Z 8316097480525415272 - 2025-05-05T18:06:32Z 452 55001307198 v',
  '2025-05-29T14:43:52Z 4662921505265408209 - 2025-05-27T13:20:28Z 452 55023056291 v',
  '2025-06-10T14:56:03Z 6611725107569708134 - 2025-05-27T20:33:29Z 368 60098530194 v Y10S2.0',
  '2025-06-12T13:05:09Z 1394312621187819939 - 2025-06-05T20:47:58Z 403 60275453276 v Y10S2.1',
  '2025-06-25T13:06:00Z 6061565907083200123 - 2025-06-17T19:27:00Z 407 60274034767 v',
  '2025-07-02T13:04:00Z 6925472623971451658 - 2025-06-27T00:14:59Z 442 60342177117 v Y10S2.2',
  '2025-07-09T13:03:42Z 3493423824299973982 - 2025-07-07T18:14:20Z 442 60346859379 v',
  '2025-07-15T13:04:35Z 2653837703293034776 - 2025-07-09T20:13:52Z 464 60392158645 v Y10S2.3',
  '2025-07-16T20:01:49Z 7392890007335688523 - 2025-07-16T20:01:49Z 464 60401983022 v',
  '2025-07-29T13:04:38Z 1059787441176623001 - 2025-07-22T17:37:57Z 467 60477906182 v',
  '2025-08-12T13:06:26Z 2774763980088642828 - 2025-08-06T20:47:59Z 467 60477824807 v',
  '2025-09-02T13:11:28Z 3386993545255462336 - 2025-08-27T20:55:46Z 585 66714272676 v Y10S3.0',
  '2025-09-10T14:27:16Z 4641606602631653188 - 2025-09-03T18:19:26Z 587 66713554332 v',
  '2025-09-16T13:05:59Z 5441402203099330374 - 2025-09-12T23:15:05Z 616 66902631312 v Y10S3.1',
  '2025-09-30T13:06:33Z 2430560996011850105 - 2025-09-23T17:25:04Z 647 67072783166 v Y10S3.2',
  '2025-10-14T13:11:01Z 5014823195679765998 - 2025-10-08T20:32:21Z 669 67258625259 v Y10S3.3',
  '2025-10-22T13:05:18Z 3156665915772117329 2961997611191221459 2025-10-16T19:39:54Z 670 67259908531 v',
  '2025-10-28T13:04:28Z 7939666325985818807 1299767624497710375 2025-10-23T20:08:57Z 670 67260906183 v',
  '2025-11-05T14:05:53Z 2991287519065391053 6414584647978564432 2025-10-30T19:21:54Z 671 67263499719 v',
  '2025-12-02T14:15:15Z 1069953442002204021 2828733550292999297 2025-11-26T21:48:11Z 746 48734608108 v Y10S4.0',
  '2025-12-11T14:06:51Z 196387384873644358 4931715142639389411 2025-12-05T22:27:35Z 779 48782167223 v Y10S4.1',
  '2025-12-18T14:05:09Z 8940650768731128085 4803266074711338548 2025-12-15T19:52:07Z 783 48769993070 v',
  '2026-01-13T14:03:51Z 4048375438599312392 4220154634969299124 2026-01-07T18:52:45Z 783 48776331133 v',
  '2026-01-20T14:10:41Z 4662717791508703860 5312359447964179543 2026-01-14T19:47:14Z 647 48249594971 v Y10S4.2',
  '2026-01-27T14:04:40Z 4354596692821223216 4482889201267895411 2026-01-21T19:41:01Z 647 48248295172 v',
  '2026-02-03T14:04:29Z 7977340388054196499 6762993637571164138 2026-01-28T23:32:33Z 647 48243622661 v',
  '2026-02-12T14:07:04Z 886557985338550839 - 2026-02-06T19:14:19Z 647 48232915310 v',
  '2026-03-03T14:21:55Z 2578046229664310133 - 2026-02-25T22:10:06Z 488 50472815665 v Y11S1.0',
  '2026-03-10T13:06:02Z 6395622724833294577 - 2026-03-04T21:57:42Z 488 50473091333 v',
  '2026-03-12T13:04:49Z 9100500991213818344 - 2026-03-10T19:39:49Z 490 50469199609 v',
  '2026-03-24T13:20:46Z 3603372525240993888 - 2026-03-17T20:37:17Z 526 50852268260 v Y11S1.1',
  '2026-04-01T12:05:37Z 2579071229822720685 - 2026-03-26T21:36:30Z 526 50859059806 v',
  '2026-04-14T13:04:48Z 4818476420317968027 - 2026-04-03T09:14:09Z 547 51008371009 v Y11S1.2',
  '2026-04-16T13:04:38Z 53023140557088173 - 2026-04-13T17:59:58Z 547 51007922914 v',
  '2026-04-23T13:04:15Z 1467679724586919633 - 2026-04-17T18:19:51Z 547 51040809928 v',
  '2026-05-05T13:04:10Z 8196236656723257761 - 2026-04-28T17:29:13Z 561 51097181230 v Y11S1.3',
  '2026-07-02T13:04:54Z 1815831298979953973 - 2026-06-26T12:01:58Z 531 49768106335 v',
  '2026-07-14T13:04:34Z 5779881817483877754 - 2026-07-07T18:14:05Z 477 48870801970 v Y11S2.2',
  '2026-07-23T13:05:11Z 5418371405848127675 - 2026-07-17T16:57:27Z 478 48874149425 v',
  '2026-08-04T13:05:09Z 2974559585626797490 - 2026-07-28T19:03:46Z 492 48934066165 v Y11S2.3',
  '2026-08-10T17:49:31Z 8562525939111846234 3438364557114734245 2026-08-06T22:33:05Z 492 48933493153 v',
  '2026-09-01T13:12:01Z 988949771011175541 7037534592044766912 2026-08-26T17:42:49Z 394 49989740777 v Y11S3.0',
  '2026-09-02T19:32:45Z 8842837532710448149 2596889043830139563 2026-09-02T11:39:35Z 394 49993029681 v',
  '2026-09-09T13:05:13Z 6221322461607165703 - 2026-09-04T02:08:10Z 394 50002225815 v',
  '2026-09-22T13:04:31Z 6030979266584029903 1106696668516871752 2026-09-15T20:30:06Z 430 51716847891 v Y11S3.1',
  '2026-09-29T13:04:37Z 1045285420150667783 2588001433951973149 2026-09-23T19:04:37Z 434 51722734215 v',
  '2026-10-15T13:13:18Z 4418122303792612371 3653770337927476377 2026-10-09T19:20:58Z 462 52813061480 v Y11S3.2',
  '2026-10-22T13:12:58Z 641247853806955505 1012175776231488665 2026-10-19T19:55:30Z 462 52811070751 v',
  '2026-11-03T14:04:17Z 3972656483332677519 3206460468946714970 2026-10-27T21:32:54Z 479 52820399790 v Y11S3.3',
  '2026-11-12T14:13:21Z 531256703915714247 5625441307329154784 2026-11-08T22:47:45Z 474 52835035366 v',
  '2026-12-01T14:11:17Z 4626296325385318099 3411406870158493012 2026-11-25T22:52:33Z 483 52963963405 v Y11S4.0',
  // </steam-builds>
].map(parseRow);

/** 359551 manifests after which SteamDB's history is missing (no snapshot covers the next builds). */
const GAPS_AFTER = new Set<string>([
  '6892428288436295143', // 2024-03-12 Y9S1 → next known 2025-02-18
  '8196236656723257761', // 2026-05-05 Y11S1.3 → next known 2026-07-02 (Y11S2 launch 2026-06-02 is missing)
]);

/** Notes on individual Steam builds. */
const STEAM_NOTES: Record<string, string> = {
  '531256703915714247':
    'Y11S3.3 hotfix, Steam public 2026-11-12 … 2026-12-01: served replay codes 10030685 (11-21 … 11-25) and 10048442 ' +
    '(11-26 … 11-30). No Steam depot changed between those code groups.',
  '4626296325385318099':
    'Y11S4 launch (Operation Vital Signal): adds videos\\ui\\y11s4_* and videos\\y11s4_battlepass.webm; RainbowSix.exe ' +
    '349,163,072 B (was 128,456,256). Created 2026-11-25 22:52 but public only on 2026-12-01; serves replay code ' +
    '10050079 (Y11S4_Alpha05, 2026-12-08).',
};

/** Replay codes seen per 359551 manifest (from `CODE_ROWS`, filled below). */
const CODES_BY_MANIFEST = new Map<string, number[]>();

// ---------------------------------------------------------------------------------------------------------------
// Replay build codes

export interface GameBuildInfo {
  /** Replay header build code. */
  code: number;
  /** Header `version` strings seen with this code. */
  versions: string[];
  season: string;
  /** depot id → manifest id (empty when no Steam build is linked). */
  manifests: Record<string, string>;
  /** Manifest date (UTC ISO) of the content depot. */
  date?: string;
  /** First and last replay dates seen with this code (local corpus). */
  seen?: [string, string];
  /** True when the code ↔ manifest pairing was confirmed (replay dates bracket the manifest change, or a download). */
  verified: boolean;
  sources?: string[];
  notes?: string;
  /** Patch label (`Y11S3.3`, or r6-dissect's constant name such as `Y10S2_1`). */
  label?: string;
  /** r6-dissect uses this code as the season's threshold (`code >= Y8S1`): no earlier code is of this season. */
  seasonStart?: boolean;
  /** When the linked Steam build was public (UTC ISO). */
  public?: { from: string; until?: string };
}

interface CodeRow {
  code: number;
  season: string;
  versions?: string[];
  label?: string;
  seasonStart?: boolean;
  seen?: [string, string];
  /** 359551 manifest of the Steam build this code ran on. */
  steam?: string;
  verified: boolean;
  sources: string[];
  notes?: string;
}

const dissect = (code: number, label: string, steam?: string, notes?: string): CodeRow => {
  const season = seasonOfVersion(label) ?? label;
  return {
    code,
    season,
    label,
    seasonStart: label === season,
    steam,
    verified: false,
    sources: steam
      ? [BUILD_SOURCES.r6Dissect, BUILD_SOURCES.steamNews, BUILD_SOURCES.steamdb359551]
      : [BUILD_SOURCES.r6Dissect],
    notes:
      notes ??
      (steam
        ? 'Steam build inferred from the r6-dissect constant name and the patch day; not checked against a replay.'
        : undefined),
  };
};

/** Replay codes, newest first. */
const CODE_ROWS: CodeRow[] = [
  {
    code: 10050079,
    season: 'Y11S4',
    versions: ['Y11S4_Alpha05'],
    label: 'Y11S4.0',
    seen: ['2026-12-08', '2026-12-08'],
    steam: '4626296325385318099',
    verified: true,
    sources: [BUILD_SOURCES.replays, BUILD_SOURCES.steamdb359551, BUILD_SOURCES.depotDownloader],
    notes:
      '4 matches recorded 2026-12-08, inside the public window of 4626296325385318099 (Y11S4 launch, public ' +
      'since 2026-12-01 and still the live manifest on 2026-12-08). Decoded with the Y11S4 profile ' +
      '(docs/research/rec-y11s4.md).',
  },
  {
    code: 10048442,
    season: 'Y11S3',
    versions: ['Y11S3_Alpha04'],
    label: 'Y11S3.3',
    seen: ['2026-11-26', '2026-11-30'],
    steam: '531256703915714247',
    verified: true,
    sources: [BUILD_SOURCES.replays, BUILD_SOURCES.steamdb359551, BUILD_SOURCES.depotDownloader],
    notes:
      '12 matches, 2026-11-26 17:26Z … 2026-11-30 20:06Z, all inside the public window of 531256703915714247 ' +
      '(2026-11-12 … 2026-12-01). Not the live build: the live 4626296325385318099 is Y11S4 (public 2026-12-01). ' +
      'The code changed from 10030685 without any Steam depot change.',
  },
  {
    code: 10030685,
    season: 'Y11S3',
    versions: ['Y11S3_Alpha04'],
    label: 'Y11S3.3',
    seen: ['2026-11-21', '2026-11-25'],
    steam: '531256703915714247',
    verified: true,
    sources: [BUILD_SOURCES.replays, BUILD_SOURCES.steamdb359551, BUILD_SOURCES.depotDownloader],
    notes:
      '23 matches, 2026-11-21 21:13Z … 2026-11-25 20:14Z, all inside the public window of 531256703915714247 ' +
      '(2026-11-12 … 2026-12-01); manifest fetched with DepotDownloader (created 2026-11-08 22:47:45).',
  },
  {
    code: 9636829,
    season: 'Y11S1',
    versions: ['Y11S1_Alpha03'],
    label: 'Y11S1.2',
    seen: ['2026-04-28', '2026-04-28'],
    steam: '1467679724586919633',
    verified: true,
    sources: [
      BUILD_SOURCES.replays,
      BUILD_SOURCES.steamdb359551,
      BUILD_SOURCES.depotDownloader,
      BUILD_SOURCES.depotListings,
    ],
    notes:
      '3 matches, 2026-04-28 15:55Z … 16:35Z, all inside the public window of 1467679724586919633 (2026-04-23 ' +
      '13:04Z … 2026-05-05 13:04Z; its neighbours 53023140557088173 and 8196236656723257761 are in the same ' +
      'SteamDB snapshot, so no build is missing in between). Manifest fetched again on 2026-12-11 (547 files, ' +
      'created 2026-04-17 18:19:51). The 377237 (support) manifest of this window is unknown: SteamDB history ' +
      'for 377237 is missing from 2026-02-14 to 2026-08-10. Downloads only need 359551 (every forge and the exe).',
  },
  {
    code: 9429324,
    season: 'Y10S4',
    versions: ['Y10S4_01'],
    label: 'Y10S4.1',
    seen: ['2026-01-03', '2026-01-06'],
    steam: '8940650768731128085',
    verified: true,
    sources: [
      BUILD_SOURCES.replays,
      BUILD_SOURCES.steamdb359551,
      BUILD_SOURCES.steamdb377237,
      BUILD_SOURCES.depotDownloader,
      BUILD_SOURCES.depotListings,
    ],
    notes:
      '12 matches, 2026-01-03 20:43Z … 2026-01-06 20:55Z, all inside the public window of 8940650768731128085 ' +
      '(2025-12-18 14:05Z … 2026-01-13 14:03Z; its neighbours 196387384873644358 and 4048375438599312392 are in ' +
      'the same SteamDB snapshot). Manifest fetched again on 2026-12-11 (783 files, created 2025-12-15 ' +
      '19:52:07); its 377237 manifest 4803266074711338548 was fetched on 2026-12-08.',
  },
  dissect(9211553, 'Y10S3_1', '5441402203099330374'),
  dissect(9199003, 'Y10S3', '3386993545255462336'),
  dissect(9158643, 'Y10S2_5'),
  dissect(9124272, 'Y10S2_4'),
  dissect(9098584, 'Y10S2_3', '2653837703293034776'),
  dissect(9077538, 'Y10S2_2', '6925472623971451658'),
  dissect(9058361, 'Y10S2_1_1'),
  dissect(9034019, 'Y10S2_1', '1394312621187819939'),
  dissect(8908078, 'Y10S1_3', '4314737994484415168'),
  dissect(8882422, 'Y10S1_2', '1501131478465634136'),
  dissect(8863180, 'Y10S1_1', '1124664615834747603'),
  dissect(8825661, 'Y10S1', '8542711540144632540'),
  dissect(8673114, 'Y9S4'),
  {
    code: 8605680,
    season: 'Y9S3',
    versions: ['Y9S3'],
    label: 'Y9S3',
    seen: ['2024-11-14', '2024-11-27'],
    verified: false,
    sources: [BUILD_SOURCES.replays],
    notes:
      '3 matches, 2024-11-14 22:07Z … 2024-11-27 22:20Z (legacy format). No Steam build linked: SteamDB has no ' +
      '359551 history between 2024-03-12 and 2025-02-18, so its manifests are unknown and its files cannot be ' +
      'downloaded by manifest (`whyNoManifests`).',
  },
  {
    code: 8583286,
    season: 'Y9S3',
    versions: ['Y9S3'],
    label: 'Y9S3',
    seen: ['2024-11-06', '2024-11-06'],
    verified: false,
    sources: [BUILD_SOURCES.replays],
    notes: '1 match, 2024-11-06 20:08Z (legacy format). No Steam build linked (see 8605680).',
  },
  dissect(8506016, 'Y9S3'),
  dissect(8303162, 'Y9S2'),
  dissect(8211379, 'Y9S1Update3'),
  dissect(8111697, 'Y9S1', '6892428288436295143'),
  dissect(7921866, 'Y8S4', '4120012700594876112'),
  dissect(7762708, 'Y8S3'),
  dissect(7601998, 'Y8S2'),
  dissect(7408213, 'Y8S1'),
  dissect(7338571, 'Y7S4'),
  dissect(7040830, 'Y7S2'),
  dissect(6884476, 'Y7S1'),
];

for (const c of CODE_ROWS) {
  if (!c.steam) continue;
  const list = CODES_BY_MANIFEST.get(c.steam) ?? [];
  list.push(c.code);
  CODES_BY_MANIFEST.set(c.steam, list);
}

/** Known public Steam builds, oldest first. */
export const STEAM_BUILDS: SteamBuildInfo[] = STEAM_ROWS.map((r, i): SteamBuildInfo => {
  const next = STEAM_ROWS[i + 1];
  const gapAfter = GAPS_AFTER.has(r.m359551) || undefined;
  const manifests: Record<string, string> = { [SIEGE_DEPOTS.content]: r.m359551 };
  if (r.m377237) manifests[SIEGE_DEPOTS.support] = r.m377237;
  const sources: string[] = [BUILD_SOURCES.steamdb359551];
  if (r.m377237) sources.push(BUILD_SOURCES.steamdb377237);
  if (r.verified) sources.push(BUILD_SOURCES.depotDownloader);
  if (r.patch) sources.push(BUILD_SOURCES.steamNews);
  return {
    manifests,
    from: r.from,
    until: next && !gapAfter ? next.from : undefined,
    gapAfter,
    date: r.date,
    season: seasonAt(r.from),
    patch: r.patch,
    codes: [...(CODES_BY_MANIFEST.get(r.m359551) ?? [])].sort((a, b) => a - b),
    files: r.files,
    bytes: r.bytes,
    verified: r.verified,
    sources,
    notes: STEAM_NOTES[r.m359551],
  };
});

/** `<depot>:<manifest>` → build. A manifest shared by several builds (possible for 377237) maps to none. */
const STEAM_BY_MANIFEST = new Map<string, SteamBuildInfo | null>();
for (const b of STEAM_BUILDS)
  for (const [depot, id] of Object.entries(b.manifests)) {
    const key = `${depot}:${id}`;
    STEAM_BY_MANIFEST.set(key, STEAM_BY_MANIFEST.has(key) ? null : b);
  }

for (const c of CODE_ROWS)
  if (c.steam && !STEAM_BY_MANIFEST.get(`${SIEGE_DEPOTS.content}:${c.steam}`))
    throw new Error(`build catalog: code ${c.code} links to unknown Steam build ${c.steam}`);

/**
 * Known builds by replay code, newest first. A build with empty `manifests` is a code we know of (r6-dissect) but
 * cannot pair with a Steam build.
 */
export const GAME_BUILDS: GameBuildInfo[] = CODE_ROWS.map((c): GameBuildInfo => {
  const steam = c.steam ? STEAM_BY_MANIFEST.get(`${SIEGE_DEPOTS.content}:${c.steam}`) : undefined;
  const b: GameBuildInfo = {
    code: c.code,
    versions: c.versions ?? [],
    season: c.season,
    manifests: steam ? { ...steam.manifests } : {},
    verified: c.verified && !!steam?.verified,
    sources: c.sources,
  };
  if (steam?.date) b.date = steam.date;
  if (c.seen) b.seen = c.seen;
  if (c.notes) b.notes = c.notes;
  if (c.label) b.label = c.label;
  if (c.seasonStart) b.seasonStart = true;
  if (steam) b.public = steam.until ? { from: steam.from, until: steam.until } : { from: steam.from };
  return b;
}).sort((a, b) => b.code - a.code);

// ---------------------------------------------------------------------------------------------------------------
// Lookups

export function buildForCode(code: number): GameBuildInfo | undefined {
  return GAME_BUILDS.find((b) => b.code === code);
}

/** The newest code known for a manifest (several codes can share one Steam build: see `codesForManifest`). */
export function buildForManifest(depotId: string, manifestId: string): GameBuildInfo | undefined {
  return GAME_BUILDS.find((b) => b.manifests[depotId] === manifestId);
}

/** Every known replay code served by a manifest, ascending (10030685 and 10048442 share 531256703915714247). */
export function codesForManifest(depotId: string, manifestId: string): number[] {
  return steamBuildForManifest(depotId, manifestId)?.codes.slice() ?? [];
}

/** Manifests to download for a replay build code (undefined when unknown). */
export function manifestsForCode(code: number): Record<string, string> | undefined {
  const b = buildForCode(code);
  return b && Object.keys(b.manifests).length ? { ...b.manifests } : undefined;
}

/** The Steam build with this manifest (undefined when unknown or shared by several builds). */
export function steamBuildForManifest(depotId: string, manifestId: string): SteamBuildInfo | undefined {
  return STEAM_BY_MANIFEST.get(`${depotId}:${manifestId}`) ?? undefined;
}

/** The latest known build: Steam's public build when the catalog was last checked (`CATALOG_CHECKED`). */
export function currentBuild(): SteamBuildInfo {
  const last = STEAM_BUILDS[STEAM_BUILDS.length - 1];
  if (!last) throw new Error('build catalog is empty');
  return last;
}

/**
 * The Steam build that was public at `time` (ISO or epoch ms; a replay's `starttime`). Undefined before the
 * history starts and inside a gap. After the last known build it is `currentBuild()` (it may have been replaced
 * since `CATALOG_CHECKED`; compare the replay code with `classifyCode`).
 */
export function steamBuildAt(time: string | number): SteamBuildInfo | undefined {
  const t = new Date(time).getTime();
  if (Number.isNaN(t)) return undefined;
  for (let i = STEAM_BUILDS.length - 1; i >= 0; i--) {
    const b = STEAM_BUILDS[i]!;
    if (Date.parse(b.from) > t) continue;
    if (b.until) return Date.parse(b.until) > t ? b : undefined;
    return b.gapAfter ? undefined : b;
  }
  return undefined;
}

/** Season of a replay build code, from the season thresholds; undefined when the code falls where seasons are not known. */
export function seasonOfCode(code: number): string | undefined {
  if (!Number.isInteger(code) || code <= 0) return undefined;
  // GAME_BUILDS is newest first: `at` is the newest code ≤ code, `next` the one after it.
  const i = GAME_BUILDS.findIndex((b) => b.code <= code);
  if (i < 0) return undefined;
  const at = GAME_BUILDS[i]!;
  if (at.code === code) return at.season;
  const next = GAME_BUILDS[i - 1];
  if (!next) return undefined; // newer than every known code: this season or a later one
  if (next.season === at.season) return at.season;
  // The next known code starts the next season: everything before it is still `at`'s season.
  return next.seasonStart && next.season === nextSeason(at.season) ? at.season : undefined;
}

/** How a replay code relates to the catalog. */
export type CodeStatus =
  /** An exact match (`build.manifests` may be empty for codes known only from r6-dissect). */
  | { status: 'known'; build: GameBuildInfo }
  /** Newer than every known code: a build after the catalog's newest code, likely `current` or later. */
  | { status: 'newer'; newestKnown: GameBuildInfo; current: SteamBuildInfo }
  /** Older than every known code. */
  | { status: 'older'; oldestKnown: GameBuildInfo }
  /** Not a code, or between two known codes without a match. */
  | { status: 'unknown'; before?: GameBuildInfo; after?: GameBuildInfo };

/** Tells "newer than any known build" apart from "unknown" (and "older"). */
export function classifyCode(code: number | undefined): CodeStatus {
  if (code === undefined || !Number.isInteger(code) || code <= 0) return { status: 'unknown' };
  const exact = buildForCode(code);
  if (exact) return { status: 'known', build: exact };
  const newest = GAME_BUILDS[0];
  const oldest = GAME_BUILDS[GAME_BUILDS.length - 1];
  if (!newest || !oldest) return { status: 'unknown' };
  if (code > newest.code) return { status: 'newer', newestKnown: newest, current: currentBuild() };
  if (code < oldest.code) return { status: 'older', oldestKnown: oldest };
  // GAME_BUILDS is newest first.
  const before = GAME_BUILDS.find((b) => b.code < code);
  const after = GAME_BUILDS.findLast((b) => b.code > code);
  return { status: 'unknown', before, after };
}

/** A stretch of time the Steam history does not cover (`from`/`until` UTC ISO; `from` undefined = before it starts). */
export interface SteamHistoryGap {
  from?: string;
  until: string;
}

/**
 * The gap in the known Steam history that contains `time`, if any: before the first known build, or after a build
 * marked `gapAfter` and before the next known one (the build public there may be that one or an unknown later one).
 */
export function steamHistoryGapAt(time: string | number): SteamHistoryGap | undefined {
  const t = new Date(time).getTime();
  const first = STEAM_BUILDS[0];
  if (Number.isNaN(t) || !first) return undefined;
  if (t < Date.parse(first.from)) return { until: first.from };
  for (let i = 0; i < STEAM_BUILDS.length - 1; i++) {
    const b = STEAM_BUILDS[i]!;
    const next = STEAM_BUILDS[i + 1]!;
    if (b.gapAfter && t >= Date.parse(b.from) && t < Date.parse(next.from))
      return { from: b.from, until: next.from };
  }
  return undefined;
}

const day = (iso: string) => iso.slice(0, 10);

/** Every gap of the known Steam history, oldest first (see `steamHistoryGapAt`). */
function steamHistoryGaps(): SteamHistoryGap[] {
  const first = STEAM_BUILDS[0];
  const out: SteamHistoryGap[] = first ? [{ until: first.from }] : [];
  for (let i = 0; i < STEAM_BUILDS.length - 1; i++)
    if (STEAM_BUILDS[i]!.gapAfter)
      out.push({ from: STEAM_BUILDS[i]!.from, until: STEAM_BUILDS[i + 1]!.from });
  return out;
}

/**
 * The history gap a code without manifests ran in: by its first replay (`seen`); else a season-start code by its
 * season's launch day; else (an r6-dissect patch code) the first gap overlapping its season (launch … next launch).
 */
function gapOfBuild(b: GameBuildInfo): SteamHistoryGap | undefined {
  if (b.seen) return steamHistoryGapAt(`${b.seen[0]}T12:00:00Z`);
  const i = SEASONS.findIndex((s) => s.id === b.season);
  const launch = SEASONS[i]?.launch;
  if (!launch) return undefined;
  if (b.seasonStart) return steamHistoryGapAt(`${launch}T12:00:00Z`);
  const start = Date.parse(`${launch}T00:00:00Z`);
  const next = SEASONS[i + 1]?.launch;
  const end = next ? Date.parse(`${next}T00:00:00Z`) : Number.POSITIVE_INFINITY;
  return steamHistoryGaps().find(
    (g) => (g.from ? Date.parse(g.from) : Number.NEGATIVE_INFINITY) < end && Date.parse(g.until) > start,
  );
}

const NO_DOWNLOAD = 'so its game files cannot be downloaded';

function inGap(gap: SteamHistoryGap): string {
  return gap.from
    ? `when the Steam depot history this app knows has a gap (no public manifest known from ${day(gap.from)} to ${day(gap.until)})`
    : `before the Steam depot history this app knows (it starts ${day(gap.until)})`;
}

/**
 * Why `manifestsForCode(code)` has nothing, in words for the UI ("… so its game files cannot be downloaded");
 * undefined when the catalog has the code's manifests. Old builds are told apart: recorded inside a gap of the
 * Steam history (Y9S3 8583286 / 8605680: no public manifest known between 2024-03-12 and 2025-02-18; an unknown
 * code between two such builds too), before the history, seen in replays but not paired yet, known only from
 * r6-dissect, older or newer than the catalog, or simply not in it.
 */
export function whyNoManifests(code: number): string | undefined {
  const c = classifyCode(code);
  if (c.status === 'known') {
    const b = c.build;
    if (Object.keys(b.manifests).length) return undefined;
    const name = `build ${code} (${b.season})`;
    const gap = gapOfBuild(b);
    const seen = b.seen && (b.seen[0] === b.seen[1] ? b.seen[0] : `${b.seen[0]} … ${b.seen[1]}`);
    if (gap)
      return `${name} ${seen ? `was recorded ${seen}` : `ran in ${b.season}`}, ${inGap(gap)}, ${NO_DOWNLOAD}`;
    if (seen) return `${name} was recorded ${seen}, but no Steam build is paired with it yet, ${NO_DOWNLOAD}`;
    return `${name} is known only from r6-dissect's code list; no Steam build is paired with it, ${NO_DOWNLOAD}`;
  }
  if (c.status === 'newer')
    return (
      `build ${code} is newer than this app's build catalog (newest known ${c.newestKnown.code}, checked ` +
      `${CATALOG_CHECKED}): update the app to download its game files`
    );
  if (c.status === 'older')
    return `build ${code} is older than every build this app knows (oldest ${c.oldestKnown.code}, ${c.oldestKnown.season}), ${NO_DOWNLOAD}`;
  const season = Number.isInteger(code) && code > 0 ? seasonOfCode(code) : undefined;
  const name = `build ${code}${season ? ` (${season})` : ''}`;
  // Between two known builds that both ran inside the same gap: it ran there too.
  const g1 = c.before && !Object.keys(c.before.manifests).length ? gapOfBuild(c.before) : undefined;
  const g2 = c.after && !Object.keys(c.after.manifests).length ? gapOfBuild(c.after) : undefined;
  if (g1 && g2 && g1.from === g2.from && g1.until === g2.until)
    return `${name} is not in this app's build catalog; it lies between builds ${c.before!.code} and ${c.after!.code}, which ran ${inGap(g1)}, ${NO_DOWNLOAD}`;
  return `${name} is not in this app's build catalog, so its depot manifests are not known`;
}

/** Which Steam build to use for a replay, and why. */
export interface ReplaySteamBuild {
  build?: SteamBuildInfo;
  /**
   * `code`: the code is paired with a Steam build. `time`: the build public when the replay was recorded.
   * `newer`: the code is newer than the catalog and the season matches `currentBuild()`. `none`: not known.
   */
  how: 'code' | 'time' | 'newer' | 'none';
  /** True when the pairing is confirmed (`verified` on both the code and the Steam build). */
  verified: boolean;
}

/**
 * Best Steam build for a replay header: its paired code first, then the build public at its `starttime`, then the
 * current build for a code newer than the catalog. Never guesses across seasons.
 */
export function steamBuildForReplay(q: {
  code?: number;
  version?: string;
  /** Header `starttime` (epoch ms) or any ISO time of the recording. */
  time?: string | number;
}): ReplaySteamBuild {
  const season = q.version ? seasonOfVersion(q.version) : undefined;
  const sameSeason = (b: SteamBuildInfo) => !season || !b.season || b.season === season;
  const known = q.code !== undefined ? buildForCode(q.code) : undefined;
  const paired = known?.manifests[SIEGE_DEPOTS.content];
  if (known && paired) {
    const b = steamBuildForManifest(SIEGE_DEPOTS.content, paired);
    if (b) return { build: b, how: 'code', verified: known.verified };
  }
  if (q.time !== undefined) {
    const b = steamBuildAt(q.time);
    if (b && sameSeason(b)) return { build: b, how: 'time', verified: false };
  }
  const c = classifyCode(q.code);
  if (c.status === 'newer' && season && c.current.season === season)
    return { build: c.current, how: 'newer', verified: false };
  return { how: 'none', verified: false };
}
