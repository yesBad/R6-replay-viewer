/**
 * Unit 124: diagnostics that work without a failure. What the renderer knows (the fallback registry, the GPU, the
 * quality preset and switches) travels with `assets:diagnostics` (`AssetDiagnosticsQuery.client`), main adds the
 * install's build identity, the last errors of its log and the last "Check game files" result.
 *
 * Privacy: nothing here may carry a player, account or Steam name. Fallback items are operator, map, weapon or
 * resource names and uids, never `PlayerInfo.name`; main still scrubs every known name before text leaves it.
 */
import type { AssetBuildOptions, AssetDiagnosticsQuery } from './assets';

/** Where a silent degradation happened (open union: new areas need no contract change). */
export type FallbackArea =
  | 'weapons'
  | 'optics'
  | 'characters'
  | 'animation'
  | 'equipment'
  | 'map'
  | 'lighting'
  | 'textures'
  | 'sound'
  | 'fx'
  | 'engine'
  | (string & {});

/**
 * One silent fallback: what degraded (`item`), to what (`fallback`), why (`reason`: the error message when there
 * was one). Recorded once per (area, item, fallback); repeats only count.
 */
export interface FallbackEntry {
  area: FallbackArea;
  item: string;
  fallback: string;
  reason?: string;
  /** Epoch ms of the first occurrence. */
  firstAt: number;
  /** Epoch ms of the last occurrence. */
  lastAt: number;
  count: number;
}

/** The renderer's WebGL context as the report shows it. */
export interface GpuDiagnostics {
  /** `UNMASKED_RENDERER_WEBGL` (ANGLE string with the adapter and backend), else `RENDERER`. */
  renderer?: string;
  vendor?: string;
  /** `VERSION` / `SHADING_LANGUAGE_VERSION`. */
  version?: string;
  /** Limits that matter for the viewer (`MAX_TEXTURE_SIZE`, …). */
  limits?: Record<string, number>;
  /** Extensions the engine uses, present (true) or missing (false). */
  extensions?: Record<string, boolean>;
  /** WebGL context losses this session. */
  contextLost?: number;
}

/** What the renderer adds to a diagnostics report. */
export interface ClientDiagnostics {
  fallbacks?: FallbackEntry[];
  gpu?: GpuDiagnostics;
  /** `settings.render.quality` and what the adaptive quality runs at now. */
  quality?: string;
  /** Settings and engine switches that differ from their defaults (`render.shadows=false`, `experiment.lightCost=false`). */
  switches?: string[];
  /** Renderer errors and warnings it kept (already redacted in main before they reach a report). */
  errors?: string[];
}

/** Unit 124: one check of "Check game files". */
export interface SelfTestCheck {
  id: string;
  label: string;
  state: 'pass' | 'fail' | 'skip' | 'info';
  ms?: number;
  /** What was read (`World 0x… 1.2 MB`), or the error text. */
  detail?: string;
}

export interface SelfTestReport {
  /** Epoch ms when the run started. */
  at: number;
  ms: number;
  buildKey?: string;
  checks: SelfTestCheck[];
  /** The run was cancelled (the checks done so far are listed). */
  cancelled?: boolean;
}

export interface SelfTestProgress {
  done: number;
  total: number;
  check?: SelfTestCheck;
}

/** Unit 124: `app:saveDebugReport`. */
export interface DebugReportResult {
  /** Where it was written (redacted for display); absent when the dialog was cancelled. */
  path?: string;
  bytes?: number;
  canceled?: boolean;
}

/** Unit 124: `app:getLogInfo`. */
export interface LogInfo {
  dir: string;
  files: { name: string; bytes: number }[];
}

declare module './assets' {
  interface AssetDiagnosticsQuery {
    /** Unit 124: the renderer's side of the report (fallbacks, GPU, quality, switches). */
    client?: ClientDiagnostics;
  }
}

declare module './ipc' {
  interface IpcInvokeMap {
    /** Unit 124: open the folder holding the app's log files. */
    'app:openLogs': { args: []; result: void };
    /** Unit 124: the log folder and its files. */
    'app:getLogInfo': { args: []; result: LogInfo };
    /** Unit 124: write the diagnostics report plus the tail of the logs to a `.txt` the user picks. */
    'app:saveDebugReport': { args: [AssetDiagnosticsQuery]; result: DebugReportResult };
    /** Unit 124: "Check game files" (one run at a time; progress as `assets:selfTestProgress`). */
    'assets:selfTest': { args: [{ buildKey?: string }?]; result: SelfTestReport };
    'assets:cancelSelfTest': { args: []; result: void };
    /** Unit 124: the last "Check game files" result this session. */
    'assets:lastSelfTest': { args: []; result: SelfTestReport | null };
    /**
     * Unit 124: why attachment keys (`assets:ensureAttachments` answered null) have no model in a build's cache:
     * the extraction step and its error, per key. Keys with a model are left out. Starts no job.
     */
    'assets:attachmentFailures': { args: [string[], AssetBuildOptions?]; result: Record<string, string> };
  }
  interface IpcEventMap {
    'assets:selfTestProgress': SelfTestProgress;
  }
}
