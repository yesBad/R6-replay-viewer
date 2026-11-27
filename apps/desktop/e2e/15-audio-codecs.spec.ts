/**
 * Unit 15 (audio codecs) e2e: real game media converted by `cli wem sweep` (Wwise Vorbis → Ogg,
 * PCM → WAV, gunfire PLUG → WAV) must decode in Chromium's `decodeAudioData` with the exact length,
 * non-zero signal and no NaN. Inputs are read from %TEMP%/r6-e2e/15 (manifest.json written by
 *   bun run --cwd packages/forge cli wem sweep --per-key 3 --max-bytes 1000000
 * ) — nothing from the game is committed. Results are written next to the inputs (e2e-results.json).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import { decodeAudioInRenderer, expectNoConsoleErrors, launchApp } from './helpers';

const DIR = path.join(process.env.TEMP || os.tmpdir(), 'r6-e2e', '15');
const MANIFEST = path.join(DIR, 'manifest.json');
/** decodeAudio() renders into a 48 kHz context: allow one output frame of resampling rounding. */
const TOLERANCE_S = 1.5 / 48000;

interface Entry {
  file: string;
  key: string;
  mime: string;
  codec?: 'vorbis' | 'pcm' | 'plug';
  channels: number;
  rate: number;
  samples: number;
  truncated?: boolean;
  channelMap?: number[];
  slices?: { shots: number; tails: number };
  mediaId?: number;
}

function manifest(): Entry[] {
  return (JSON.parse(fs.readFileSync(MANIFEST, 'utf8')) as { entries: Entry[] }).entries;
}

/** Per-channel RMS and high-frequency energy ratio of a decoded file (native rate). */
async function channelStats(page: Page, bytes: Buffer): Promise<{ rms: number[]; hf: number[] }> {
  return page.evaluate(async (arr) => {
    const ctx = new OfflineAudioContext(1, 1, 48000);
    const buf = await ctx.decodeAudioData(Uint8Array.from(arr).buffer);
    const rms: number[] = [];
    const hf: number[] = [];
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      let e = 0;
      let h = 0;
      for (let i = 1; i < d.length; i++) {
        e += d[i] * d[i];
        const x = d[i] - d[i - 1];
        h += x * x;
      }
      rms.push(Math.sqrt(e / d.length));
      hf.push(e > 0 ? h / e : 0);
    }
    return { rms, hf };
  }, Array.from(bytes));
}

test.describe('15 audio codecs', () => {
  test.skip(!fs.existsSync(MANIFEST), `no samples: run the wem sweep into ${DIR} first`);
  test.setTimeout(600_000);

  test('converted real WEMs / PLUGs decode in Chromium with exact length', async () => {
    const entries = manifest();
    const app = await launchApp({ mock: true });
    const results: (Entry & { duration: number; decodedChannels: number; rms: number; deltaS: number })[] =
      [];
    try {
      for (const e of entries) {
        const bytes = fs.readFileSync(path.join(DIR, e.file));
        const d = await decodeAudioInRenderer(app.page, bytes);
        const expected = e.samples / e.rate;
        const deltaS = d.duration - expected;
        results.push({ ...e, duration: d.duration, decodedChannels: d.channels, rms: d.rms, deltaS });
        expect.soft(d.nan, `${e.file}: NaN samples`).toBe(false);
        expect.soft(d.duration, `${e.file}: duration`).toBeGreaterThan(0);
        // Prefetch heads (truncated in-memory copies of streamed files) may cover only a silent intro.
        if (!e.truncated) expect.soft(d.rms, `${e.file}: rms`).toBeGreaterThan(0);
        else if (d.rms === 0) console.log(`[15] ${e.file}: silent prefetch head (${e.samples} frames)`);
        expect.soft(d.channels, `${e.file}: channels`).toBe(e.channels);
        expect
          .soft(Math.abs(deltaS), `${e.file}: duration ${d.duration} vs ${expected}`)
          .toBeLessThanOrEqual(TOLERANCE_S);
      }
      expectNoConsoleErrors(app);
    } finally {
      fs.writeFileSync(path.join(DIR, 'e2e-results.json'), JSON.stringify(results, null, 1));
      await app.close();
    }
    const vorbis = results.filter((r) => r.codec === 'vorbis').length;
    const pcm = results.filter((r) => r.codec === 'pcm').length;
    const maxDelta = Math.max(...results.map((r) => Math.abs(r.deltaS)));
    console.log(
      `[15] decoded ${results.length} (vorbis ${vorbis}, pcm ${pcm}, plug ${results.length - vorbis - pcm}); ` +
        `max |duration - samples/rate| = ${(maxDelta * 1e6).toFixed(1)} µs`,
    );
    expect(vorbis + pcm).toBeGreaterThanOrEqual(50);
    expect(vorbis).toBeGreaterThanOrEqual(30);
    expect(pcm).toBeGreaterThanOrEqual(10);
  });

  test('AK-12 PLUG: 28 shots + 1 tail, full length', async () => {
    const ak = manifest().find((e) => e.key === 'inmemory/plug/ak12');
    test.skip(!ak, 'AK-12 PLUG not in the manifest');
    if (!ak) return;
    expect(ak.slices).toEqual({ shots: 28, tails: 1 });
    const info = JSON.parse(
      fs.readFileSync(path.join(DIR, ak.file.replace(/\.wav$/, '.slices.json')), 'utf8'),
    );
    expect(info.samples).toBe(189067);
    const app = await launchApp({ mock: true });
    try {
      const d = await decodeAudioInRenderer(app.page, fs.readFileSync(path.join(DIR, ak.file)));
      expect(Math.abs(d.duration - 189067 / 48000)).toBeLessThanOrEqual(TOLERANCE_S);
      expect(d.rms).toBeGreaterThan(0.001);
      expectNoConsoleErrors(app);
    } finally {
      await app.close();
    }
  });

  test('multichannel Ogg: channelMap points at the right decoded planes', async () => {
    const six = manifest().filter((e) => e.mime === 'audio/ogg' && e.channels === 6 && e.channelMap);
    test.skip(!six.length, 'no 6-channel Vorbis samples');
    const app = await launchApp({ mock: true });
    let checked = 0;
    try {
      for (const e of six) {
        const s = await channelStats(app.page, fs.readFileSync(path.join(DIR, e.file)));
        const map = e.channelMap as number[];
        const lfe = map[3]; // WAVE order FL FR FC LFE BL BR → speaker 3 is the LFE
        if (s.rms[lfe] < 1e-4) continue; // no LFE content in this file
        const others = s.hf.filter((_, c) => c !== lfe && s.rms[c] >= 1e-4);
        console.log(
          `[15] ${e.file}: rms ${s.rms.map((v) => v.toFixed(4))} hf ${s.hf.map((v) => v.toFixed(4))}`,
        );
        expect(s.hf[lfe], `${e.file}: plane ${lfe} should be the low-passed LFE`).toBeLessThan(
          Math.min(...others),
        );
        // The front pair (FL, FR) carries comparable levels (identity mapping would pair FL with FC).
        expect(Math.abs(Math.log(s.rms[map[0]] / s.rms[map[1]]))).toBeLessThan(Math.log(3));
        checked++;
      }
      expectNoConsoleErrors(app);
    } finally {
      await app.close();
    }
    test.skip(checked === 0, 'no 6-channel sample carries LFE content');
  });
});
