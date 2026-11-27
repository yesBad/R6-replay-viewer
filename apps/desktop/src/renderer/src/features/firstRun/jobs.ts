/**
 * Asset extraction jobs as seen by the renderer (first-run + Settings › Assets). One live view per job
 * kind, fed by `assets:startJob`, `assets:progress` events (fine-grained phase/done/total) and
 * `assets:status` (authoritative JobState). Polls `assets:getStatus` while a job is in flight so missed
 * events never leave a row stuck.
 */
import type { AssetStatus, ExtractionProgress, JobPhase, JobState } from '@r6/shared';
import { create } from 'zustand';
import { invoke, on } from '../../bridge';

export type SetupJobKind = 'index' | 'ui' | 'sound';
export const SETUP_JOBS: readonly SetupJobKind[] = ['index', 'ui', 'sound'];

export const JOB_LABEL: Record<SetupJobKind, { title: string; detail: string }> = {
  index: {
    title: 'Game file index',
    detail: 'Scans the forge archives once so assets can be found quickly.',
  },
  ui: {
    title: 'Interface art & fonts',
    detail: 'Operator icons, HUD pictograms, map art and the Scout fonts.',
  },
  sound: { title: 'Sound index', detail: 'Wwise banks and media for weapons, footsteps, gadgets and menus.' },
};

export interface JobView {
  state: JobState['state'];
  /** 0..1 when known. */
  progress?: number;
  phase?: string;
  done?: number;
  total?: number;
  message?: string;
  error?: string;
  jobId?: string;
  /** Date.now() when this renderer requested the current run (undefined = not started from here). */
  startedAt?: number;
  /** Event sequence number at which the service accepted the run (jobId or first progress event). */
  acceptedSeq?: number;
  /** Cancel was requested before the jobId was known: cancel as soon as it is. */
  cancelPending?: boolean;
}

interface JobStore {
  jobs: Record<SetupJobKind, JobView>;
  status?: AssetStatus;
}

const IDLE: JobView = { state: 'idle' };

export const useJobStore = create<JobStore>(() => ({
  jobs: { index: { ...IDLE }, ui: { ...IDLE }, sound: { ...IDLE } },
}));

/** Orders status requests against job acceptance (see `isStale`). */
let seq = 0;

export function isActive(s: JobView['state']): boolean {
  return s === 'queued' || s === 'running';
}
export function isTerminal(s: JobView['state']): boolean {
  return s === 'done' || s === 'error' || s === 'cancelled';
}

/**
 * A status entry that predates the run this renderer started, which must not overwrite it:
 * - while the start request is in flight, a terminal state is the previous run's result;
 * - a `getStatus` answer requested before the service accepted the run describes the previous run;
 * - after a local cancel, the service may still report the run active until it processes the cancel.
 * An `updatedAt` at or after our start is always fresh.
 */
function isStale(prev: JobView, st: JobState, reqSeq?: number): boolean {
  if (prev.startedAt === undefined) return false;
  const t = st.updatedAt ? Date.parse(st.updatedAt) : Number.NaN;
  if (t >= prev.startedAt) return false;
  if (prev.acceptedSeq !== undefined && reqSeq !== undefined && reqSeq < prev.acceptedSeq) return true;
  if (prev.state === 'cancelled') return isActive(st.state);
  if (prev.acceptedSeq === undefined) return isActive(prev.state) && !isActive(st.state);
  return false;
}

/**
 * Merge an authoritative JobState into the local view (keeps local fine-grained progress). `reqSeq` is
 * the sequence number taken when the status was requested (undefined for pushed `assets:status`).
 */
export function mergeJobState(prev: JobView, st: JobState | undefined, reqSeq?: number): JobView {
  if (!st || isStale(prev, st, reqSeq)) return prev;
  // The service reports `idle` until it has seen the job: keep our optimistic queued/running state and
  // locally observed failures. (`done` → `idle` is real: the cache was cleared.)
  if (st.state === 'idle' && (isActive(prev.state) || prev.state === 'error' || prev.state === 'cancelled'))
    return prev;
  const next: JobView = { ...prev, state: st.state };
  if (st.progress !== undefined) next.progress = st.progress;
  if (st.message !== undefined) next.message = st.message;
  next.error = st.state === 'error' ? (st.error ?? prev.error ?? 'Extraction failed') : undefined;
  if (st.state === 'done') next.progress = 1;
  if (isTerminal(st.state)) next.cancelPending = undefined;
  return next;
}

/** Apply an `assets:progress` event. Late "still running" events for a run cancelled here are ignored. */
export function applyProgress(prev: JobView, p: ExtractionProgress): JobView {
  if (prev.state === 'cancelled' && isActive(p.state) && (prev.cancelPending || prev.jobId === p.jobId))
    return prev;
  const state: JobPhase = p.state;
  return {
    ...prev,
    jobId: p.jobId,
    state,
    phase: p.phase,
    done: p.done,
    total: p.total,
    message: p.message ?? prev.message,
    progress: state === 'done' ? 1 : p.total > 0 ? Math.min(1, p.done / p.total) : prev.progress,
    error: state === 'error' ? (p.message ?? 'Extraction failed') : undefined,
    cancelPending: undefined,
  };
}

function setJob(kind: SetupJobKind, fn: (prev: JobView) => JobView): void {
  useJobStore.setState((s) => ({ jobs: { ...s.jobs, [kind]: fn(s.jobs[kind]) } }));
}

