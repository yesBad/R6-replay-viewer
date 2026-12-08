/**
 * Unit 80 (builds-ui): Settings › Game files. The depot service (unit 75) is a stub on this branch, so the
 * first test drives every state through the renderer's injection seam (`features/builds/transport.ts`, the
 * `depot.inject` test hook, e2e launches only): tool missing, the QR login dialog (and a rotated code),
 * signed in, a download in progress, builds listed (with the delete confirmation) and errors. The second test
 * launches without injection to show what the real service gives today.
 *
 * Never starts a real QR login: `depot:login` is held by the seam and answered by the spec.
 */
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot, waitForFeature } from './helpers';

const SLUG = '80-builds-ui';
const env = {
  R6_DEPOT_TOOL:
    process.env.R6_DEPOT_TOOL ??
    'C:/Users/Windows/R6-replay-viewer/.cache/depotdownloader/DepotDownloader.exe',
  R6_DEPOT_BUILDS_DIR: process.env.R6_DEPOT_BUILDS_DIR ?? path.join(tmpdir(), 'r6-e2e', '80', 'builds'),
};
const USER = '<user>';
const MB = 1024 ** 2;
const GB = 1024 ** 3;

/**
 * A QR-shaped 29×29 matrix (version 3 layout: three finder patterns, separators, timing lines, one alignment
 * pattern, pseudo-random data). It is a rendering fixture, not a decodable code.
 */
function qrFixture(seed: number): boolean[][] {
  const n = 29;
  const m: (boolean | undefined)[][] = Array.from({ length: n }, () =>
    Array.from({ length: n }, () => undefined),
  );
  const finder = (ox: number, oy: number) => {
    for (let y = -1; y <= 7; y++)
      for (let x = -1; x <= 7; x++) {
        const X = ox + x;
        const Y = oy + y;
        if (X < 0 || Y < 0 || X >= n || Y >= n) continue;
        const ring = Math.max(Math.abs(x - 3), Math.abs(y - 3));
        m[Y][X] = x >= 0 && x <= 6 && y >= 0 && y <= 6 && ring !== 2;
      }
  };
  finder(0, 0);
  finder(n - 7, 0);
  finder(0, n - 7);
  for (let i = 8; i < n - 8; i++) {
    m[6][i] = i % 2 === 0;
    m[i][6] = i % 2 === 0;
  }
  for (let y = -2; y <= 2; y++)
    for (let x = -2; x <= 2; x++) m[22 + y][22 + x] = Math.max(Math.abs(x), Math.abs(y)) !== 1;
  let s = seed >>> 0 || 1;
  const rnd = () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 0x100000000;
  };
  return m.map((row) => Array.from(row, (v) => (v === undefined ? rnd() < 0.5 : v)));
}

type InjectOp = Record<string, unknown>;

async function inject(page: Page, op: InjectOp): Promise<unknown> {
  return page.evaluate((o) => {
    const hook = window.__r6test?.hooks['depot.inject'] as ((x: unknown) => unknown) | undefined;
    if (!hook) throw new Error('depot.inject hook missing');
    return hook(o);
  }, op);
}

/** What `depot:getStatus` answers from now on, pushed as a `depot:status` event too (polls stay consistent). */
async function setStatus(page: Page, st: unknown): Promise<void> {
  await inject(page, { stub: { 'depot:getStatus': st } });
  await inject(page, { emit: { event: 'depot:status', payload: st } });
}

const status = (p: Record<string, unknown> = {}) => ({
  tool: { state: 'missing' },
  login: { state: 'none' },
  builds: [],
  jobs: [],
  ...p,
});

const TOOL_READY = {
  state: 'ready',
  version: '3.4.0',
  path: 'C:\\Users\\<user>\\AppData\\Roaming\\r6-replay-viewer\\tools\\DepotDownloader.exe',
};

const BUILD_OLD = {
  key: '10030685',
  season: 'Y11S3',
  codes: [10030685],
  label: 'Y11S3 · 10030685 (downloaded)',
  source: 'depot',
  gameDir: 'C:\\builds\\10030685',
  complete: false,
  files: { present: 31, total: 52 },
  bytesOnDisk: 9.4 * GB,
  scopes: ['core', 'map:837214085'],
};

const BUILD_LIVE = {
  key: '10048442',
  season: 'Y11S3',
  codes: [10048442],
  label: 'Y11S3 · 10048442 (downloaded)',
  source: 'depot',
  gameDir: 'C:\\builds\\10048442',
  manifests: { '359551': '4626296325385318099', '377237': '3411406870158493012' },
  complete: true,
  files: { present: 52, total: 52 },
  bytesOnDisk: 12.1 * GB,
  scopes: ['core'],
};

const job = (p: Record<string, unknown>) => ({
  jobId: 'job-1',
  buildKey: '10030685',
  season: 'Y11S3',
  scope: 'core',
  state: 'downloading',
  bytesDone: 0,
  bytesTotal: 6.2 * GB,
  filesDone: 0,
  filesTotal: 46,
  startedAt: Date.now() - 60_000,
  updatedAt: Date.now(),
  ...p,
});

