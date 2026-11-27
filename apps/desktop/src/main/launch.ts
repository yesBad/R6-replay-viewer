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
 *   --r6-selftest=<png>  open the player, capture a screenshot to <png>, exit (0 = rendered)
 */
import { CAMERA_MODES, type CameraMode, type LaunchOptions, type ScreenId } from '@r6/shared';

const SCREENS: ScreenId[] = ['library', 'player', 'settings', 'firstRun', 'soundlab'];

export function selftestPath(argv = process.argv): string | undefined {
  const a = argv.find((x) => x.startsWith('--r6-selftest='));
  return a ? a.slice('--r6-selftest='.length) : undefined;
}

export function readLaunchOptions(env = process.env, argv = process.argv): LaunchOptions {
  const selftest = selftestPath(argv);
  const mock = env.R6_MOCK === '1' || (!!selftest && !env.R6_OPEN_REPLAY);
  const e2e = env.R6_E2E === '1' || !!selftest;
  const o: LaunchOptions = { e2e, mock };
  const screen = env.R6_SCREEN as ScreenId | undefined;
  if (screen && SCREENS.includes(screen)) o.screen = screen;
  const round = env.R6_ROUND;
  if (round?.startsWith('mock:')) o.round = { mock: Number(round.slice(5)) || 1 };
  else if (round) o.round = { file: round };
  if (env.R6_OPEN_REPLAY) o.round = { file: env.R6_OPEN_REPLAY };
  if (selftest && !o.round) o.round = { mock: 1 };
  if (o.round && !o.screen) o.screen = 'player';
  const view = env.R6_VIEW as CameraMode | undefined;
  if (view && (CAMERA_MODES as readonly string[]).includes(view)) o.view = view;
  if (env.R6_SEEK && Number.isFinite(Number(env.R6_SEEK))) o.seek = Number(env.R6_SEEK);
  if (env.R6_PAUSED === '1') o.paused = true;
  if (selftest && o.seek === undefined) o.seek = 60;
  return o;
}
