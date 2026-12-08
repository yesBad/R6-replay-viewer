/**
 * Game files (unit 80): the model, the depot store and the Settings section on the built-in mock bridge.
 * The mock bridge does not know `depot:*`, so depot answers come from the injection seam (`transport.ts`)
 * or from a spy on the bridge; events are emitted through the seam.
 */
import {
  type DepotJob,
  type DepotQrPrompt,
  type DepotStatus,
  defaultSettings,
  type GameBuild,
  type InstallInfo,
} from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, invoke } from '../../bridge';
import { useScreenStore } from '../../screens';
import { resetInstallForTest } from '../../shell/install';
import { useToastStore } from '../../ui';
import { SettingsScreen } from '../settings/SettingsScreen';
import { setSettingsSection, useSettingsSection } from '../settings/store';
import { BuildsSection } from './BuildsSection';
import { openBuildsPanel } from './index';
import { DepotLoginHost, requestDepotLogin, resetLoginForTest } from './LoginDialog';
import {
  applyJobProgress,
  buildCompleteness,
  buildScopes,
  errorText,
  formatEta,
  formatRate,
  installBuildParts,
  jobEta,
  jobSpeed,
  mergeStatusJobs,
  qrExpiry,
  qrPath,
  qrScale,
  scopeLabel,
  updateRate,
} from './model';
import { resetDepotForTest, useDepotStore } from './store';
import { enableDepotInjection, injectDepot, resetDepotInjectionForTest } from './transport';

// ─────────────── fixtures ───────────────

const MOCK_USER = '<user>';

function status(p: Partial<DepotStatus> = {}): DepotStatus {
  return { tool: { state: 'missing' }, login: { state: 'none' }, builds: [], jobs: [], ...p };
}

function job(p: Partial<DepotJob> = {}): DepotJob {
  return {
    jobId: 'j1',
    buildKey: '10030685',
    season: 'Y11S3',
    scope: 'core',
    state: 'downloading',
    bytesDone: 0,
    bytesTotal: 4 * 1024 ** 3,
    filesDone: 0,
    filesTotal: 200,
    updatedAt: 1_000_000,
    startedAt: 1_000_000,
    ...p,
  };
}

const BUILD: GameBuild = {
  key: '10030685',
  season: 'Y11S3',
  codes: [10030685],
  label: 'Y11S3 · 10030685 (downloaded)',
  source: 'depot',
  gameDir: 'C:\\builds\\10030685',
  complete: false,
  files: { present: 120, total: 200 },
  bytesOnDisk: 3.5 * 1024 ** 3,
  scopes: ['map:1', 'core'],
};

/** A 21×21 test pattern (finder-like squares), not a real code. */
function modules(seed: number, n = 21): boolean[][] {
  return Array.from({ length: n }, (_, y) =>
    Array.from({ length: n }, (_, x) => (x * 7 + y * 3 + seed) % 5 < 2),
  );
}

/** Route chosen channels to handlers; others go to the mock bridge (or the injection seam). */
function interceptBridge(handlers: Record<string, (...args: unknown[]) => unknown>) {
  const bridge = getBridge();
  const original = bridge.invoke.bind(bridge) as (channel: string, ...args: unknown[]) => Promise<unknown>;
  const seen: { channel: string; args: unknown[] }[] = [];
  vi.spyOn(bridge, 'invoke').mockImplementation((async (channel: string, ...args: unknown[]) => {
    seen.push({ channel, args });
    const h = handlers[channel];
    if (!h) return original(channel, ...args);
    return h(...args);
  }) as typeof bridge.invoke);
  return seen;
}

function seed(st: DepotStatus, install: InstallInfo = { exists: false }) {
  injectDepot({ reset: true, stub: { 'depot:getStatus': st } });
  return interceptBridge({ 'install:detect': () => install });
}

const calls = () => injectDepot({ calls: true }) as { channel: string; args: unknown[] }[];

async function renderSection() {
  const r = render(
    <BuildsSection
      settings={(await invoke('settings:get')) ?? defaultSettings()}
      update={(p) => invoke('settings:update', p)}
    />,
  );
  await waitFor(() => expect(screen.getByTestId('depot-section').dataset.loaded).toBe('true'));
  return r;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetInstallForTest();
  resetDepotForTest();
  resetLoginForTest();
  resetDepotInjectionForTest();
  enableDepotInjection();
});

afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  resetDepotForTest();
  resetLoginForTest();
  useToastStore.setState({ toasts: [] });
  await invoke('settings:update', defaultSettings());
  setSettingsSection('game');
});

// ─────────────── model ───────────────

describe('builds model', () => {
  it('draws QR runs as whole-module rectangles inside the quiet zone', () => {
    const m = [
      [true, true, false, true],
      [false, false, false, false],
      [true, false, false, true],
    ];
    expect(qrPath(m, 4)).toBe('M4 4h2v1h-2zM7 4h1v1h-1zM4 6h1v1h-1zM7 6h1v1h-1z');
    expect(qrPath([[false]])).toBe('');
    // 21 modules + 8 quiet = 29 → 9 px per module in 264 px; never below the minimum.
    expect(qrScale(21, 264)).toBe(9);
    expect(qrScale(177, 100)).toBe(3);
  });

  it('expires a QR at expiresAt, else 30 s after it arrived', () => {
    expect(qrExpiry(5000, 1000)).toBe(5000);
    expect(qrExpiry(undefined, 1000)).toBe(31_000);
    expect(qrExpiry(Number.NaN, 1000)).toBe(31_000);
  });

  it('merges status jobs with newer progress copies', () => {
    const a = job({ jobId: 'a', bytesDone: 10, updatedAt: 5 });
    const b = job({ jobId: 'b', updatedAt: 5 });
    const local = [job({ jobId: 'a', bytesDone: 50, updatedAt: 9 }), job({ jobId: 'c', updatedAt: 1 })];
    const doneLocal = job({ jobId: 'd', state: 'done', updatedAt: 1 });
    const out = mergeStatusJobs([...local, doneLocal], [a, b], 5);
    expect(out.map((j) => [j.jobId, j.bytesDone])).toEqual([
      ['a', 50],
      ['b', 0],
      ['c', 0],
    ]);
    // An unlisted active job disappears once its grace period is over (its last event was missed).
    expect(mergeStatusJobs(local, [a], 20_000).map((j) => j.jobId)).toEqual(['a']);
    // A stale progress event does not roll a job back.
    expect(applyJobProgress(out, job({ jobId: 'a', bytesDone: 1, updatedAt: 2 }))[0].bytesDone).toBe(50);
    expect(applyJobProgress(out, job({ jobId: 'e' }))).toHaveLength(4);
  });

  it('estimates speed and ETA from progress events', () => {
    let r = updateRate(undefined, job({ bytesDone: 0, updatedAt: 0 }));
    r = updateRate(r, job({ bytesDone: 10 * 1024 ** 2, updatedAt: 1000 }));
    expect(r.bps).toBe(10 * 1024 ** 2);
    r = updateRate(r, job({ bytesDone: 30 * 1024 ** 2, updatedAt: 2000 }));
    expect(r.bps).toBeCloseTo(10 * 1024 ** 2 + 0.3 * 10 * 1024 ** 2);
    const j = job({ bytesDone: 30 * 1024 ** 2, bytesTotal: 130 * 1024 ** 2, updatedAt: 2000 });
    expect(jobEta(j, 10 * 1024 ** 2)).toBe(10);
    // No samples yet: the average since the start.
    expect(jobSpeed(job({ bytesDone: 2048, startedAt: 0, updatedAt: 2000 }), undefined)).toBe(1024);
    expect(jobSpeed(job({ bytesDone: 0 }), undefined)).toBeUndefined();
    // Restarted job (bytes went down) resets the sample.
    expect(updateRate(r, job({ bytesDone: 0, updatedAt: 3000 })).bps).toBeUndefined();
  });

  it('formats rates, ETAs, scopes and build state', () => {
    expect(formatRate(12.5 * 1024 ** 2)).toBe('12.5 MB/s');
    expect(formatRate(undefined)).toBe('—');
    expect(formatEta(42.2)).toBe('43 s');
    expect(formatEta(185)).toBe('3:05');
    expect(formatEta(3729)).toBe('1:02:09');
    expect(scopeLabel('core')).toBe('Core files');
    expect(scopeLabel('all')).toBe('Full game');
    expect(scopeLabel('map', '0')).toMatch(/^Map · /);
    expect(buildScopes(BUILD)[0]).toBe('Core files');
    expect(buildCompleteness(BUILD)).toEqual({ label: 'Partial · 120/200 files', tone: 'warn' });
    expect(buildCompleteness({ ...BUILD, complete: true }).tone).toBe('ok');
    expect(errorText(new Error("Error invoking remote method 'depot:login': Error: no tool"))).toBe(
      'no tool',
    );
  });

  it('reads the optional install build fields defensively', () => {
    expect(installBuildParts({ exists: true })).toEqual([]);
    expect(installBuildParts({ exists: false, season: 'Y11S3' })).toEqual([]);
    expect(
      installBuildParts({
        exists: true,
        season: 'Y11S3',
        code: 10048442,
        manifests: { '359551': '4626296325385318099' },
      }),
    ).toEqual(['Y11S3', 'code 10048442', 'manifest 4626296325385318099']);
  });
});

