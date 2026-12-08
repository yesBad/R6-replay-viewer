/** Pure Game files model: job merging, transfer rate and ETA, labels, QR geometry (unit-tested). */
import { mapName } from '@r6/game-data';
import type {
  DepotJob,
  DepotJobState,
  DepotLogin,
  DepotToolStatus,
  GameBuild,
  InstallInfo,
} from '@r6/shared';
import type { BadgeTone } from '../../ui';

// ─────────────── jobs ───────────────

export function isJobActive(s: DepotJobState): boolean {
  return s !== 'done' && s !== 'error' && s !== 'cancelled';
}

/** The newer of two copies of one job (`updatedAt`; ties keep the incoming copy). */
export function newerJob(prev: DepotJob | undefined, next: DepotJob): DepotJob {
  return prev && prev.updatedAt > next.updatedAt ? prev : next;
}

/** Apply one `depot:progress` event to the job list (insert or update, newest wins). */
export function applyJobProgress(jobs: readonly DepotJob[], job: DepotJob): DepotJob[] {
  const i = jobs.findIndex((j) => j.jobId === job.jobId);
  if (i < 0) return [...jobs, job];
  const merged = newerJob(jobs[i], job);
  if (merged === jobs[i]) return jobs as DepotJob[];
  const out = [...jobs];
  out[i] = merged;
  return out;
}

/** How long a job the status does not list (yet) stays visible after its last update. */
export const UNLISTED_JOB_GRACE_MS = 10_000;

/**
 * Merge an authoritative status job list with what progress events told us. The status decides which jobs
 * exist, but a copy we already have that is newer (a progress event raced the status) is kept. A local job the
 * status does not list stays only while active and updated within the grace period (the service may have
 * started it after its snapshot); after that it is gone (its final event was missed, or the service dropped it).
 */
export function mergeStatusJobs(
  local: readonly DepotJob[],
  status: readonly DepotJob[],
  now: number,
  graceMs = UNLISTED_JOB_GRACE_MS,
): DepotJob[] {
  const byId = new Map(local.map((j) => [j.jobId, j]));
  const out = status.map((j) => newerJob(byId.get(j.jobId), j));
  const seen = new Set(status.map((j) => j.jobId));
  for (const j of local)
    if (!seen.has(j.jobId) && isJobActive(j.state) && now - j.updatedAt < graceMs) out.push(j);
  return out;
}

export interface Rate {
  /** Smoothed bytes per second. */
  bps?: number;
  bytes: number;
  t: number;
}

/** Update a job's transfer-rate estimate (exponential smoothing of the bytes between two progress events). */
export function updateRate(prev: Rate | undefined, job: DepotJob, alpha = 0.3): Rate {
  const t = job.updatedAt;
  if (!prev || job.bytesDone < prev.bytes || t < prev.t) return { bytes: job.bytesDone, t };
  const dt = (t - prev.t) / 1000;
  if (dt <= 0) return prev;
  const inst = (job.bytesDone - prev.bytes) / dt;
  const bps = prev.bps === undefined ? inst : prev.bps + alpha * (inst - prev.bps);
  return { bps, bytes: job.bytesDone, t };
}

/** Bytes per second for a job: the smoothed rate, else the average since it started. */
export function jobSpeed(job: DepotJob, rate: Rate | undefined): number | undefined {
  if (rate?.bps !== undefined && Number.isFinite(rate.bps)) return Math.max(0, rate.bps);
  if (job.startedAt !== undefined && job.updatedAt > job.startedAt && job.bytesDone > 0)
    return job.bytesDone / ((job.updatedAt - job.startedAt) / 1000);
  return undefined;
}

/** Seconds left, or undefined when unknown. */
export function jobEta(job: DepotJob, bps: number | undefined): number | undefined {
  if (!bps || bps <= 0 || job.bytesTotal <= 0) return undefined;
  return Math.max(0, job.bytesTotal - job.bytesDone) / bps;
}

/** 0..1 when the total is known. */
export function jobProgress(job: DepotJob): number | undefined {
  if (job.state === 'done') return 1;
  if (job.bytesTotal > 0) return Math.min(1, job.bytesDone / job.bytesTotal);
  if (job.filesTotal > 0) return Math.min(1, job.filesDone / job.filesTotal);
  return undefined;
}

export const JOB_STATE: Record<DepotJobState, { label: string; tone: BadgeTone; text: string }> = {
  queued: { label: 'Queued', tone: 'info', text: 'Waiting for another download to finish' },
  tool: { label: 'Tool', tone: 'warn', text: 'Getting DepotDownloader' },
  login: { label: 'Steam', tone: 'warn', text: 'Signing in to Steam' },
  manifest: { label: 'Manifest', tone: 'warn', text: 'Reading the depot manifest' },
  downloading: { label: 'Downloading', tone: 'warn', text: 'Downloading game files' },
  verifying: { label: 'Verifying', tone: 'warn', text: 'Checking file sizes and hashes' },
  done: { label: 'Done', tone: 'ok', text: 'Download complete' },
  error: { label: 'Error', tone: 'accent', text: 'Download failed' },
  cancelled: { label: 'Cancelled', tone: 'neutral', text: 'Download cancelled' },
};

