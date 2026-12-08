/**
 * Game files state as seen by the renderer: DepotDownloader, the Steam login, downloaded builds and download
 * jobs. Loaded from `depot:getStatus`, then kept current by `depot:status` (authoritative snapshot),
 * `depot:progress` (one job, fine-grained) and `depot:qr` (the login QR, replaced every ~30 s). Polls the
 * status while a job is active or the tool is downloading, so a missed event never leaves a row stuck. The
 * local install comes from the shared `install:detect` store (`shell/install`).
 */
import type {
  DepotJob,
  DepotLogin,
  DepotOodleStatus,
  DepotQrPrompt,
  DepotStatus,
  DepotToolStatus,
  GameBuild,
  GameBuildKey,
} from '@r6/shared';
import { create } from 'zustand';
import { invoke } from '../../bridge';
import { applyJobProgress, errorText, isJobActive, mergeStatusJobs, type Rate, updateRate } from './model';
import { depotInvoke, depotSubscribe, enableDepotInjection } from './transport';

export interface LoginDialogState {
  open: boolean;
  /** starting: depot:login sent, no QR yet · scan: a QR is shown · error: the login failed. */
  phase: 'starting' | 'scan' | 'error';
  error?: string;
}

export interface DepotStore {
  /** DepotDownloader; undefined until the service answered (shown as "unknown", never as "missing"). */
  tool?: DepotToolStatus;
  /** Steam login; undefined until known. */
  login?: DepotLogin;
  /** Oodle DLL fetched from a free Steam game (depot:fetchOodle). */
  oodle?: DepotOodleStatus;
  /** Downloaded builds; undefined until known. */
  builds?: GameBuild[];
  jobs: DepotJob[];
  /** True after the first `depot:getStatus` answer (or failure). */
  loaded: boolean;
  /** Why `depot:getStatus` failed (cleared by the next status). */
  unavailable?: string;
  /** Why live depot events cannot arrive (the preload refused the subscription); not cleared by a status. */
  blocked?: string;
  rates: Record<string, Rate>;
  /** Finished jobs the user dismissed. */
  dismissed: string[];
  /** depot:installTool / setToolPath in flight. */
  toolBusy: boolean;
  /** Last error of a tool action (shown under the tool row). */
  toolError?: string;
  /** A `depot:login` call is in flight: QR prompts are accepted and the local "pending" login is kept. */
  loginActive: boolean;
  qr?: { prompt: DepotQrPrompt; receivedAt: number };
  dialog: LoginDialogState;
}

const INITIAL: DepotStore = {
  jobs: [],
  loaded: false,
  rates: {},
  dismissed: [],
  toolBusy: false,
  loginActive: false,
  dialog: { open: false, phase: 'starting' },
};

export const useDepotStore = create<DepotStore>(() => ({ ...INITIAL }));

const set = useDepotStore.setState;
const get = useDepotStore.getState;

let initialized = false;
let offs: (() => void)[] = [];
let pollTimer: ReturnType<typeof setInterval> | undefined;
/**
 * Orders status snapshots: every getStatus request, pushed `depot:status` and local change that makes earlier
 * snapshots stale bumps it, and a getStatus answer is applied only if nothing newer happened meanwhile.
 */
let statusSeq = 0;

/** Apply a full status snapshot (from getStatus or a `depot:status` push). */
export function applyDepotStatus(status: DepotStatus): void {
  set((s) => ({
    tool: status.tool,
    // While a QR login runs, the snapshot may predate it: keep the local "pending".
    login: s.loginActive ? s.login : status.login,
    builds: status.builds ?? [],
    oodle: status.oodle ?? s.oodle,
    jobs: mergeStatusJobs(s.jobs, status.jobs ?? [], Date.now()),
    loaded: true,
    unavailable: undefined,
  }));
  ensurePolling();
}

function onStatusEvent(status: DepotStatus): void {
  statusSeq++;
  applyDepotStatus(status);
}

export function applyDepotProgress(job: DepotJob): void {
  set((s) => {
    const jobs = applyJobProgress(s.jobs, job);
    // A stale (out-of-order) event changes nothing, including the speed estimate.
    if (jobs === s.jobs) return {};
    return { jobs, rates: { ...s.rates, [job.jobId]: updateRate(s.rates[job.jobId], job) } };
  });
  if (isJobActive(job.state)) ensurePolling();
  // A finished download changes the builds list: refresh it (the service also broadcasts depot:status).
  else void refreshDepot();
}

/** A QR from DepotDownloader. Only the login this dialog is waiting for may show one. */
export function applyQr(prompt: DepotQrPrompt): void {
  set((s) =>
    s.loginActive && s.dialog.open && s.dialog.phase !== 'error'
      ? { qr: { prompt, receivedAt: Date.now() }, dialog: { open: true, phase: 'scan' } }
      : {},
  );
}