// ─────────────── section ───────────────

describe('<BuildsSection/>', () => {
  it('shows the local install with its build, or the per-replay download note', async () => {
    seed(status(), {
      exists: true,
      gameDir: 'D:\\Games\\Siege',
      season: 'Y11S3',
      code: 10048442,
    });
    await renderSection();
    const row = await screen.findByTestId('depot-install');
    expect(row.dataset.found).toBe('true');
    expect(row.textContent).toContain('D:\\Games\\Siege');
    expect(row.textContent).toContain('code 10048442');
    expect(row.textContent).toContain('No download is needed for replays of this build');
    cleanup();

    resetInstallForTest();
    vi.restoreAllMocks();
    seed(status(), { exists: true, gameDir: 'D:\\Games\\Siege' });
    await renderSection();
    expect((await screen.findByTestId('depot-install')).textContent).toContain('Build not identified');
    cleanup();

    resetInstallForTest();
    vi.restoreAllMocks();
    seed(status());
    await renderSection();
    const none = await screen.findByTestId('depot-install');
    expect(none.dataset.found).toBe('false');
    expect(none.textContent).toContain('downloaded per replay');
  });

  it('installs DepotDownloader and overrides its path', async () => {
    injectDepot({
      reset: true,
      stub: {
        'depot:getStatus': status(),
        'depot:installTool': { state: 'ready', version: '3.4.0', path: 'C:\\tools\\DepotDownloader.exe' },
        'depot:setToolPath': { state: 'ready', version: '3.4.0', path: 'E:\\DD\\DepotDownloader.exe' },
      },
    });
    interceptBridge({
      'install:detect': () => ({ exists: false }),
      'app:showOpenDialog': () => ['E:\\DD\\DepotDownloader.exe'],
    });
    await renderSection();
    expect(screen.getByTestId('depot-tool').dataset.state).toBe('missing');
    expect(screen.getByTestId('depot-tool-install').textContent).toBe('Install');
    fireEvent.click(screen.getByTestId('depot-tool-install'));
    await waitFor(() => expect(screen.getByTestId('depot-tool').dataset.state).toBe('ready'));
    expect(screen.getByTestId('depot-tool-version').textContent).toBe('v3.4.0');
    expect(calls().map((c) => c.channel)).toContain('depot:installTool');

    fireEvent.click(screen.getByTestId('depot-tool-path-browse'));
    await waitFor(() =>
      expect(calls().find((c) => c.channel === 'depot:setToolPath')?.args).toEqual([
        'E:\\DD\\DepotDownloader.exe',
      ]),
    );
  });

  it('shows the tool download progress and errors', async () => {
    seed(status({ tool: { state: 'downloading', progress: 0.42 } }));
    await renderSection();
    expect(screen.getByTestId('depot-tool-progress').textContent).toBe('42%');
    act(() => {
      injectDepot({
        emit: {
          event: 'depot:status',
          payload: status({
            tool: { state: 'error', error: 'SHA-256 mismatch for DepotDownloader-windows-x64.zip' },
          }),
        },
      });
    });
    expect(screen.getByTestId('depot-tool-error').textContent).toContain('SHA-256 mismatch');
    expect(screen.getByTestId('depot-tool-install').textContent).toBe('Retry install');
  });

  it('signs out of a remembered login', async () => {
    seed(
      status({
        tool: { state: 'ready', version: '3.4.0' },
        login: { state: 'remembered', username: MOCK_USER },
      }),
    );
    injectDepot({ stub: { 'depot:logout': { state: 'none' } } });
    await renderSection();
    expect(screen.getByTestId('depot-login-state').dataset.state).toBe('remembered');
    expect(screen.getByTestId('depot-login-user').textContent).toBe(MOCK_USER);
    fireEvent.click(screen.getByTestId('depot-logout'));
    await waitFor(() => expect(screen.getByTestId('depot-login-state').dataset.state).toBe('none'));
    expect(screen.getByTestId('depot-login-start')).toBeTruthy();
  });

  it('shows download progress with speed and ETA, and cancels', async () => {
    seed(status({ jobs: [job({ state: 'queued', bytesTotal: 0, filesTotal: 0 })] }));
    injectDepot({ stub: { 'depot:cancel': null } });
    await renderSection();
    expect(screen.getByTestId('depot-job-j1').dataset.state).toBe('queued');
    const MB = 1024 ** 2;
    act(() => {
      injectDepot({
        emit: { event: 'depot:progress', payload: job({ bytesDone: 0, updatedAt: 1_000_000 }) },
      });
      injectDepot({
        emit: {
          event: 'depot:progress',
          payload: job({ bytesDone: 400 * MB, bytesTotal: 1000 * MB, filesDone: 80, updatedAt: 1_010_000 }),
        },
      });
    });
    const row = screen.getByTestId('depot-job-j1');
    expect(row.dataset.state).toBe('downloading');
    expect(within(row).getByTestId('depot-job-pct').textContent).toBe('40%');
    expect(within(row).getByTestId('depot-job-stats').textContent).toContain('80 / 200 files');
    expect(within(row).getByTestId('depot-job-speed').textContent).toBe('40.0 MB/s');
    expect(within(row).getByTestId('depot-job-eta').textContent).toBe('ETA 15 s');
    fireEvent.click(within(row).getByTestId('depot-job-cancel'));
    await waitFor(() => expect(calls().find((c) => c.channel === 'depot:cancel')?.args).toEqual(['j1']));
  });

  it('shows a failed download with its reason and dismisses it', async () => {
    seed(
      status({
        jobs: [job({ state: 'error', error: 'manifest unknown for build 10030685' })],
      }),
    );
    await renderSection();
    const row = screen.getByTestId('depot-job-j1');
    expect(row.dataset.state).toBe('error');
    expect(within(row).getByTestId('depot-job-text').textContent).toBe('manifest unknown for build 10030685');
    fireEvent.click(within(row).getByTestId('depot-job-dismiss'));
    expect(screen.queryByTestId('depot-job-j1')).toBeNull();
  });

  it('lists builds and deletes one after confirmation', async () => {
    seed(status({ builds: [BUILD, { ...BUILD, key: 'steam', source: 'steam', label: 'Steam install' }] }));
    injectDepot({ stub: { 'depot:deleteBuild': null } });
    await renderSection();
    const row = screen.getByTestId('depot-build-10030685');
    expect(row.textContent).toContain('Y11S3');
    expect(row.textContent).toContain('code 10030685');
    expect(row.textContent).toContain('Core files');
    expect(row.textContent).toContain('Partial · 120/200 files');
    expect(within(row).getByTestId('depot-build-size').textContent).toBe('3.5 GB');
    // Only downloaded builds can be deleted.
    expect(screen.queryByTestId('depot-build-delete-steam')).toBeNull();
    fireEvent.click(screen.getByTestId('depot-build-delete-10030685'));
    injectDepot({ stub: { 'depot:getStatus': status({ builds: [] }) } });
    await act(async () => {
      fireEvent.click(await screen.findByTestId('depot-delete-confirm-ok'));
    });
    await waitFor(() =>
      expect(calls().find((c) => c.channel === 'depot:deleteBuild')?.args).toEqual(['10030685']),
    );
    await waitFor(() => expect(screen.getByTestId('depot-builds-empty')).toBeTruthy());
  });

  it('writes the download options to settings.depot', async () => {
    seed(status());
    const { rerender } = await renderSection();
    const rerenderLatest = async () =>
      rerender(
        <BuildsSection
          settings={await invoke('settings:get')}
          update={(p) => invoke('settings:update', p)}
        />,
      );
    expect(screen.getByTestId('setting-depot-auto').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByTestId('setting-depot-auto'));
    await waitFor(async () => expect((await invoke('settings:get')).depot?.autoDownload).toBe(true));
    await rerenderLatest();
    expect(screen.getByTestId('setting-depot-max').dataset.value).toBe('8');
    fireEvent.keyDown(screen.getByTestId('setting-depot-max'), { key: 'ArrowRight' });
    await waitFor(async () =>
      expect((await invoke('settings:get')).depot).toEqual({ autoDownload: true, maxDownloads: 16 }),
    );
  });

  it('reports an unreachable depot service', async () => {
    injectDepot({ reset: true, stub: { 'depot:getStatus': { error: 'blocked channel depot:getStatus' } } });
    interceptBridge({ 'install:detect': () => ({ exists: false }) });
    await renderSection();
    expect(screen.getByTestId('depot-unavailable').textContent).toContain('blocked channel depot:getStatus');
    // Never claim "not installed" / "not signed in" without an answer from the service.
    expect(screen.getByTestId('depot-tool').dataset.state).toBe('unknown');
    expect(screen.getByTestId('depot-login-state').dataset.state).toBe('unknown');
    injectDepot({ stub: { 'depot:getStatus': status() } });
    fireEvent.click(screen.getByTestId('depot-refresh'));
    await waitFor(() => expect(screen.queryByTestId('depot-unavailable')).toBeNull());
  });
});

