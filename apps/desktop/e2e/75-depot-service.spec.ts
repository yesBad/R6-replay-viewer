/**
 * Unit 75 (depot service): the `depot:*` IPC in the real app, mock mode, with the real DepotDownloader env.
 *   R6_DEPOT_TOOL       DepotDownloader.exe with a remembered login (never a QR login here)
 *   R6_DEPOT_USERNAME   that login's username (never printed: compared, and redacted in the evidence file)
 *   R6_DEPOT_BUILDS_DIR builds folder (default %TEMP%/r6-e2e/75/builds; the real-tool unit test fills it)
 * No download is started: a request for a build the catalog has no manifests for must fail clearly.
 * Everything goes through the renderer bridge (`window.r6.invoke` / `window.r6.on`), which needs the preload
 * allow-list with the `depot` domain (master e226a39).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { DepotJob, DepotStatus, ReplayBuildNeed } from '@r6/shared';
import { expectNoConsoleErrors, launchApp, shot } from './helpers';

const SLUG = '75-depot-service';
const OUT = path.join(os.tmpdir(), 'r6-e2e', '75');
const TOOL = process.env.R6_DEPOT_TOOL;
const USER = process.env.R6_DEPOT_USERNAME;
const BUILDS = process.env.R6_DEPOT_BUILDS_DIR || path.join(OUT, 'builds');

interface Bridge {
  invoke(c: string, ...x: unknown[]): Promise<unknown>;
  on(e: string, cb: (p: unknown) => void): () => void;
}

/** `window.r6.invoke` in the page; a rejection comes back as `{ error }`. */
async function invoke<T>(page: Page, channel: string, ...args: unknown[]): Promise<T> {
  const r = await page.evaluate(
    async ([ch, a]) => {
      try {
        const bridge = window.r6 as unknown as Bridge | undefined;
        if (!bridge) throw new Error('no window.r6 bridge');
        return { ok: true, value: await bridge.invoke(ch as string, ...(a as unknown[])) };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    },
    [channel, args] as const,
  );
  if (!r.ok) throw new Error(r.error);
  return r.value as T;
}

test.skip(!TOOL || !USER, 'set R6_DEPOT_TOOL and R6_DEPOT_USERNAME');

test('depot service: status, remembered login, builds, events and a clear failure (mock, real tool env)', async () => {
  const app = await launchApp({
    mock: true,
    env: { R6_DEPOT_TOOL: TOOL as string, R6_DEPOT_USERNAME: USER as string, R6_DEPOT_BUILDS_DIR: BUILDS },
  });
  try {
    const { page } = app;
    await shot(page, SLUG, '01-app');
    const status = await invoke<DepotStatus>(page, 'depot:getStatus');
    expect(status.login.state).toBe('remembered');
    expect(status.login.username === USER).toBe(true);
    expect(status.tool.state).toBe('ready');
    expect(path.resolve(status.tool.path ?? '')).toBe(path.resolve(TOOL as string));
    for (const b of status.builds) {
      expect(b.source).toBe('depot');
      expect(path.dirname(b.gameDir)).toBe(path.resolve(BUILDS));
    }

    // events reach the renderer: collect depot:progress / depot:status
    await page.evaluate(() => {
      const bridge = window.r6 as unknown as Bridge;
      const w = window as unknown as { __depotEvents: { progress: unknown[]; status: number } };
      w.__depotEvents = { progress: [], status: 0 };
      bridge.on('depot:progress', (p) => w.__depotEvents.progress.push(p));
      bridge.on('depot:status', () => {
        w.__depotEvents.status++;
      });
    });

    // the catalog has no manifests for the older build yet: the job fails and names the code
    const { jobId } = await invoke<{ jobId: string }>(page, 'depot:download', {
      code: 10030685,
      scope: 'core',
    });
    await page.waitForFunction(
      (id) =>
        (
          window as unknown as { __depotEvents: { progress: { jobId: string; state: string }[] } }
        ).__depotEvents.progress.some((p) => p.jobId === id && p.state === 'error'),
      jobId,
      { timeout: 20_000 },
    );
    const events = await page.evaluate(
      () => (window as unknown as { __depotEvents: { progress: DepotJob[]; status: number } }).__depotEvents,
    );
    const job = events.progress.filter((p) => p.jobId === jobId).at(-1);
    expect(events.progress.filter((p) => p.jobId === jobId)[0]?.state).toBe('queued');
    expect(job?.state).toBe('error');
    expect(job?.missing).toBe('manifest');
    expect(job?.error).toContain('10030685');
    expect(events.status).toBeGreaterThan(0);

    // resolveReplay delegates to the build resolver (mock: no install → not available); never downloads
    const need = await invoke<ReplayBuildNeed>(page, 'depot:resolveReplay', {
      version: 'Y11S3_Alpha04',
      code: 10048442,
    });
    expect(need.available).toBe(false);
    const after = await invoke<DepotStatus>(page, 'depot:getStatus');
    expect(after.jobs.filter((j) => j.state !== 'error')).toEqual([]);

    // deletion outside the builds folder is refused
    const del = await invoke<unknown>(page, 'depot:deleteBuild', '..').then(
      () => 'deleted',
      (e) => String(e),
    );
    expect(del).toMatch(/not a downloaded build/);

    await shot(page, SLUG, '02-after-ipc');
    mkdirSync(OUT, { recursive: true });
    const evidence = {
      via: 'renderer',
      status: after,
      need,
      deleteDotDot: del,
      progressEvents: events.progress,
    };
    const text = JSON.stringify(evidence, null, 1)
      .split(USER as string)
      .join('<user>');
    writeFileSync(path.join(OUT, 'e2e-status.json'), text);
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
