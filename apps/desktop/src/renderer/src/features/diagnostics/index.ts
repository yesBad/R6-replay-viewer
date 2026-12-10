/** Unit 124: diagnostics (fallback registry, report inputs, Settings › Diagnostics). */
export {
  changedSettings,
  clientDiagnostics,
  gpuDiagnostics,
  lastDiagnosticsRound,
  noteDiagnosticsRound,
  readGpu,
} from './client';
export { DiagnosticsSection } from './DiagnosticsSection';
export { FallbackBadge } from './FallbackBadge';
export { fallbacks, recordFallback, useFallbackCount, useFallbacks } from './fallbacks';
export { diagnosticsRequest } from './request';
export { experimentOverrides, noteExperiment } from './switches';
