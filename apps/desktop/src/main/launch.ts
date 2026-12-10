/**
 * Launch options from env / argv (FROZEN keys):
 *   R6_MOCK=1          mock data everywhere (no game needed)
 *   R6_E2E=1           test mode (no single-instance lock, no throttling, window.__r6test)
 *   R6_SCREEN          library | player | settings | firstRun | soundlab
 *   R6_ROUND           mock:<seed> | <path to .rec>
 *   R6_OPEN_REPLAY     <path to .rec>  (opens the player on that round)
 *   R6_VIEW            fpv | device | free | follow3p | overhead
 *   R6_SEEK            seconds
 *   R6_PAUSED=1
 *   R6_USER_DATA_DIR   isolate userData
 *   R6_SWGL=1          software GL (SwiftShader)
 *   R6_HW_TIER         low | medium | high: hardware tier for the Settings › Graphics defaults (unit 107)
 *   --r6-selftest=<png>  open the player, capture a screenshot to <png>, exit (0 = rendered)
 *   <file.rec | match folder>  positional argument (double-click / "Open with" / drag onto the exe):
 *                      same as R6_OPEN_REPLAY, which wins when both are given
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CAMERA_MODES,
  type CameraMode,
  type HardwareTier,
  type LaunchOptions,
  type ScreenId,
} from '@r6/shared';

const SCREENS: ScreenId[] = ['library', 'player', 'settings', 'firstRun', 'soundlab'];
const HW_TIERS: HardwareTier[] = ['low', 'medium', 'high'];

export function selftestPath(argv = process.argv): string | undefined {
  const a = argv.find((x) => x.startsWith('--r6-selftest='));
  return a ? a.slice('--r6-selftest='.length) : undefined;
}

export interface ArgvContext {
  /** Directory relative paths resolve against (the launching process's working directory). */
  cwd: string;
  /** `process.defaultApp`: running as `electron <app path> …`, so argv[1] is the app, not a file. */
  defaultApp?: boolean;
  /** Match-folder test (a directory holding .rec files); injectable for tests. */
  isMatchFolder?: (abs: string) => boolean;
}

const MOCK_REC_RE = /^mock:\/\/[^/\\]+\/R\d+\.rec$/i;

function isRecName(p: string): boolean {
  return p.toLowerCase().endsWith('.rec');
}

function hasRecFiles(abs: string): boolean {
  try {
    return fs.statSync(abs).isDirectory() && fs.readdirSync(abs).some(isRecName);
  } catch {
    return false;
  }
}

/**
 * The replay an OS launch asks to open: the first positional argument that is a `.rec` (by name;
 * existence is checked when the round loads, with a readable error) or an existing match folder,
 * resolved against `cwd`. argv[0] (the exe) and, in dev, the app path are skipped, as is every switch
 * (Chromium inserts some, e.g. `--allow-file-access-from-files`, and their order is not guaranteed).
 */
export function replayFromArgv(argv: readonly string[], opts: ArgvContext): string | undefined {
  const positional = argv.slice(1).filter((a) => a && !a.startsWith('-'));
  for (const a of opts.defaultApp ? positional.slice(1) : positional) {
    const replay = replayFromPath(a, opts);
    if (replay) return replay;
  }
  return undefined;
}

/** One path (argv entry, macOS `open-file`): the absolute replay path, or undefined if it is none. */
export function replayFromPath(p: string, opts: Omit<ArgvContext, 'defaultApp'>): string | undefined {
  if (MOCK_REC_RE.test(p)) return p; // mock://<matchId>/R<nn>.rec (the mock library's round files)
  const abs = path.resolve(opts.cwd, p);
  return isRecName(p) || (opts.isMatchFolder ?? hasRecFiles)(abs) ? abs : undefined;
}

export function readLaunchOptions(
  env = process.env,
  argv = process.argv,
  ctx: ArgvContext = { cwd: process.cwd(), defaultApp: !!process.defaultApp },
): LaunchOptions {
  const selftest = selftestPath(argv);
  const openReplay = env.R6_OPEN_REPLAY || replayFromArgv(argv, ctx);
  const mock = env.R6_MOCK === '1' || (!!selftest && !openReplay);
  const e2e = env.R6_E2E === '1' || !!selftest;
  const o: LaunchOptions = { e2e, mock };
  const screen = env.R6_SCREEN as ScreenId | undefined;
  if (screen && SCREENS.includes(screen)) o.screen = screen;
  const round = env.R6_ROUND;
  if (round?.startsWith('mock:')) o.round = { mock: Number(round.slice(5)) || 1 };
  else if (round) o.round = { file: round };
  if (openReplay) o.round = { file: openReplay };
  if (selftest && !o.round) o.round = { mock: 1 };
  if (o.round && !o.screen) o.screen = 'player';
  const view = env.R6_VIEW as CameraMode | undefined;
  if (view && (CAMERA_MODES as readonly string[]).includes(view)) o.view = view;
  if (env.R6_SEEK && Number.isFinite(Number(env.R6_SEEK))) o.seek = Number(env.R6_SEEK);
  if (env.R6_PAUSED === '1') o.paused = true;
  if (selftest && o.seek === undefined) o.seek = 60;
  if (e2e && env.R6_EXPERIMENT) {
    try {
      const x = JSON.parse(env.R6_EXPERIMENT) as unknown;
      if (x && typeof x === 'object' && !Array.isArray(x)) o.experiment = x as Record<string, unknown>;
    } catch {
      // ignored: not JSON
    }
  }
  const tier = env.R6_HW_TIER?.trim().toLowerCase() as HardwareTier | undefined;
  if (tier && HW_TIERS.includes(tier)) o.hwTier = tier;
  return o;
}
