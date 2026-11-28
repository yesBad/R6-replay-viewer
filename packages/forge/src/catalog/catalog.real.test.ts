import fs from 'node:fs';
import path from 'node:path';
import { MAPS } from '@r6/game-data';
import { type IconKey, iconUrl, mapArtUrl } from '@r6/shared';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Forge, openForge } from '../core/forge';
import { decodePng } from '../core/png';
import {
  buildGuiCatalog,
  enumerateGuiImages,
  extractKnownIcons,
  KNOWN_ICONS,
  resolveGuiImage,
} from './index';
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
      for (const uid of [ref.uid, ...(ref.alt ?? [])]) {
        // every map art uid (alts included) is a 3840x2160 aerial
        const r = resolveGuiImage(forge, uid);
        expect([r?.width, r?.height], `${w} ${uid}`).toEqual([3840, 2160]);
      }
  });

  it("takes each map's art from the one 3840x2160 image in the map's own forge", () => {
    // every pvp/tdm map forge (`datapc64_<package>.forge`) holds exactly one 3840x2160 GUI image: its
    // aerial key art. The curated uid (an ondemand_playgo image object) must resolve to its pixels.
    const problems: string[] = [];
    let checked = 0;
    for (const map of MAPS) {
      // onboarding maps (shooting range, tutorials) have no aerial
      if (!map.forgeStem || /^ONB\d/i.test(map.package ?? '')) continue;
      const name = `${map.forgeStem}.forge`;
      if (forge.index.forgeIndexOf(name) < 0) {
        problems.push(`${map.key}: forge ${name} not installed`);
        continue;
      }
      const aerials = enumerateGuiImages(forge, [name]).filter((r) => r.width === 3840 && r.height === 2160);
      if (aerials.length !== 1) {
        problems.push(`${map.key}: ${aerials.length} 3840x2160 images in ${name}`);
        continue;
      }
      const ref = KNOWN_ICONS.mapArt[map.worldIds[0]];
      if (!ref) {
        problems.push(`${map.key}: no curated map art (aerial ${aerials[0].uid})`);
        continue;
      }
      if (ref.map !== map.key) problems.push(`${map.key}: curated as "${ref.map}"`);
      const tiers = resolveGuiImage(forge, ref.uid)?.tiers.join(',');
      if (tiers !== aerials[0].tiers.join(','))
        problems.push(`${map.key}: ${ref.uid} is not the aerial ${aerials[0].uid} of ${name}`);
      checked++;
    }
    expect(problems).toEqual([]);
    expect(checked).toBe(27); // 26 pvp maps + close_quarter (tdm)
  }, 120_000);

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
    expect(Object.keys(r.mapArt).length).toBeGreaterThanOrEqual(27);
    // clubhouse, oregon, close_quarter (unit 2a)
    for (const w of ['407193663917', '434715462383', '376550097074'])
      expect([r.mapArt[w]?.w, r.mapArt[w]?.h], w).toEqual([1920, 1080]);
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
