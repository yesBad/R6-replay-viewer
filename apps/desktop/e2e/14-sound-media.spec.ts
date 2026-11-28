/**
 * Unit 14 (sound media): r6snd:// serves media Chromium can decode, Range requests, PLUG slice tables,
 * 404s, and the `sound:catalog` / `sound:saveTags` IPC. The mock test runs everywhere; the real test
 * (R6_REAL=1) serves real PCM WEM + the AK-12 gunfire PLUG out of the installed forges.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { APP_DIR, decodeAudioInRenderer, expectNoConsoleErrors, fetchInRenderer, launchApp } from './helpers';

/** Status + headers of a renderer fetch. */
async function probe(page: import('@playwright/test').Page, url: string, range?: string) {
  return page.evaluate(
    async ([u, r]) => {
      const res = await fetch(u as string, r ? { headers: { Range: r as string } } : undefined);
      const body = new Uint8Array(await res.arrayBuffer());
      return {
        status: res.status,
        type: res.headers.get('content-type'),
        range: res.headers.get('content-range'),
        truncated: res.headers.get('x-r6-truncated'),
        length: body.length,
        head: Array.from(body.subarray(0, 4)),
      };
    },
    [url, range ?? ''],
  );
}

test('mock media decode in Chromium; Range, PLUG json, 404, catalog and tags', async () => {
  const app = await launchApp({ mock: true });
  try {
    const { page } = app;
    for (const id of [900001, 900004, 900012, 900100]) {
      const bytes = await fetchInRenderer(page, `r6snd://media/${id}.wav`);
      const dec = await decodeAudioInRenderer(page, bytes);
      expect(dec.duration, `media ${id}`).toBeGreaterThan(0);
      expect(dec.rms, `media ${id}`).toBeGreaterThan(0);
      expect(dec.nan, `media ${id}`).toBe(false);
    }
    const full = await probe(page, 'r6snd://media/900001.wav');
    expect(full).toMatchObject({ status: 200, type: 'audio/wav', head: [0x52, 0x49, 0x46, 0x46] });
    const part = await probe(page, 'r6snd://media/900001.wav', 'bytes=0-99');
    expect(part).toMatchObject({ status: 206, length: 100, range: `bytes 0-99/${full.length}` });

    const plug = await page.evaluate(async () => (await fetch('r6snd://plug/900100.json')).json());
    expect(plug.mediaId).toBe(900100);
    expect(plug.slices.length).toBeGreaterThan(1);
    expect(plug.slices.at(-1).kind).toBe('tail');

    const media = await page.evaluate(() =>
      window.r6!.invoke('sound:catalog', { kind: 'media', offset: 0, limit: 5 }),
    );
    expect(media.total).toBeGreaterThan(5);
    expect(media.items).toHaveLength(5);
    const events = await page.evaluate(() =>
      window.r6!.invoke('sound:catalog', { kind: 'events', search: 'footstep', offset: 0, limit: 50 }),
    );
    expect(events.items.length).toBeGreaterThan(0);
    expect(events.items.every((e) => e.name?.includes('footstep'))).toBe(true);
    await page.evaluate(() =>
      window.r6!.invoke('sound:saveTags', {
        tags: { 'media:900001': { category: 'shot.generic', note: 'e2e' } },
      }),
    );
    const tagged = await page.evaluate(() =>
      window.r6!.invoke('sound:catalog', { kind: 'media', search: 'e2e', offset: 0, limit: 5 }),
    );
    expect(tagged.items.map((i) => i.id)).toEqual([900001]);
    expect(tagged.items[0].category).toBe('shot.generic');
    expectNoConsoleErrors(app);

    // 404s (checked last: Chromium may log failed loads to the console)
    expect((await probe(page, 'r6snd://media/123456.wav')).status).toBe(404);
    expect((await probe(page, 'r6snd://media/not-an-id.wav')).status).toBe(404);
    expect((await probe(page, 'r6snd://plug/900001.json')).status).toBe(404);
  } finally {
    await app.close();
  }
});

/** Nearest `.fixtures/forge-index.bin` above the app dir (the persistent forge index, ~95 s to rebuild). */
function forgeIndex(): string | undefined {
  if (process.env.R6_FORGE_INDEX) return process.env.R6_FORGE_INDEX;
  let dir = APP_DIR;
  for (let i = 0; i < 8; i++) {
    const f = path.join(dir, '.fixtures', 'forge-index.bin');
    if (existsSync(f)) return f;
    dir = path.dirname(dir);
  }
  return undefined;
}

test('real PCM WEM and gunfire PLUG decode in Chromium (R6_REAL)', async () => {
  const index = forgeIndex();
  test.skip(process.env.R6_REAL !== '1' || !index, 'needs R6_REAL=1 and the forge index');
  test.setTimeout(240_000);
  const app = await launchApp({ mock: false, env: { R6_FORGE_INDEX: index as string } });
  try {
    const { page } = app;
    // real ids from the installed banks: mono + 3-channel PCM WEM, AK-12 NPC gunfire PLUG
    for (const id of [811335, 1738441, 0x2b14f8df]) {
      const bytes = await fetchInRenderer(page, `r6snd://media/${id}.wav`);
      const dec = await decodeAudioInRenderer(page, bytes);
      expect(dec.duration, `media ${id}`).toBeGreaterThan(0);
      expect(dec.rms, `media ${id}`).toBeGreaterThan(0);
      expect(dec.nan, `media ${id}`).toBe(false);
    }
    const plug = await page.evaluate(
      async (id) => (await fetch(`r6snd://plug/${id}.json`)).json(),
      0x2b14f8df,
    );
    expect(plug.samples).toBe(189067);
    expect(plug.slices.filter((s: { kind: string }) => s.kind === 'shot')).toHaveLength(28);
    const banks = await page.evaluate(() =>
      window.r6!.invoke('sound:catalog', { kind: 'banks', offset: 0, limit: 10 }),
    );
    expect(banks.total).toBe(654);
    // prefetch source (the en-us bank holds only a head): served as the full soundmedia stream RIFF,
    // 381952 frames @ 48 kHz in the media index (verified against the installed build)
    const pre = 36881820;
    const head = await probe(page, `r6snd://media/${pre}.ogg`);
    expect(head).toMatchObject({ status: 200, type: 'audio/ogg', truncated: null });
    const dec = await decodeAudioInRenderer(page, await fetchInRenderer(page, `r6snd://media/${pre}.ogg`));
    expect(dec.duration).toBeCloseTo(381952 / 48000, 1);
    expect(dec.rms).toBeGreaterThan(0);
    expect(dec.nan).toBe(false);
    expect((await probe(page, 'r6snd://media/1.wav')).status).toBe(404);
  } finally {
    await app.close();
  }
});
