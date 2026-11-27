/**
 * First-run flow against a scripted bridge (window.r6): install detection, Oodle selection, extraction
 * jobs driven by assets:progress / assets:status events, completion → library.
 */
import {
  type AssetStatus,
  defaultSettings,
  type ExtractionProgress,
  type JobRequest,
  type JobState,
  mergeSettings,
  type R6Bridge,
} from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useScreenStore } from '../../screens';
import { resetInstallForTest } from '../../shell/install';
import { FirstRunScreen } from './FirstRunScreen';
import {
  applyProgress,
  cancelJob,
  type JobView,
  mergeJobState,
  resetJobsForTest,
  startJob,
  useJobStore,
} from './jobs';

type Handler = (...args: never[]) => unknown;

const listeners = new Map<string, Set<(p: unknown) => void>>();
const emit = (event: string, payload: unknown) => {
  for (const cb of listeners.get(event) ?? []) cb(payload);
};
const calls: string[] = [];
let settings = defaultSettings();
let oodle: AssetStatus['oodle'] = { found: false };
let jobStates: Record<'index' | 'ui' | 'sound', JobState> = {
  index: { state: 'idle' },
  ui: { state: 'idle' },
  sound: { state: 'idle' },
};
const status = (): AssetStatus => ({
  oodle,
  index: jobStates.index,
  ui: jobStates.ui,
  sound: jobStates.sound,
  mapScenes: {},
  characters: {},
  cacheDir: 'C:/cache',
});

/** Simulate a job: running 0/2 → 1/2 → done, then an assets:status broadcast. */
function simulate(kind: 'index' | 'ui' | 'sound') {
  const jobId = `job-${kind}`;
  const p = (state: ExtractionProgress['state'], done: number): ExtractionProgress => ({
    jobId,
    kind,
    state,
    phase: kind === 'ui' ? 'fonts' : 'scan',
    done,
    total: 2,
  });
  setTimeout(() => emit('assets:progress', p('running', 0)), 5);
  setTimeout(() => emit('assets:progress', p('running', 1)), 15);
  setTimeout(() => {
    jobStates = { ...jobStates, [kind]: { state: 'done', progress: 1 } };
    emit('assets:progress', p('done', 2));
    emit('assets:status', status());
  }, 30);
  return { jobId };
}

let handlers: Record<string, Handler> = {};
function baseHandlers(): Record<string, Handler> {
  return {
    'install:detect': () => ({
      exists: true,
      gameDir: 'C:\\Games\\Siege',
      replayDir: 'C:\\Games\\Siege\\MatchReplay',
      source: 'steam',
      defaultFov: 74,
      // Optional details unit 18 adds to InstallInfo (read defensively).
      version: 'Y11S3',
      buildId: 12345,
      replayCount: 27,
    }),
    'settings:get': () => settings,
    'settings:update': ((patch: unknown) => {
      settings = mergeSettings(settings, patch);
      emit('settings:changed', settings);
      return settings;
    }) as Handler,
    'assets:getStatus': () => status(),
    'assets:getManifest': () => null,
    'assets:findOodle': () => [
      { path: 'D:\\OtherGame\\oo2core_8_win64.dll', version: 8, size: 1_200_000, source: 'steam', ok: true },
    ],
    'assets:setOodlePath': ((p: string) => {
      oodle = { path: p, found: true, source: 'manual' };
      return status();
    }) as Handler,
    'assets:startJob': ((req: JobRequest) => simulate(req.kind as 'index' | 'ui' | 'sound')) as Handler,
    'app:showOpenDialog': () => ['C:\\Custom\\oo2core_9_win64.dll'],
  };
}

const bridge: R6Bridge = {
  invoke: (async (channel: string, ...args: unknown[]) => {
    calls.push(channel === 'assets:startJob' ? `${channel}:${(args[0] as JobRequest).kind}` : channel);
    const h = handlers[channel] as ((...a: unknown[]) => unknown) | undefined;
    if (!h) throw new Error(`no handler ${channel}`);
    return h(...args);
  }) as R6Bridge['invoke'],
  on: ((event: string, cb: (p: unknown) => void) => {
    let s = listeners.get(event);
    if (!s) {
      s = new Set();
      listeners.set(event, s);
    }
    s.add(cb);
    return () => s?.delete(cb);
  }) as R6Bridge['on'],
};
window.r6 = bridge;