async function openGameFiles(page: Page): Promise<void> {
  await waitForFeature(page, 'settings');
  await page.getByTestId('settings-tab-builds').click();
  await expect(page.getByTestId('settings-section-builds')).toBeVisible();
  await page.waitForFunction(() => !!window.__r6test?.hooks['depot.inject']);
}

test('Game files: every state, injected', async () => {
  const app = await launchApp({ mock: true, screen: 'settings', env });
  const { page } = app;
  try {
    await openGameFiles(page);

    // 1. Nothing yet: tool missing, not signed in, no builds.
    await inject(page, { reset: true });
    await setStatus(page, status());
    await expect(page.getByTestId('depot-tool')).toHaveAttribute('data-state', 'missing');
    await expect(page.getByTestId('depot-unavailable')).toHaveCount(0);
    await shot(page, SLUG, 'tool-missing');

    // 2. Install the tool: downloading with %, then ready.
    await inject(page, { stub: { 'depot:installTool': { hold: true } } });
    await page.getByTestId('depot-tool-install').click();
    await setStatus(page, status({ tool: { state: 'downloading', progress: 0.64 } }));
    await expect(page.getByTestId('depot-tool-progress')).toHaveText('64%');
    await shot(page, SLUG, 'tool-downloading');
    await inject(page, { release: { channel: 'depot:installTool', value: TOOL_READY } });
    await setStatus(page, status({ tool: TOOL_READY }));
    await expect(page.getByTestId('depot-tool')).toHaveAttribute('data-state', 'ready');

    // 3. QR login: the dialog draws the code, which Steam rotates; cancel is offered.
    await inject(page, { stub: { 'depot:login': { hold: true }, 'depot:cancelLogin': null } });
    await page.getByTestId('depot-login-start').click();
    await expect(page.getByTestId('depot-login')).toBeVisible();
    await inject(page, {
      emit: {
        event: 'depot:qr',
        payload: { promptId: 'qr-1', modules: qrFixture(1), expiresAt: Date.now() + 24_000 },
      },
    });
    await expect(page.getByTestId('depot-qr')).toHaveAttribute('data-modules', '29');
    await page.waitForTimeout(300); // modal fade-in
    await shot(page, SLUG, 'login-qr');
    const firstPath = await page.getByTestId('depot-qr').locator('path').getAttribute('d');
    await inject(page, { emit: { event: 'depot:qr', payload: { promptId: 'qr-2', modules: qrFixture(2) } } });
    await expect(page.getByTestId('depot-qr-countdown')).toContainText(/New code in (29|30) s/);
    expect(await page.getByTestId('depot-qr').locator('path').getAttribute('d')).not.toBe(firstPath);
    // The QR is drawn black on white with whole-pixel modules and a quiet zone.
    const qr = await page.getByTestId('depot-qr').evaluate((el) => ({
      w: el.getAttribute('width'),
      bg: el.querySelector('rect')?.getAttribute('fill'),
      box: el.getBoundingClientRect().width,
    }));
    expect(qr.bg).toBe('#FFFFFF');
    expect(Number(qr.w) % 37).toBe(0); // 29 + 2×4 quiet modules
    await shot(page, SLUG, 'login-qr-rotated');

    // 4. Steam accepted the scan: the dialog closes and the login is remembered.
    await inject(page, {
      release: { channel: 'depot:login', value: { state: 'remembered', username: USER } },
    });
    await expect(page.getByTestId('depot-login')).toHaveCount(0);
    await setStatus(page, status({ tool: TOOL_READY, login: { state: 'remembered', username: USER } }));
    await expect(page.getByTestId('depot-login-state')).toHaveAttribute('data-state', 'remembered');
    await page.waitForTimeout(300);
    await shot(page, SLUG, 'remembered');

    // 5. A download in progress: bar, bytes and files, speed and ETA, cancel.
    const signedIn = { tool: TOOL_READY, login: { state: 'remembered', username: USER } };
    const t0 = Date.now();
    await setStatus(
      page,
      status({ ...signedIn, builds: [BUILD_LIVE], jobs: [job({ bytesDone: 0, updatedAt: t0 - 4000 })] }),
    );
    await inject(page, {
      emit: {
        event: 'depot:progress',
        payload: job({ bytesDone: 2.1 * GB, filesDone: 17, updatedAt: t0 - 2000 }),
      },
    });
    await inject(page, {
      emit: {
        event: 'depot:progress',
        payload: job({ bytesDone: 2.1 * GB + 96 * MB, filesDone: 18, updatedAt: t0 }),
      },
    });
    await inject(page, {
      emit: {
        event: 'depot:progress',
        payload: job({
          jobId: 'job-2',
          scope: 'map',
          worldId: '837214085',
          state: 'queued',
          bytesTotal: 0,
          filesTotal: 0,
          updatedAt: t0,
        }),
      },
    });
    const row = page.getByTestId('depot-job-job-1');
    await expect(row).toHaveAttribute('data-state', 'downloading');
    await expect(row.getByTestId('depot-job-speed')).toHaveText('48.0 MB/s');
    await row.scrollIntoViewIfNeeded();
    await shot(page, SLUG, 'job-downloading');
    await inject(page, { stub: { 'depot:cancel': null } });
    await row.getByTestId('depot-job-cancel').click();
    expect(
      ((await inject(page, { calls: true })) as { channel: string; args: unknown[] }[]).find(
        (c) => c.channel === 'depot:cancel',
      )?.args,
    ).toEqual(['job-1']);

    // 6. Builds listed (one partial, one complete), delete with confirmation.
    const listed = status({
      ...signedIn,
      builds: [BUILD_OLD, BUILD_LIVE],
      jobs: [
        job({ state: 'done', bytesDone: 6.2 * GB, filesDone: 46, updatedAt: Date.now() }),
        job({
          jobId: 'job-2',
          scope: 'map',
          worldId: '837214085',
          state: 'cancelled',
          bytesTotal: 0,
          filesTotal: 0,
          updatedAt: Date.now(),
        }),
      ],
    });
    await setStatus(page, listed);
    await page.getByTestId('depot-job-job-1').getByTestId('depot-job-dismiss').click();
    await page.getByTestId('depot-job-job-2').getByTestId('depot-job-dismiss').click();
    await expect(page.getByTestId('depot-build-10030685')).toBeVisible();
    await page.getByTestId('depot-builds').scrollIntoViewIfNeeded();
    await shot(page, SLUG, 'build-listed');
    await page.getByTestId('depot-build-delete-10030685').click();
    await expect(page.getByTestId('depot-delete-confirm')).toBeVisible();
    await page.waitForTimeout(300);
    await shot(page, SLUG, 'build-delete-confirm');
    await inject(page, {
      stub: { 'depot:deleteBuild': null, 'depot:getStatus': status({ ...signedIn, builds: [BUILD_LIVE] }) },
    });
    await page.getByTestId('depot-delete-confirm-ok').click();
    await expect(page.getByTestId('depot-build-10030685')).toHaveCount(0);
    await expect(page.getByTestId('depot-delete-confirm')).toHaveCount(0);

    // 7. Errors: a failed download with its reason, a failed tool check and a failed sign-in.
    const failed = status({
      tool: { state: 'error', error: 'SHA-256 mismatch for DepotDownloader-windows-x64.zip' },
      login: { state: 'error', error: 'Steam refused the remembered login for <user>: sign in again' },
      builds: [BUILD_LIVE],
      jobs: [
        job({
          jobId: 'job-3',
          state: 'error',
          bytesDone: 0,
          bytesTotal: 0,
          filesTotal: 0,
          error: 'manifest unknown for build 10030685',
          updatedAt: Date.now(),
        }),
      ],
    });
    await setStatus(page, failed);
    await expect(page.getByTestId('depot-job-job-3').getByTestId('depot-job-text')).toHaveText(
      'manifest unknown for build 10030685',
    );
    await page.getByTestId('settings-section-builds').evaluate((el) => el.scrollTo(0, 0));
    await shot(page, SLUG, 'error');
    await page.getByTestId('depot-job-job-3').scrollIntoViewIfNeeded();
    await shot(page, SLUG, 'error-job');

    // 8. A failed QR login keeps the dialog open with the reason and a retry.
    await inject(page, {
      stub: { 'depot:login': { error: 'Steam: the QR code expired before it was scanned' } },
    });
    await page.getByTestId('depot-login-start').click();
    await expect(page.getByTestId('depot-login-error')).toContainText('QR code expired');
    await page.waitForTimeout(300);
    await shot(page, SLUG, 'login-error');
    await page.getByTestId('depot-login-close').click();
    await expect(page.getByTestId('depot-login')).toHaveCount(0);

    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});

test('Game files: the real (stub) depot service', async () => {
  const app = await launchApp({ mock: true, screen: 'settings', env });
  const { page } = app;
  try {
    await waitForFeature(page, 'settings');
    await page.getByTestId('settings-tab-builds').click();
    await expect(page.getByTestId('depot-section')).toHaveAttribute('data-loaded', 'true');
    await page.waitForTimeout(300);
    const unavailable = await page.getByTestId('depot-unavailable').count();
    const text = unavailable ? await page.getByTestId('depot-unavailable').textContent() : '';
    console.log(
      `[80] real service: ${unavailable ? `unavailable: ${(text ?? '').replace(/\s+/g, ' ')}` : 'reachable'}`,
    );
    console.log(
      `[80] tool=${await page.getByTestId('depot-tool').getAttribute('data-state')} login=${await page.getByTestId('depot-login-state').getAttribute('data-state')}`,
    );
    await shot(page, SLUG, 'real-default');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
