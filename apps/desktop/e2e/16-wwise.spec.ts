/**
 * Unit 16 (Wwise model) e2e: the CLI resolves weapon events to media and exports their in-memory PCM
 * media (sound.md §2.2); here Chromium decodes those files. Produce the inputs first (real install):
 *   bun run --cwd packages/forge cli wwise BNK_S_W_Assault_AK12 --events --export-pcm
 *   bun run --cwd packages/forge cli wwise BNK_S_W_Marksmen_MK14EBR --events --export-pcm
 *   bun run --cwd packages/forge cli wwise BNK_S_W_Assault_RemingtonR4 --events --export-pcm
 * Outputs live in %TEMP%/r6-e2e/16 (never the repo); the spec skips when they are absent. Results →
 * %TEMP%/r6-e2e/16/decode.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { decodeAudioInRenderer, expectNoConsoleErrors, launchApp } from './helpers';

const OUT = path.join(process.env.TEMP || os.tmpdir(), 'r6-e2e', '16');
/** AK-12, MK14 EBR, R4-C banks (FNV-1 of BNK_S_W_…). */
const WEAPON_BANKS = [712306394, 3097984296, 1500726160];

interface BankReport {
  bank: { id: number; name?: string };
  mismatches: number;
  events?: {
    id: number;
    media: number[];
    voices: { mediaId: number; pluginId?: number; source: string }[];
  }[];
  pcmMedia?: string[];
}

/**
 * Wwise PCM media use fmt tag 0xFFFE with cbSize 6 and no SubFormat GUID (sound.md §2.2), which Chromium
 * rejects. Stand-in for unit 15's `wemToPlayable`: rewrite as a canonical tag-1 PCM WAV (fmt + data only).
 */
function canonicalPcmWav(riff: Uint8Array): Uint8Array {
  const dv = new DataView(riff.buffer, riff.byteOffset, riff.byteLength);
  let fmt: { tag: number; channels: number; rate: number; bits: number } | undefined;
  let data: Uint8Array | undefined;
  for (let o = 12; o + 8 <= riff.length; ) {
    const tag = String.fromCharCode(...riff.subarray(o, o + 4));
    const size = dv.getUint32(o + 4, true);
    if (tag === 'fmt ')
      fmt = {
        tag: dv.getUint16(o + 8, true),
        channels: dv.getUint16(o + 10, true),
        rate: dv.getUint32(o + 12, true),
        bits: dv.getUint16(o + 22, true),
      };
    else if (tag === 'data') data = riff.subarray(o + 8, Math.min(riff.length, o + 8 + size));
    o += 8 + size + (size & 1);
  }
  if (!fmt || !data || (fmt.tag !== 0xfffe && fmt.tag !== 1) || fmt.bits !== 16)
    throw new Error(`not Wwise PCM s16: ${JSON.stringify(fmt)}`);
  const out = new Uint8Array(44 + data.length);
  const w = new DataView(out.buffer);
  const tag4 = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
  };
  const block = fmt.channels * 2;
  tag4(0, 'RIFF');
  w.setUint32(4, 36 + data.length, true);
  tag4(8, 'WAVE');
  tag4(12, 'fmt ');
  w.setUint32(16, 16, true);
  w.setUint16(20, 1, true);
  w.setUint16(22, fmt.channels, true);
  w.setUint32(24, fmt.rate, true);
  w.setUint32(28, fmt.rate * block, true);
  w.setUint16(32, block, true);
  w.setUint16(34, 16, true);
  tag4(36, 'data');
  w.setUint32(40, data.length, true);
  out.set(data, 44);
  return out;
}

function readReports(): BankReport[] {
  return WEAPON_BANKS.map((id) => path.join(OUT, `bank-${id}.json`))
    .filter((f) => fs.existsSync(f))
    .map((f) => JSON.parse(fs.readFileSync(f, 'utf8')) as BankReport);
}

test('weapon events resolve to media (incl. gunfire PLUG) and their PCM media decode in Chromium', async () => {
  const reports = readReports();
  test.skip(reports.length < WEAPON_BANKS.length, `run the unit 16 CLI first (needs ${OUT}/bank-<id>.json)`);
  for (const r of reports) {
    expect(r.mismatches, `bank ${r.bank.id}`).toBe(0);
    expect(r.events?.length ?? 0).toBeGreaterThan(0);
    for (const e of r.events ?? [])
      expect(e.media.length, `event ${e.id} in ${r.bank.id}`).toBeGreaterThan(0);
  }
  const ak = reports.find((r) => r.bank.id === 712306394);
  const plug = ak?.events?.flatMap((e) => e.voices).filter((v) => v.pluginId === 0x03200802 && v.mediaId);
  expect(plug?.length ?? 0).toBeGreaterThan(0);

  const files = [...new Set(reports.flatMap((r) => r.pcmMedia ?? []))]
    .map((f) => path.join(OUT, 'media', f))
    .filter((f) => fs.existsSync(f));
  test.skip(!files.length, 'no exported PCM media (run with --export-pcm)');

  const app = await launchApp({ mock: true, screen: 'library' });
  try {
    const results: Record<string, unknown>[] = [];
    for (const f of files) {
      const dec = await decodeAudioInRenderer(app.page, canonicalPcmWav(fs.readFileSync(f)));
      results.push({ file: path.basename(f), ...dec });
      expect(dec.duration, path.basename(f)).toBeGreaterThan(0);
      expect(dec.rms, path.basename(f)).toBeGreaterThan(0);
      expect(dec.nan, path.basename(f)).toBe(false);
    }
    fs.writeFileSync(path.join(OUT, 'decode.json'), JSON.stringify(results, null, 1));
    expectNoConsoleErrors(app);
  } finally {
    await app.close();
  }
});
