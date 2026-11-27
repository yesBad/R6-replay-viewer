import fs from 'node:fs';
import path from 'node:path';
import { type IconKey, iconUrl, mapArtUrl } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { decodePng } from '../core/png';
import { buildGuiCatalog, extractKnownIcons, KNOWN_ICONS, resolveGuiImage } from './index';
import { ICON_KEYS } from './known';

const env = testEnv();

describe.skipIf(!env.real || !env.hasOodle || !env.hasForgeIndex)('real GUI catalog', () => {
  let forge: Forge;
  beforeAll(async () => {
    forge = await openForge({
      gameDir: env.gameDir,
      indexPath: env.forgeIndex,
      oodlePath: env.oodleDll,
      refresh: false,
    });
  });
  afterAll(() => forge?.close());

  it('renders decodable contact sheets', async () => {
    const out = path.join(scratchDir('08-test'), 'sheets');
    fs.rmSync(out, { recursive: true, force: true });
    const r = await buildGuiCatalog(forge, { outDir: out, limit: 60, perSheet: 36, thumb: 64 });
    expect(r.textures).toBe(60);
    expect(r.sheets.length).toBeGreaterThanOrEqual(2);
    for (const s of r.sheets) {
      const img = decodePng(new Uint8Array(fs.readFileSync(s)));
      expect(img.width).toBeGreaterThan(64 * 6);
    }
    const cat = JSON.parse(fs.readFileSync(path.join(out, 'catalog.json'), 'utf8'));
    expect(cat.entries).toHaveLength(60);
    expect(cat.entries.filter((e: { cls: string }) => e.cls === 'failed').length).toBeLessThan(3);
  }, 120_000);

  it('resolves every curated uid on this install', () => {
    for (const k of ICON_KEYS) {
      const ref = KNOWN_ICONS.icons[k];
      if (ref) expect(resolveGuiImage(forge, ref.uid), k).toBeDefined();
    }
    for (const [w, ref] of Object.entries(KNOWN_ICONS.mapArt))
      expect(resolveGuiImage(forge, ref.uid), w).toBeDefined();
  });

  it('extracts the known HUD icons and map art as PNGs', async () => {
    const cache = path.join(scratchDir('08-test'), 'cache');
    fs.rmSync(cache, { recursive: true, force: true });
    const r = await extractKnownIcons(forge, cache);
    expect(r.missing).toEqual([]);
    const keys = Object.keys(r.icons);
    expect(keys.length).toBeGreaterThanOrEqual(12);
    for (const [key, entry] of Object.entries(r.icons)) {
      const img = decodePng(new Uint8Array(fs.readFileSync(path.join(cache, 'ui', 'icons', `${key}.png`))));
      expect([img.width, img.height]).toEqual([entry.w, entry.h]);
      expect(entry.url).toBe(iconUrl(key as IconKey));
    }
    expect(Object.keys(r.mapArt).length).toBeGreaterThanOrEqual(12);
    for (const [worldId, entry] of Object.entries(r.mapArt)) {
      const img = decodePng(
        new Uint8Array(fs.readFileSync(path.join(cache, 'ui', 'mapart', `${worldId}.png`))),
      );
      expect([img.width, img.height]).toEqual([entry.w, entry.h]);
      expect(img.width).toBeLessThanOrEqual(1920);
      expect(entry.url).toBe(mapArtUrl(worldId));
    }
  }, 600_000);
});