/** "Core files", "Map · Clubhouse", "Full game". */
export function scopeLabel(scope: string, worldId?: string): string {
  if (scope === 'core') return 'Core files';
  if (scope === 'all') return 'Full game';
  if (scope === 'map') return worldId ? `Map · ${mapName(worldId)}` : 'Map';
  if (scope.startsWith('map:')) return `Map · ${mapName(scope.slice(4))}`;
  return scope;
}

export function formatRate(bps: number | undefined): string {
  if (bps === undefined || !Number.isFinite(bps)) return '—';
  const units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
  let v = bps;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? Math.round(v) : v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
}

/** "12 s", "3:05", "1:02:09"; "—" when unknown. */
export function formatEta(sec: number | undefined): string {
  if (sec === undefined || !Number.isFinite(sec)) return '—';
  const s = Math.max(0, Math.ceil(sec));
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
}

// ─────────────── tool / login / builds ───────────────

export const TOOL_STATE: Record<DepotToolStatus['state'], { label: string; tone: BadgeTone }> = {
  missing: { label: 'Not installed', tone: 'neutral' },
  downloading: { label: 'Downloading', tone: 'warn' },
  ready: { label: 'Ready', tone: 'ok' },
  error: { label: 'Error', tone: 'accent' },
};

export const LOGIN_STATE: Record<DepotLogin['state'], { label: string; tone: BadgeTone }> = {
  none: { label: 'Not signed in', tone: 'neutral' },
  pending: { label: 'Waiting for scan', tone: 'warn' },
  remembered: { label: 'Signed in', tone: 'ok' },
  error: { label: 'Error', tone: 'accent' },
};

export interface BuildCompleteness {
  label: string;
  tone: BadgeTone;
}

export function buildCompleteness(b: GameBuild): BuildCompleteness {
  if (b.complete) return { label: 'Complete', tone: 'ok' };
  if (b.files && b.files.total > 0)
    return { label: `Partial · ${b.files.present}/${b.files.total} files`, tone: 'warn' };
  return { label: 'Incomplete', tone: 'warn' };
}

/** Scope chips of a build, `core` first. */
export function buildScopes(b: GameBuild): string[] {
  const s = [...(b.scopes ?? [])];
  s.sort((a, c) => (a === 'core' ? -1 : c === 'core' ? 1 : a.localeCompare(c)));
  return s.map((x) => scopeLabel(x));
}

/** Builds the user can delete: only the ones DepotDownloader put in the builds folder. */
export function isDeletable(b: GameBuild): boolean {
  return b.source === 'depot';
}

/** "Y11S3 · code 10048442 · manifest 4626…099", from the optional phase-5 InstallInfo fields. */
export function installBuildParts(info: InstallInfo | undefined): string[] {
  if (!info?.exists) return [];
  const parts: string[] = [];
  if (typeof info.season === 'string' && info.season) parts.push(info.season);
  if (typeof info.code === 'number' && Number.isFinite(info.code)) parts.push(`code ${info.code}`);
  const game = info.manifests?.['359551'];
  if (typeof game === 'string' && game) parts.push(`manifest ${game}`);
  return parts;
}

// ─────────────── QR ───────────────

/** Quiet zone (modules) drawn around the code; QR needs at least 4. */
export const QR_QUIET = 4;

/** Steam rotates the QR about every 30 s. */
export const QR_ROTATE_MS = 30_000;

/** Width/height in modules of a QR matrix (ragged rows tolerated: the longest row). */
export function qrSize(modules: readonly (readonly boolean[])[]): number {
  let w = modules.length;
  for (const r of modules) w = Math.max(w, r.length);
  return w;
}

/**
 * SVG path of the dark modules, offset by the quiet zone, one rectangle per horizontal run (so the path stays
 * small and edges stay on whole modules).
 */
export function qrPath(modules: readonly (readonly boolean[])[], quiet = QR_QUIET): string {
  const out: string[] = [];
  for (let y = 0; y < modules.length; y++) {
    const row = modules[y];
    let x = 0;
    while (x < row.length) {
      if (!row[x]) {
        x++;
        continue;
      }
      let e = x;
      while (e < row.length && row[e]) e++;
      out.push(`M${x + quiet} ${y + quiet}h${e - x}v1h${x - e}z`);
      x = e;
    }
  }
  return out.join('');
}

/** Whole-pixel module size so a code of `n` modules (+ quiet zone) fits `target` px; never below `min`. */
export function qrScale(n: number, target: number, min = 3, quiet = QR_QUIET): number {
  return Math.max(min, Math.floor(target / (n + 2 * quiet)));
}

/** When the prompt shown now is replaced: its `expiresAt`, else 30 s after it arrived. */
export function qrExpiry(expiresAt: number | undefined, receivedAt: number): number {
  return typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0
    ? expiresAt
    : receivedAt + QR_ROTATE_MS;
}

/** IPC error text without Electron's "Error invoking remote method …" prefix. */
export function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message : String(e);
  return m.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, '');
}