beforeEach(() => {
  listeners.clear();
  calls.length = 0;
  settings = defaultSettings();
  oodle = { found: false };
  jobStates = { index: { state: 'idle' }, ui: { state: 'idle' }, sound: { state: 'idle' } };
  handlers = baseHandlers();
  resetJobsForTest();
  resetInstallForTest();
  useScreenStore.setState({ screen: 'firstRun', params: {}, history: [] });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('job view reducers', () => {
  it('applies progress and keeps optimistic state against an idle status', () => {
    const v = applyProgress(
      { state: 'queued' },
      { jobId: 'j', kind: 'ui', state: 'running', phase: 'fonts', done: 3, total: 12 },
    );
    expect(v).toMatchObject({ state: 'running', progress: 0.25, phase: 'fonts', jobId: 'j' });
    expect(mergeJobState(v, { state: 'idle' })).toBe(v);
    expect(mergeJobState({ state: 'error', error: 'x' }, { state: 'idle' }).state).toBe('error');
    expect(mergeJobState(v, { state: 'done' })).toMatchObject({ state: 'done', progress: 1 });
    expect(mergeJobState({ state: 'done' }, { state: 'idle' }).state).toBe('idle'); // cache cleared
    expect(mergeJobState(v, { state: 'error', error: 'boom' }).error).toBe('boom');
  });

  it('never lets the previous run’s status overwrite a run started here', () => {
    const started: JobView = { state: 'queued', startedAt: Date.now() };
    // Start request in flight: a terminal state is the previous run's result.
    expect(mergeJobState(started, { state: 'done' })).toBe(started);
    expect(mergeJobState(started, { state: 'error', error: 'old' })).toBe(started);
    expect(mergeJobState(started, { state: 'running' }).state).toBe('running');
    // …unless updatedAt proves it is newer than our start.
    const fresh = new Date((started.startedAt ?? 0) + 5).toISOString();
    expect(mergeJobState(started, { state: 'done', updatedAt: fresh }).state).toBe('done');
    // Accepted at seq 10: a status requested before that is stale, later answers and pushes are not.
    const accepted: JobView = { ...started, jobId: 'j', acceptedSeq: 10 };
    expect(mergeJobState(accepted, { state: 'error' }, 9)).toBe(accepted);
    expect(mergeJobState(accepted, { state: 'done' }, 11).state).toBe('done');
    expect(mergeJobState(accepted, { state: 'done' }).state).toBe('done');
    // Cancelled here: late "still running" reports are ignored, the final state is not.
    const cancelled: JobView = { ...accepted, state: 'cancelled' };
    expect(mergeJobState(cancelled, { state: 'running' }, 12)).toBe(cancelled);
    const late = { jobId: 'j', kind: 'ui', phase: 'fonts', done: 1, total: 2 } as const;
    expect(applyProgress(cancelled, { ...late, state: 'running' })).toBe(cancelled);
    expect(applyProgress(cancelled, { ...late, state: 'cancelled' }).state).toBe('cancelled');
  });

  it('cancels a job whose start request is still in flight', async () => {
    let accept: ((v: { jobId: string }) => void) | undefined;
    handlers['assets:startJob'] = () =>
      new Promise((r) => {
        accept = r;
      });
    const cancelledIds: string[] = [];
    handlers['assets:cancelJob'] = ((id: string) => {
      cancelledIds.push(id);
    }) as Handler;
    const started = startJob('sound');
    await waitFor(() => expect(accept).toBeDefined());
    await cancelJob('sound');
    expect(useJobStore.getState().jobs.sound.state).toBe('cancelled');
    accept?.({ jobId: 'job-sound' });
    await started;
    expect(cancelledIds).toEqual(['job-sound']);
    // A late progress event for the cancelled run does not revive it.
    emit('assets:progress', {
      jobId: 'job-sound',
      kind: 'sound',
      state: 'running',
      phase: 'scan',
      done: 1,
      total: 2,
    });
    expect(useJobStore.getState().jobs.sound.state).toBe('cancelled');
  });
});

describe('<FirstRunScreen/>', () => {
  it('walks install → oodle → extract → ready and lands in the library', async () => {
    render(<FirstRunScreen />);
    await waitFor(() => expect(screen.getByTestId('first-run').dataset.ready).toBe('true'));
    expect(screen.getByTestId('install-result').textContent).toContain('C:\\Games\\Siege');
    expect(screen.getByTestId('install-result').textContent).toContain('game FOV 74°');
    expect(screen.getByTestId('install-result').textContent).toContain('27 match replays');
    expect(screen.getByTestId('install-version').textContent).toBe('Y11S3Build 12345');

    fireEvent.click(screen.getByText('Use my game FOV (74°)'));
    await waitFor(() => expect(settings.camera.fovDeg).toBe(74));

    // 02 Oodle
    fireEvent.click(screen.getByTestId('firstrun-next'));
    const candidate = await screen.findByTestId('firstrun-oodle-candidate');
    expect(candidate.textContent).toContain('oo2core_8_win64.dll');
    fireEvent.click(screen.getByText('Use'));
    await waitFor(() => expect(screen.getByTestId('firstrun-oodle').textContent).toContain('Found'));
    expect(oodle.path).toBe('D:\\OtherGame\\oo2core_8_win64.dll');

    // 03 Extract
    fireEvent.click(screen.getByTestId('firstrun-next'));
    await screen.findByTestId('firstrun-jobs');
    expect(screen.getByTestId('firstrun-next').textContent).toBe('Skip for now');
    await act(async () => {
      fireEvent.click(screen.getByTestId('firstrun-extract'));
    });
    await waitFor(() => expect(screen.getByTestId('job-index').dataset.state).toBe('running'));
    for (const k of ['index', 'ui', 'sound'])
      await waitFor(() => expect(screen.getByTestId(`job-${k}`).dataset.state).toBe('done'));
    const starts = calls.filter((c) => c.startsWith('assets:startJob'));
    expect(starts[0]).toBe('assets:startJob:index');
    expect(starts.slice(1).sort()).toEqual(['assets:startJob:sound', 'assets:startJob:ui']);
    expect(calls).toContain('assets:getManifest'); // fonts reloaded after the ui job
    expect(screen.getByTestId('firstrun-extract').textContent).toContain('Extracted');

    // 04 Ready
    fireEvent.click(screen.getByTestId('firstrun-next'));
    await screen.findByTestId('firstrun-summary');
    await act(async () => {
      fireEvent.click(screen.getByTestId('firstrun-finish'));
    });
    await waitFor(() => expect(useScreenStore.getState().screen).toBe('library'));
    expect(settings.ui.firstRunCompleted).toBe(true);
  });

  it('shows job errors, stays usable and can be skipped', async () => {
    handlers['install:detect'] = () => ({ exists: false });
    handlers['assets:findOodle'] = () => [];
    handlers['assets:startJob'] = () => {
      throw new Error('asset jobs: not implemented yet');
    };
    render(<FirstRunScreen />);
    await waitFor(() => expect(screen.getByTestId('install-result').textContent).toContain('Not found'));
    fireEvent.click(screen.getByTestId('firstrun-next'));
    await waitFor(() =>
      expect(screen.getByTestId('firstrun-oodle').textContent).toContain('No oo2core DLL found'),
    );
    // manual pick through the native dialog
    fireEvent.click(screen.getByTestId('firstrun-oodle-browse-browse'));
    await waitFor(() => expect(oodle.path).toBe('C:\\Custom\\oo2core_9_win64.dll'));

    fireEvent.click(screen.getByTestId('firstrun-next'));
    const extract = await screen.findByTestId('firstrun-extract');
    await act(async () => {
      fireEvent.click(extract);
    });
    await waitFor(() => expect(screen.getByTestId('job-index').dataset.state).toBe('error'));
    // ui + sound read through the index: they are not started after it fails.
    await waitFor(() => expect(screen.getByTestId('firstrun-extract').hasAttribute('disabled')).toBe(false));
    expect(screen.getByTestId('job-ui').dataset.state).toBe('idle');
    expect(screen.getByTestId('job-sound').dataset.state).toBe('idle');
    expect(calls.filter((c) => c.startsWith('assets:startJob'))).toEqual(['assets:startJob:index']);
    expect(screen.getByTestId('job-index').textContent).toContain('not implemented yet');
    expect((screen.getByTestId('firstrun-extract') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      fireEvent.click(screen.getByTestId('firstrun-skip'));
    });
    await waitFor(() => expect(useScreenStore.getState().screen).toBe('library'));
    expect(settings.ui.firstRunCompleted).toBe(true);
  });
});
