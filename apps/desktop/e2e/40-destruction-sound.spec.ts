/**
 * Unit 40 — destruction sound on the real install (R6_REAL=1): samples of every unit-40 category, every
 * per-material recipe and a slice of the per-object sounds are fetched over `r6snd://` and decoded by
 * Chromium (duration > 0, rms > 0, no NaN).
 *
 * Needs the real SoundMap written by `packages/forge/src/sound/soundmap/destruction.real.test.ts`
 * (`%TEMP%/r6-e2e/40/soundmap.json`) and an asset cache copy with the media index (`R6_SOUND_CACHE`, default
 * `%TEMP%/r6-e2e/40/assets`). Results: `%TEMP%/r6-e2e/40/decode.json`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import type { SoundMap, SoundRecipe } from '@r6/shared';
import { decodeAudioInRenderer, fetchInRenderer, launchApp } from './helpers';

const OUT = path.join(os.tmpdir(), 'r6-e2e', '40');
const SOUNDMAP = path.join(OUT, 'soundmap.json');
const CACHE = process.env.R6_SOUND_CACHE ?? path.join(OUT, 'assets');

function forgeIndex(): string | undefined {
  if (process.env.R6_FORGE_INDEX) return process.env.R6_FORGE_INDEX;
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const f = path.join(dir, '.fixtures', 'forge-index.bin');
    if (fs.existsSync(f)) return f;
    dir = path.dirname(dir);
  }
  return undefined;
}

/** Up to `n` recipe ids per group, spread over the list. */
function spread(ids: string[], n: number): string[] {
  if (ids.length <= n) return ids;
  const step = ids.length / n;
  return Array.from({ length: n }, (_, i) => ids[Math.floor(i * step)]);
}

function samples(map: SoundMap): Record<string, string[]> {
  const d = map.destruction;
  const out: Record<string, string[]> = {};
  for (const [cat, ids] of Object.entries(d?.categories ?? {})) out[cat] = spread(ids ?? [], 4);
  for (const [cat, byState] of Object.entries(d?.surfaces?.recipes ?? {}))
    out[`${cat} (per material)`] = [...new Set(Object.values(byState ?? {}))];
  const objects = new Set<string>();
  for (const s of d?.objects?.sets ?? [])
    for (const id of [s.hit, s.break, s.destroy]) if (id) objects.add(id);
  out['object sounds'] = spread([...objects].sort(), 12);
  const gadgets = Object.values(d?.gadgets ?? {}).flatMap((g) =>
    [g.deploy, g.destroy].filter((x): x is string => !!x),
  );
  out['gadget by name'] = spread([...new Set(gadgets)].sort(), 6);
  return out;
}

const urlOf = (l: SoundRecipe['variants'][number][number]) =>
  `r6snd://media/${l.mediaId}.${l.kind === 'vorbis' ? 'ogg' : 'wav'}`;

test('40 destruction sound: unit-40 recipes decode in Chromium (R6_REAL)', async () => {
  const index = forgeIndex();
  test.skip(
    process.env.R6_REAL !== '1' ||
      !index ||
      !fs.existsSync(SOUNDMAP) ||
      !fs.existsSync(path.join(CACHE, 'sound', 'media-index.json')),
    'needs R6_REAL=1, the forge index, the unit-40 soundmap and an asset cache copy',
  );
  test.setTimeout(600_000);
  const map = JSON.parse(fs.readFileSync(SOUNDMAP, 'utf8')) as SoundMap;
  const groups = samples(map);
  expect(Object.keys(groups).length).toBeGreaterThan(10);

  // settings written before launch: the asset cache is the copy (never the live dev cache)
  const ud = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-40-'));
  const settings = {
    ui: { firstRunCompleted: true, showIntroVideo: false },
    assets: { cacheDir: CACHE, autoExtract: false },
  };
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ schemaVersion: 1, settings }));
  const app = await launchApp({
    mock: false,
    env: { R6_FORGE_INDEX: index as string, R6_USER_DATA_DIR: ud },
  });
  const report: Record<string, { recipe: string; mediaId: number; duration: number; rms: number }[]> = {};
  try {
    const { page } = app;
    for (const [group, ids] of Object.entries(groups)) {
      report[group] = [];
      for (const id of ids) {
        const r = map.recipes[id];
        expect(r, id).toBeDefined();
        const layer = r.variants.flat()[0];
        expect(layer, id).toBeDefined();
        const dec = await decodeAudioInRenderer(page, await fetchInRenderer(page, urlOf(layer)));
        expect(dec.duration, `${group} ${id} media ${layer.mediaId}`).toBeGreaterThan(0);
        expect(dec.rms, `${group} ${id} media ${layer.mediaId}`).toBeGreaterThan(0);
        expect(dec.nan, `${group} ${id}`).toBe(false);
        report[group].push({
          recipe: id,
          mediaId: layer.mediaId,
          duration: Math.round(dec.duration * 1000) / 1000,
          rms: Math.round(dec.rms * 10000) / 10000,
        });
      }
    }
  } finally {
    await app.close();
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'decode.json'), JSON.stringify(report, null, 1));
  }
  const decoded = Object.values(report).reduce((n, l) => n + l.length, 0);
  console.log(
    `[40] decoded ${decoded} samples in ${Object.keys(report).length} groups → ${path.join(OUT, 'decode.json')}`,
  );
});