// ─────────────── login dialog ───────────────

describe('requestDepotLogin()', () => {
  function deferredLogin() {
    let resolve!: (v: unknown) => void;
    let reject!: (e: unknown) => void;
    const p = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const seen = interceptBridge({ 'depot:login': () => p, 'depot:cancelLogin': () => undefined });
    return { resolve, reject, seen };
  }

  const qr = (n: number, p: Partial<DepotQrPrompt> = {}): DepotQrPrompt => ({
    promptId: `p${n}`,
    modules: modules(n, n === 1 ? 21 : 25),
    ...p,
  });

  it('draws each rotated QR and resolves true when the login is remembered', async () => {
    injectDepot({ reset: true, stub: { 'depot:getStatus': status() } });
    const login = deferredLogin();
    render(<DepotLoginHost />);
    let result: Promise<boolean> | undefined;
    act(() => {
      result = requestDepotLogin();
    });
    const dialog = await screen.findByTestId('depot-login');
    expect(dialog.textContent).toContain('Steam app → Steam Guard → scan');
    expect(dialog.textContent).toContain('Asking Steam for a code');
    expect(dialog.querySelector('input')).toBeNull(); // QR only: never a password field
    await waitFor(() => expect(login.seen.some((c) => c.channel === 'depot:login')).toBe(true));

    act(() => {
      injectDepot({ emit: { event: 'depot:qr', payload: qr(1, { expiresAt: Date.now() + 20_000 }) } });
    });
    const svg = screen.getByTestId('depot-qr');
    expect(svg.dataset.modules).toBe('21');
    // 21 + 8 quiet modules × 9 px; a white background under black modules.
    expect(svg.getAttribute('width')).toBe(String(29 * 9));
    expect(svg.getAttribute('shape-rendering')).toBe('crispEdges');
    expect(svg.querySelector('rect')?.getAttribute('fill')).toBe('#FFFFFF');
    expect(svg.querySelector('path')?.getAttribute('d')).toBe(qrPath(modules(1, 21)));
    expect(screen.getByTestId('depot-qr-countdown').textContent).toMatch(/New code in (19|20) s/);

    act(() => {
      injectDepot({ emit: { event: 'depot:qr', payload: qr(2) } });
    });
    expect(screen.getByTestId('depot-qr').dataset.modules).toBe('25');
    expect(screen.getByTestId('depot-qr-countdown').textContent).toMatch(/New code in (29|30) s/);

    await act(async () => {
      login.resolve({ state: 'remembered', username: MOCK_USER });
    });
    await expect(result).resolves.toBe(true);
    await waitFor(() => expect(screen.queryByTestId('depot-login')).toBeNull());
    expect(useDepotStore.getState().login).toEqual({ state: 'remembered', username: MOCK_USER });
    // Already remembered: no dialog.
    await expect(requestDepotLogin()).resolves.toBe(true);
  });

  it('cancels through depot:cancelLogin and resolves false', async () => {
    injectDepot({ reset: true, stub: { 'depot:getStatus': status() } });
    const login = deferredLogin();
    render(<DepotLoginHost />);
    let result: Promise<boolean> | undefined;
    let second: Promise<boolean> | undefined;
    act(() => {
      result = requestDepotLogin();
      second = requestDepotLogin();
    });
    expect(second).toBe(result); // one dialog for concurrent callers
    act(() => {
      injectDepot({ emit: { event: 'depot:qr', payload: qr(1) } });
    });
    fireEvent.click(await screen.findByTestId('depot-login-cancel'));
    await expect(result).resolves.toBe(false);
    expect(login.seen.some((c) => c.channel === 'depot:cancelLogin')).toBe(true);
    // The abandoned login answering later changes nothing.
    await act(async () => {
      login.resolve({ state: 'none' });
    });
    await waitFor(() => expect(screen.queryByTestId('depot-login')).toBeNull());
  });

  it('keeps a failed login open with its reason and retries', async () => {
    injectDepot({ reset: true, stub: { 'depot:getStatus': status() } });
    let n = 0;
    const seen = interceptBridge({
      'depot:login': () =>
        ++n === 1 ? { state: 'error', error: 'Steam: the QR code expired' } : { state: 'remembered' },
    });
    render(<DepotLoginHost />);
    let result: Promise<boolean> | undefined;
    act(() => {
      result = requestDepotLogin();
    });
    expect((await screen.findByTestId('depot-login-error')).textContent).toBe('Steam: the QR code expired');
    expect(screen.getByTestId('depot-login-body').dataset.phase).toBe('error');
    fireEvent.click(screen.getByTestId('depot-login-retry'));
    await expect(result).resolves.toBe(true);
    expect(seen.filter((c) => c.channel === 'depot:login')).toHaveLength(2);
  });
});

