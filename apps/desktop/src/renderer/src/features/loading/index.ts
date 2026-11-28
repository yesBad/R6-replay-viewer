/**
 * Loading screen (unit 32): stage model (stages.ts), session tracking (session.ts), the overlay and the
 * after-load background chip. The player starts a session per round it opens.
 */
export { type LoadInfo, loadInfo } from './info';
export { LoadingBackground } from './LoadingBackground';
export { FADE_MS, formatElapsed, LoadingOverlay, type LoadingOverlayProps } from './LoadingOverlay';
export {
  beginLoading,
  DEGRADED_CONTINUE_MS,
  dismissLoading,
  endLoading,
  feedLoading,
  type LoadingEnv,
  type LoadingState,
  loadingTestState,
  type RoundFeed,
  resetLoadingEnv,
  type StageView,
  setLoadingEnv,
  update as updateLoading,
  useLoading,
} from './session';
export {
  BUILD_PHASES,
  computeStages,
  MAP_PHASES,
  phaseFraction,
  STAGE_LABEL,
  type Stage,
  type StageId,
  type StageInput,
  type StageResult,
  type StageState,
  WEIGHTS,
} from './stages';
