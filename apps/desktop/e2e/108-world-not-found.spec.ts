/**
 * Unit 108 (real data; not a gate): a real round opens with a fresh user-data dir in %TEMP% (a fresh forge index and
 * map scene, never the dev caches), its map builds, and the diagnostics report says so without player names or the
 * Windows user name. Set R6_REAL=1 and R6_108_ROUND (a `.rec` file; Clubhouse `Match-2026-11-22_17-54-36-21624` R02
 * in docs/units/108-world-not-found.md). The report is written to %TEMP%\r6-e2e\108\diagnostics.txt (local only).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import type { RoundData } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { launchApp } from './helpers';

const REAL = process.env.R6_REAL === '1';
const ROUND = process.env.R6_108_ROUND ?? '';

interface LoadingHook {
  active: boolean;
  ready: boolean;
  stages: { id: string; state: string; error?: string }[];
  degraded?: { stage: string; message: string };
}

const invoke = <T>(page: Page, channel: string, ...args: unknown[]) =>
  page.evaluate(
    ({ channel, args }) =>
      (window.r6 as unknown as { invoke(c: string, ...a: unknown[]): Promise<unknown> }).invoke(
        channel,
        ...args,
      ),
    { channel, args },
  ) as Promise<T>;

test('real round: fresh index, map built, diagnostics without names', async () => {
  test.setTimeout(3_600_000);
  test.skip(!REAL || !ROUND, 'set R6_REAL=1 and R6_108_ROUND');
  const out = scratchDir('108');
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-108-'));
  const settings = { ui: { firstRunCompleted: true, showIntroVideo: false }, assets: { textureTier: 1 } };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    paused: true,
    env: { R6_OPEN_REPLAY: ROUND, R6_USER_DATA_DIR: ud },
    timeoutMs: 180_000,
  });
  const { page } = app;
  try {
    let s: LoadingHook | undefined;
    for (let i = 0; i < 3000; i++) {
      s = (await page.evaluate(() => window.__r6test?.call('loading')).catch(() => undefined)) as
        | LoadingHook
        | undefined;
      if (s?.ready && !s.active) break;
      if (s?.degraded) break;
      await page.waitForTimeout(1000);
    }
    expect(s?.degraded?.message).toBeUndefined();
    expect(s?.stages.find((x) => x.id === 'build')?.state).toBe('done');
    expect(s?.stages.find((x) => x.id === 'map')?.state).toBe('done');

    const round = await invoke<RoundData>(page, 'library:getRound', { file: ROUND });
    const h = round.header;
    const d = await invoke<{ text: string }>(page, 'assets:diagnostics', {
      worldId: h.worldId,
      version: h.version,
      code: h.code,
      ...(round.build?.available && round.build.buildKey ? { buildKey: round.build.buildKey } : {}),
    });
    fs.writeFileSync(path.join(out, 'diagnostics.txt'), d.text);
    expect(d.text).toMatch(/^World in index: yes/m);
    expect(d.text).toMatch(/^Pre-check: proceed \(indexed\)$/m);
    expect(d.text).toMatch(/^Forge index: fresh · built /m);
    expect(d.text).not.toMatch(/^Forge index gaps:/m);
    expect(d.text).toMatch(/^Map scene: cache fresh · last job done/m);
    // privacy: no player names, no home folder, no user folder name
    for (const p of round.players) if (p.name.length >= 3) expect(d.text.includes(p.name)).toBe(false);
    expect(d.text.toLowerCase()).not.toContain(os.homedir().toLowerCase());
    expect(d.text).not.toMatch(/[\\/]Users[\\/](?!<user>|Public|Default)/i);
  } finally {
    await app.close();
    fs.rmSync(ud, { recursive: true, force: true });
  }
});
