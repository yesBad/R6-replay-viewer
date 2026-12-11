/**
 * Unit 17 — Sound Lab on mock data: the screen loads the SoundMap, previews play through
 * `r6snd://media/<id>.wav` (decoded by Chromium), a PLUG burst schedules slices, no console errors.
 */
import { expect, test } from '@playwright/test';
import {
  decodeAudioInRenderer,
  expectNoConsoleErrors,
  fetchInRenderer,
  launchApp,
  shot,
  waitForFeature,
} from './helpers';

interface LabStats {
  played: number;
  decoded: number;
  errors: number;
  recipes: number;
  weapons: number;
  covered: number;
  lastError?: string;
}

test('17 soundmap: Sound Lab browses, previews and decodes mock audio', async () => {
  const app = await launchApp({ mock: true, screen: 'soundlab' });
  const { page } = app;
  const stats = () => page.evaluate(() => window.__r6test?.call('soundlab') as LabStats | undefined);
  try {
    await waitForFeature(page, 'soundlab');
    await page.locator('[data-testid="soundlab"][data-ready="true"]').waitFor();
    const rows = page.getByTestId('recipe-row');
    expect(await rows.count()).toBeGreaterThan(30);
    expect((await stats())?.covered).toBe(41);

    // click a preview: the layer is fetched from r6snd://, decoded and started
    await rows.first().getByTestId('preview-play').click();
    await expect.poll(async () => (await stats())?.decoded ?? 0).toBeGreaterThan(0);
    await expect.poll(async () => (await stats())?.played ?? 0).toBeGreaterThan(0);

    // auto fire: PLUG burst by slices
    await page.getByTestId('soundlab-search').fill('weapon.auto');
    await expect(rows).toHaveCount(1);
    await rows.first().click();
    await page.getByTestId('plug-strip').waitFor();
    const before = (await stats())?.played ?? 0;
    await page.getByTestId('plug-burst').click();
    await expect.poll(async () => ((await stats())?.played ?? 0) - before).toBeGreaterThanOrEqual(9); // 8 shots + tail
    const s = await stats();
    expect(s?.errors, s?.lastError).toBe(0);

    // sample outputs decode in Chromium (duration > 0, rms > 0, no NaN)
    for (const id of [900001, 900100]) {
      const bytes = await fetchInRenderer(page, `r6snd://media/${id}.wav`);
      const d = await decodeAudioInRenderer(page, bytes);
      expect(d.duration).toBeGreaterThan(0);
      expect(d.rms).toBeGreaterThan(0);
      expect(d.nan).toBe(false);
    }

    // screenshot: full list with the PLUG recipe selected (provenance, variants, slices, attenuation)
    await page.getByTestId('soundlab-search').fill('');
    await page.locator('[data-recipe="mock.weapon.auto"]').click();
    await page.getByTestId('recipe-detail').waitFor();
    await shot(page, '17-soundmap', 'soundlab');

    await page.getByTestId('tab-weapons').click();
    await page.getByTestId('weapon-detail').waitFor();
    expect(await page.getByTestId('weapon-row').count()).toBe((await stats())?.weapons);
    await shot(page, '17-soundmap', 'weapons');

    await page.getByTestId('tab-catalog').click();
    await page.getByTestId('catalog-row').first().click();
    await page.getByTestId('catalog-detail').waitFor();
    await shot(page, '17-soundmap', 'catalog');

    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
