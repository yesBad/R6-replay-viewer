/**
 * Game build catalog (unit 73 — STUB with the coordinator's verified facts; unit 73 completes it).
 *
 * Replay headers carry `version` (`Y11S3_Alpha04`) and a build `code` (`10030685`). On Steam (app 359550) a build is
 * a set of depot manifests; depot 359551 is the whole game (RainbowSix.exe + every forge). Browser-safe: no Node.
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

export interface GameBuildInfo {
  /** Replay header build code. */
  code: number;
  /** Header `version` strings seen with this code. */
  versions: string[];
  season: string;
  /** depot id → manifest id. */
  manifests: Record<string, string>;
  /** Manifest date (UTC ISO) of the content depot. */
  date?: string;
  /** First and last replay dates seen with this code (local corpus). */
  seen?: [string, string];
  /** True when the code ↔ manifest pairing was confirmed (replay dates bracket the manifest change, or a download). */
  verified: boolean;
  sources?: string[];
  notes?: string;
}

/**
 * Known builds. Facts so far (coordinator):
 * - code 10048442: replays 2026-11-26 … 11-30; the live Steam manifest of 359551 is 4626296325385318099, dated
 *   2026-11-25 22:52:33, between the last 10030685 replay (11-25 22:12) and the first 10048442 one (11-26 19:25).
 * - code 10030685: replays 2026-11-21 … 11-25; the previous 359551 manifest (unknown yet: unit 73).
 */
export const GAME_BUILDS: GameBuildInfo[] = [
  {
    code: 10048442,
    versions: ['Y11S3_Alpha04'],
    season: 'Y11S3',
    manifests: { '359551': '4626296325385318099', '377237': '3411406870158493012' },
    date: '2026-11-25T22:52:33Z',
    seen: ['2026-11-26', '2026-11-30'],
    verified: false,
    notes: 'Live Steam build on 2026-12-08; pairing inferred from replay dates.',
  },
  {
    code: 10030685,
    versions: ['Y11S3_Alpha04'],
    season: 'Y11S3',
    manifests: {},
    seen: ['2026-11-21', '2026-11-25'],
    verified: false,
    notes: 'Previous build; manifest ids not known yet.',
  },
];

/** `Y11S3_Alpha04` → `Y11S3`; older forms are unit 73's job. */
export function seasonOfVersion(version: string): string | undefined {
  const m = /^Y(\d+)S(\d+)/i.exec(version.trim());
  return m ? `Y${Number(m[1])}S${Number(m[2])}` : undefined;
}

/** Orders `Y<year>S<season>` ids; unknown ids sort first. */
export function compareSeasons(a: string, b: string): number {
  const k = (s: string) => {
    const m = /^Y(\d+)S(\d+)/i.exec(s);
    return m ? Number(m[1]) * 100 + Number(m[2]) : -1;
  };
  return k(a) - k(b);
}

export function buildForCode(code: number): GameBuildInfo | undefined {
  return GAME_BUILDS.find((b) => b.code === code);
}

export function buildForManifest(depotId: string, manifestId: string): GameBuildInfo | undefined {
  return GAME_BUILDS.find((b) => b.manifests[depotId] === manifestId);
}

/** Manifests to download for a replay build code (undefined when unknown). */
export function manifestsForCode(code: number): Record<string, string> | undefined {
  const b = buildForCode(code);
  return b && Object.keys(b.manifests).length ? b.manifests : undefined;
}
