/**
 * Main-process contracts between the phase-5 units (COORDINATOR-OWNED; additive changes only, report them).
 *
 *   unit 72  tool/            DepotDownloader binary + process runner        (DepotToolApi below)
 *   unit 75  depot service    builds store + download queue + `depot:*` IPC  (ctx.use('depot'))
 *   unit 76  install/library  which build serves a replay                    (ctx.use('builds'))
 *   unit 77  assets           asset jobs and caches per build                (MainServices.assets, optional build)
 *
 * Wire-level types (IPC, renderer) are in `@r6/shared` contracts/depot.ts.
 */

import type {
  DepotDownloadRequest,
  DepotJob,
  DepotQrPrompt,
  DepotStatus,
  GameBuild,
  GameBuildKey,
  ReplayBuildNeed,
  ReplayBuildQuery,
} from '@r6/shared';

/** One parsed line of DepotDownloader output (unit 72 `parseDepotLine`). */
export type DepotLine =
  /** ` 12.34% C:\dir\datapc64.forge` — DepotDownloader prints the overall percentage and the file just finished. */
  | { kind: 'progress'; percent: number; file: string }
  /** `Processing depot 359551` / `Downloading depot 359551 manifest`. */
  | { kind: 'depot'; depotId: string }
  /** `Manifest 4626296325385318099 (11/25/2026 22:52:33)`. */
  | { kind: 'manifest'; manifestId: string; date?: string }
  /** `Depot 359551 - Downloaded 123 bytes (456 bytes uncompressed)`. */
  | { kind: 'depotDone'; depotId: string; bytes: number; uncompressed?: number }
  /** `Total downloaded: …` */
  | { kind: 'total'; bytes: number; uncompressed?: number; depots?: number }
  /** QR block start (`Use the Steam Mobile App to sign in with this QR code:`), or `The QR code has changed:`. */
  | { kind: 'qrStart'; changed: boolean }
  /** `Success! Next time you can login with -username <name> -remember-password instead of -qr.` */
  | { kind: 'loginOk'; username?: string }
  /** `App 359550 (…) is not available from this account.`, access denied, manifest not found, … */
  | {
      kind: 'error';
      code: 'notAvailable' | 'accessDenied' | 'manifest' | 'login' | 'network' | 'other';
      message: string;
    }
  | { kind: 'text'; text: string };

export interface DepotRunOptions {
  /** Parsed lines (secrets are never part of DepotDownloader output; usernames are). */
  onLine?(line: DepotLine, raw: string): void;
  /** A complete QR code was printed (first one and every rotation). */
  onQr?(prompt: DepotQrPrompt): void;
  signal?: AbortSignal;
  /** Working directory (DepotDownloader keeps `account.config` with remembered logins next to the exe or in cwd). */
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export interface DepotRunResult {
  exitCode: number | null;
  cancelled: boolean;
  /** First error line seen, if any. */
  error?: Extract<DepotLine, { kind: 'error' }>;
  /** `-username <name>` DepotDownloader suggested after a QR login. */
  username?: string;
}

/** Unit 72's module surface (`./tool/index.ts`). Listed here so unit 75 can code against it. */
export interface DepotToolApi {
  ensureTool(opts: {
    userData: string;
    override?: string;
    onProgress?(fraction: number): void;
  }): Promise<string>;
  runDepot(tool: string, args: string[], opts?: DepotRunOptions): Promise<DepotRunResult>;
  parseDepotLine(raw: string): DepotLine;
}

/** Unit 75 — `ctx.provide('depot', …)`. */
export interface DepotServiceApi {
  status(): DepotStatus;
  builds(): GameBuild[];
  build(key: GameBuildKey): GameBuild | undefined;
  /** Queue a download; resolves with the job id immediately. */
  download(req: DepotDownloadRequest): Promise<{ jobId: string }>;
  /** Resolves when the job ends (done / error / cancelled). */
  waitFor(jobId: string): Promise<DepotJob>;
  /** Called by unit 77 / 76 after files of a build changed (asset caches may need a re-index). */
  onBuildChanged(cb: (build: GameBuild) => void): () => void;
}

/** Unit 76 — `ctx.provide('builds', …)`. */
export interface BuildResolverApi {
  /** Every build the app can read: local installs (Steam / settings / env) first, then downloaded builds. */
  list(): Promise<GameBuild[]>;
  /** The build that serves a replay, or what is missing. Never starts a download. */
  resolve(q: ReplayBuildQuery): Promise<{ build?: GameBuild; need: ReplayBuildNeed }>;
}

declare module '../context' {
  interface MainServices {
    depot: DepotServiceApi;
    builds: BuildResolverApi;
  }
}