export function applyLogin(login: DepotLogin): void {
  statusSeq++;
  set({ login });
}

export function applyTool(tool: DepotToolStatus): void {
  statusSeq++;
  set({ tool });
  ensurePolling();
}

function busy(s: DepotStore): boolean {
  return s.jobs.some((j) => isJobActive(j.state)) || s.tool?.state === 'downloading';
}

function ensurePolling(): void {
  if (pollTimer || !busy(get())) return;
  pollTimer = setInterval(() => {
    if (!busy(get())) {
      clearInterval(pollTimer);
      pollTimer = undefined;
      return;
    }
    void refreshDepot();
  }, 2000);
}

/**
 * Subscribe to the depot events once (idempotent) and load the status. In e2e launches the injection seam
 * (`transport.ts`) is enabled, so a spec can drive every state.
 */
export function initDepot(): void {
  if (initialized) return;
  initialized = true;
  const blocked = (m: string) => set({ blocked: m });
  offs = [
    depotSubscribe('depot:status', onStatusEvent, blocked),
    depotSubscribe('depot:progress', applyDepotProgress, blocked),
    depotSubscribe('depot:qr', applyQr, blocked),
  ];
  invoke('app:getLaunchOptions')
    .then((o) => {
      if (!o?.e2e) return;
      enableDepotInjection();
      // Events then come through the seam, so the preload refusing them is not what the spec looks at.
      set({ blocked: undefined });
    })
    .catch(() => undefined)
    .finally(() => void refreshDepot());
}

/** Re-read `depot:getStatus`. An answer is dropped when anything newer arrived while it was in flight. */
export async function refreshDepot(): Promise<DepotStatus | undefined> {
  const my = ++statusSeq;
  try {
    const s = await depotInvoke('depot:getStatus');
    if (my === statusSeq) applyDepotStatus(s);
    return s;
  } catch (e) {
    if (my === statusSeq) set({ unavailable: errorText(e), loaded: true });
    return undefined;
  }
}

export async function installTool(): Promise<void> {
  set((s) => ({
    toolBusy: true,
    toolError: undefined,
    tool: s.tool && { ...s.tool, state: 'downloading', progress: undefined, error: undefined },
  }));
  try {
    applyTool(await depotInvoke('depot:installTool'));
  } catch (e) {
    set({ toolError: errorText(e) });
    void refreshDepot();
  } finally {
    set({ toolBusy: false });
  }
}

/** Use another DepotDownloader.exe (null = back to the pinned release). */
export async function setToolPath(path: string | null): Promise<void> {
  set({ toolBusy: true, toolError: undefined });
  try {
    applyTool(await depotInvoke('depot:setToolPath', path));
  } catch (e) {
    set({ toolError: errorText(e) });
  } finally {
    set({ toolBusy: false });
  }
}

export async function logout(): Promise<void> {
  try {
    applyLogin(await depotInvoke('depot:logout'));
  } catch (e) {
    applyLogin({ state: 'error', error: errorText(e) });
  }
}

export async function cancelDownload(jobId: string): Promise<void> {
  try {
    await depotInvoke('depot:cancel', jobId);
  } catch (e) {
    console.warn('[builds] cancel', errorText(e));
  }
  void refreshDepot();
}

/** Delete a downloaded build; throws the service's reason. */
export async function deleteBuild(key: GameBuildKey): Promise<void> {
  await depotInvoke('depot:deleteBuild', key);
  statusSeq++; // a poll answer already in flight still lists the build
  set((s) => ({ builds: s.builds?.filter((b) => b.key !== key) }));
  void refreshDepot();
}

export function dismissJob(jobId: string): void {
  set((s) => ({ dismissed: [...s.dismissed, jobId] }));
}

export function useDepot(): DepotStore {
  initDepot();
  return useDepotStore();
}

/** Test helper. */
export function resetDepotForTest(): void {
  initialized = false;
  for (const off of offs) off();
  offs = [];
  statusSeq = 0;
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
  useDepotStore.setState({ ...INITIAL, dialog: { ...INITIAL.dialog } }, true);
}

/** Download the Oodle DLL from a free Steam game (asks for the QR login first when there is none). */
export async function fetchOodle(force = false): Promise<DepotOodleStatus> {
  set({ oodle: { state: 'downloading' } });
  try {
    const st = await depotInvoke('depot:fetchOodle', { force });
    set({ oodle: st });
    return st;
  } catch (e) {
    const st: DepotOodleStatus = { state: 'error', error: errorText(e) };
    set({ oodle: st });
    return st;
  }
}
