/**
 * Loading screen (unit 32): stage model (stages.ts), session tracking (session.ts), the overlay and the
 * after-load background chip. The player starts a session per round it opens. Time left (unit 96):
 * eta.ts, with earlier loads' timings in history.ts.
 */
export { formatEta, quantizeSeconds, smoothEta } from './eta';
export { clearTimings, readTimings } from './history';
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
  overallOf,
  type PhaseShare,
  phaseFraction,
  phaseSpan,
  roundNote,
  STAGE_LABEL,
  type Stage,
  type StageId,
  type StageInput,
  type StageResult,
  type StageState,
  WEIGHTS,
} from './stages';
