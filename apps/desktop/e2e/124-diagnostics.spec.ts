/**
 * Unit 124 (diagnostics): Settings › Diagnostics on the mock build. The page renders, Copy diagnostics works
 * without a round opened, Check game files runs, and Save debug report writes one redacted `.txt` (the save
 * dialog is stubbed in the main process to answer with a file in a temp dir).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { expectNoConsoleErrors, launchApp, shot } from './helpers';

const SLUG = '124-diagnostics';

test('Settings › Diagnostics: copy without a round, check game files, save a debug report', async () => {
  test.setTimeout(120_000);
  const app = await launchApp({ mock: true, screen: 'settings' });
  const dir = mkdtempSync(path.join(tmpdir(), 'r6-e2e-124-'));
  const file = path.join(dir, 'debug-report.txt');
  try {
    const { page } = app;
    await page.getByTestId('settings-tab-diagnostics').click();
    await expect(page.getByTestId('settings-section-diagnostics')).toBeVisible();
    await expect(page.getByTestId('diagnostics-round')).toHaveText('No round opened yet');
    await expect(page.getByTestId('fallbacks')).toHaveAttribute('data-count', '0');
    // the log service is up: at least the current file
    await expect(page.getByTestId('diagnostics-logs-dir')).toHaveText(/^\d+ files? · /);

    // Copy diagnostics with no round: the report is built and shown
    await page.getByTestId('diagnostics-copy').click();
    await expect(page.getByTestId('diagnostics-copy')).toHaveText(/Diagnostics copied/, { timeout: 30_000 });
    const report = (await page.getByTestId('diagnostics-report').textContent()) ?? '';
    expect(report).toMatch(/^R6 Replay Viewer diagnostics/);
    expect(report).toContain('Quality:');
    expect(report).toContain('Fallbacks: none');
    expect(report).toMatch(/GPU: /);

    // Check game files on the mock: finishes, lists its checks, buttons come back
    await page.getByTestId('selftest-run').click();
    await expect(page.getByTestId('selftest-checks')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId('selftest-run')).toBeVisible({ timeout: 30_000 });
    expect(await page.getByTestId('selftest-check').count()).toBeGreaterThan(0);

    // Save debug report: stub the save dialog in main, then read the file
    await app.app.evaluate(({ dialog }, filePath) => {
      const answer = async () => ({ canceled: false, filePath });
      dialog.showSaveDialog = answer as unknown as typeof dialog.showSaveDialog;
    }, file);
    await page.getByTestId('diagnostics-save').click();
    await expect.poll(() => existsSync(file), { timeout: 30_000 }).toBe(true);
    const text = readFileSync(file, 'utf8');
    expect(text).toMatch(/^R6 Replay Viewer diagnostics/);
    expect(text).toContain('Check game files:');
    expect(text).toMatch(/===== Log \(last \d+ KB, oldest first\) =====/);
    expect(text).toContain('===== End of debug report');
    // redacted: no OS user name (paths are <user> or %USERPROFILE%)
    const user = userInfo().username;
    if (user.length >= 3) expect(text.toLowerCase()).not.toContain(`\\users\\${user.toLowerCase()}\\`);
    await shot(page, SLUG, 'diagnostics');
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