/**
 * Push an AssetStatus (e.g. the result of assets:setOodlePath, or an `assets:status` broadcast) into the
 * store. `reqSeq`: see mergeJobState.
 */
export function applyStatus(status: AssetStatus, reqSeq?: number): void {
  useJobStore.setState((s) => ({
    status,
    jobs: {
      index: mergeJobState(s.jobs.index, status.index, reqSeq),
      ui: mergeJobState(s.jobs.ui, status.ui, reqSeq),
      sound: mergeJobState(s.jobs.sound, status.sound, reqSeq),
    },
  }));
}

let initialized = false;
let pollTimer: ReturnType<typeof setInterval> | undefined;

function ensurePolling(): void {
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    const { jobs } = useJobStore.getState();
    if (!SETUP_JOBS.some((k) => isActive(jobs[k].state))) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      return;
    }
    void refreshStatus();
  }, 2000);
}

function cancelById(jobId: string): Promise<void> {
  return invoke('assets:cancelJob', jobId).catch(() => undefined);
}

/** Subscribe to asset events once (idempotent) and load the current status. */
export function initJobs(): void {
  if (initialized) return;
  initialized = true;
  on('assets:progress', (p) => {
    if (!(SETUP_JOBS as readonly string[]).includes(p.kind)) return;
    const kind = p.kind as SetupJobKind;
    const prev = useJobStore.getState().jobs[kind];
    // A progress event means the service knows the current run: later status answers describe it.
    const accepted = prev.acceptedSeq ?? (prev.startedAt !== undefined ? ++seq : undefined);
    if (prev.cancelPending && isActive(p.state)) {
      setJob(kind, (cur) => ({ ...cur, jobId: p.jobId, acceptedSeq: accepted, cancelPending: undefined }));
      void cancelById(p.jobId);
      return;
    }
    setJob(kind, (cur) => ({ ...applyProgress(cur, p), acceptedSeq: accepted }));
    if (isActive(p.state)) ensurePolling();
  });
  on('assets:status', (s) => applyStatus(s));
  void refreshStatus();
}

export async function refreshStatus(): Promise<AssetStatus | undefined> {
  const reqSeq = ++seq;
  try {
    const s = await invoke('assets:getStatus');
    applyStatus(s, reqSeq);
    return s;
  } catch (e) {
    console.warn('[jobs] status', e);
    return undefined;
  }
}

function errorText(e: unknown): string {
  return e instanceof Error
    ? e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')
    : String(e);
}

/** Start one job. Resolves once the service accepted (or rejected) it. */
export async function startJob(kind: SetupJobKind, force = false): Promise<void> {
  initJobs();
  setJob(kind, () => ({ state: 'queued', startedAt: Date.now() }));
  try {
    const { jobId } = await invoke('assets:startJob', { kind, force });
    const accepted = ++seq;
    const cancel = useJobStore.getState().jobs[kind].cancelPending;
    setJob(kind, (prev) => ({
      ...prev,
      jobId,
      acceptedSeq: prev.acceptedSeq ?? accepted,
      cancelPending: undefined,
    }));
    if (cancel) {
      await cancelById(jobId);
      return;
    }
    ensurePolling();
  } catch (e) {
    const msg = errorText(e);
    setJob(kind, (prev) =>
      prev.cancelPending ? { ...prev, cancelPending: undefined } : { ...prev, state: 'error', error: msg },
    );
  }
}

/** Cancel the current run of `kind`. Works before the service has returned its jobId. */
export async function cancelJob(kind: SetupJobKind): Promise<void> {
  const cur = useJobStore.getState().jobs[kind];
  if (!isActive(cur.state)) return;
  setJob(kind, (prev) => ({ ...prev, state: 'cancelled', cancelPending: prev.jobId ? undefined : true }));
  if (cur.jobId) await cancelById(cur.jobId);
}

/** Resolve when `kind` reaches done / error / cancelled. */
export function waitForJob(kind: SetupJobKind): Promise<JobView> {
  return new Promise((resolve) => {
    const now = useJobStore.getState().jobs[kind];
    if (isTerminal(now.state)) return resolve(now);
    const unsub = useJobStore.subscribe((s) => {
      if (isTerminal(s.jobs[kind].state)) {
        unsub();
        resolve(s.jobs[kind]);
      }
    });
  });
}

/**
 * Run the first-run pipeline: index first (the other jobs read through it), then ui + sound in parallel.
 * Jobs already `done` are skipped unless `force`. Stops after the index if it fails or is cancelled.
 */
export async function runSetupJobs(force = false): Promise<void> {
  initJobs();
  const need = (k: SetupJobKind) => force || useJobStore.getState().jobs[k].state !== 'done';
  if (need('index')) {
    await startJob('index', force);
    const index = await waitForJob('index');
    if (index.state !== 'done') return;
  }
  await Promise.all(
    (['ui', 'sound'] as const).filter(need).map(async (k) => {
      await startJob(k, force);
      await waitForJob(k);
    }),
  );
}

export function useJobs(): JobStore {
  initJobs();
  return useJobStore();
}

/** Test helper. */
export function resetJobsForTest(): void {
  initialized = false;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
  useJobStore.setState({
    jobs: { index: { ...IDLE }, ui: { ...IDLE }, sound: { ...IDLE } },
    status: undefined,
  });
}