// ─────────────── store ordering ───────────────

describe('depot store', () => {
  it('ignores out-of-order progress (speed included) and keeps the pending login over older snapshots', async () => {
    const { applyDepotProgress, applyDepotStatus, applyLogin, applyQr } = await import('./store');
    const MB = 1024 ** 2;
    applyDepotProgress(job({ bytesDone: 0, updatedAt: 1000 }));
    applyDepotProgress(job({ bytesDone: 10 * MB, updatedAt: 2000 }));
    const rate = useDepotStore.getState().rates.j1;
    applyDepotProgress(job({ bytesDone: 5 * MB, updatedAt: 1500 }));
    expect(useDepotStore.getState().rates.j1).toBe(rate);
    expect(useDepotStore.getState().jobs[0].bytesDone).toBe(10 * MB);

    // QR prompts only reach a login this renderer is waiting for.
    applyQr({ promptId: 'stray', modules: modules(1) });
    expect(useDepotStore.getState().qr).toBeUndefined();
    applyLogin({ state: 'pending' });
    useDepotStore.setState({ loginActive: true, dialog: { open: true, phase: 'starting' } });
    applyDepotStatus(status());
    expect(useDepotStore.getState().login?.state).toBe('pending');
    applyQr({ promptId: 'q', modules: modules(1) });
    expect(useDepotStore.getState().dialog.phase).toBe('scan');
    useDepotStore.setState({ dialog: { open: true, phase: 'error', error: 'x' } });
    applyQr({ promptId: 'late', modules: modules(2) });
    expect(useDepotStore.getState().dialog.phase).toBe('error');
    expect(useDepotStore.getState().qr?.prompt.promptId).toBe('q');
  });
});

// ─────────────── injection seam ───────────────

describe('depot injection seam', () => {
  it('holds a stubbed call until released, and rejects { error } stubs', async () => {
    const { depotInvoke } = await import('./transport');
    injectDepot({ reset: true, stub: { 'depot:login': { hold: true }, 'depot:logout': { error: 'nope' } } });
    let done: unknown;
    const p = depotInvoke('depot:login').then((v) => {
      done = v;
    });
    await Promise.resolve();
    expect(done).toBeUndefined();
    injectDepot({ release: { channel: 'depot:login', value: { state: 'remembered' } } });
    await p;
    expect(done).toEqual({ state: 'remembered' });
    await expect(depotInvoke('depot:logout')).rejects.toThrow('nope');
    expect(calls().map((c) => c.channel)).toEqual(['depot:login', 'depot:logout']);
  });
});

// ─────────────── navigation ───────────────

describe('openBuildsPanel()', () => {
  it('opens Settings at the Game files section', async () => {
    useScreenStore.setState({ screen: 'library', params: {}, history: [] });
    openBuildsPanel();
    expect(useScreenStore.getState().screen).toBe('settings');
    expect(useSettingsSection.getState().section).toBe('builds');
    seed(status());
    render(<SettingsScreen />);
    expect(await screen.findByTestId('settings-section-builds')).toBeTruthy();
    expect(screen.getByTestId('settings-tab-builds').textContent).toContain('Game files');
    await waitFor(() => expect(screen.getByTestId('depot-section').dataset.loaded).toBe('true'));
  });
});
