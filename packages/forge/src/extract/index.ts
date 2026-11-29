/**
 * The "ui" extraction job: fonts + operator art for every known operator + known HUD icons + map art
 * → `<cacheDir>/ui/manifest.json` (AssetManifest). OWNER: unit 07 (uses unit 08's `extractKnownIcons`).
 *
 * Operators = union of
 *   - roleimage / roleportrait uids from @r6/game-data (and hero records of its `heroNames`),
 *   - every hero record (0xD0EC9CCC) in `datapc64.forge` → its icon + portrait image objects,
 *   - `ctx.key`: optional comma-separated extra uids (e.g. from the replay library headers).
 * Phases reported: fonts → scan → operators → icons → done.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AssetManifest } from '@r6/shared';
import { extractKnownIcons } from '../catalog';
import type { JobContext } from '../contracts';
import { extractFonts } from '../fonts';
import { extractOperatorImage, type HeroImages, scanHeroImages } from '../operator';
import { gameDataHeroUids, gameDataOperatorImageUids } from './known';

export { gameDataHeroUids, gameDataOperatorImageUids } from './known';

export interface UiJobOptions {
  /** Skip parts (all enabled by default). */
  fonts?: boolean;
  operators?: boolean;
  icons?: boolean;
  /** Extra operator image uids (in addition to `ctx.key`). */
  extraUids?: string[];
  /** Only these uids (skips game-data + hero scan); for quick runs and tests. */
  onlyUids?: string[];
  /** Receives the scanned hero records (for reports). */
  onHeroes?: (heroes: HeroImages[]) => void;
}

/** Bump when the operator PNG layout changes (orientation, tier numbering) to invalidate caches. */
export const OPERATOR_CACHE_VERSION = 4; // 4: square icons are flipped too (all operator art is bottom-up)

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return undefined;
  }
}

function writeJson(file: string, value: unknown, pretty = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, pretty ? 2 : undefined));
  fs.renameSync(tmp, file);
}

const UID_RE = /^(?:\d{1,20}|0x[0-9a-f]{1,16})$/i;

/** Decimal form of a decimal / 0x-hex uid string, or undefined when malformed or zero. */
function normUid(s: string | undefined): string | undefined {
  const t = s?.trim();
  if (!t || !UID_RE.test(t)) return undefined;
  const v = BigInt(t);
  return v === 0n ? undefined : v.toString();
}

function splitUids(s: string | undefined): string[] {
  return (s ?? '')
    .split(/[,\s]+/)
    .map(normUid)
    .filter((u): u is string => !!u);
}

/**
 * Hero records rarely change: cache the scan in `ui/operators/heroes.json`, keyed by the scanned forge's
 * size + mtime, the extra hero uids and OPERATOR_CACHE_VERSION (skips decompressing datapc64.forge).
 */
function scanHeroesCached(ctx: JobContext, heroUids: string[]): HeroImages[] {
  const hf = ctx.forge.index.forges.find((f) => f.name.toLowerCase() === 'datapc64.forge');
  const key = JSON.stringify({
    v: OPERATOR_CACHE_VERSION,
    forge: hf ? [hf.size, hf.mtimeMs] : null,
    heroUids: [...heroUids].sort(),
  });
  const file = path.join(ctx.cacheDir, 'ui', 'operators', 'heroes.json');
  if (!ctx.force) {
    try {
      const c = JSON.parse(fs.readFileSync(file, 'utf8')) as { key: string; heroes: HeroImages[] };
      if (c.key === key && Array.isArray(c.heroes)) return c.heroes;
    } catch {
      // no / unreadable cache
    }
  }
  const heroes = scanHeroImages(ctx.forge, { heroUids, signal: ctx.signal });
  writeJson(file, { key, heroes });
  return heroes;
}

/** All operator image uids the job should extract (deduplicated, stable order). */
export function collectOperatorUids(ctx: JobContext, opts: UiJobOptions = {}): string[] {
  const uids = new Set<string>();
  const add = (u: string | undefined) => {
    if (u && u !== '0') uids.add(u);
  };
  if (opts.onlyUids) {
    for (const u of opts.onlyUids) add(normUid(u));
    return [...uids];
  }
  for (const u of gameDataOperatorImageUids()) add(u);
  for (const u of splitUids(ctx.key)) add(u);
  for (const u of opts.extraUids ?? []) add(normUid(u));
  const heroes = scanHeroesCached(ctx, gameDataHeroUids());
  opts.onHeroes?.(heroes);
  for (const h of heroes) {
    add(h.roleImage);
    add(h.rolePortrait);
  }
  return [...uids];
}

/** The manifest currently on disk (for partial runs), or undefined. */
export function readUiManifest(cacheDir: string): AssetManifest | undefined {
  try {
    const m = JSON.parse(
      fs.readFileSync(path.join(cacheDir, 'ui', 'manifest.json'), 'utf8'),
    ) as AssetManifest;
    return m && m.version === 1 && typeof m.operators === 'object' && Array.isArray(m.fonts) ? m : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run the UI job. A full run (default) rebuilds the manifest from scratch. A partial run (a part switched
 * off, or `onlyUids`) starts from the manifest on disk: skipped parts are kept and extracted operators are
 * merged in, so `cli ui --only fonts` / `--uids …` never drop existing entries.
 */
export async function runUiJob(ctx: JobContext, opts: UiJobOptions = {}): Promise<AssetManifest> {
  const t0 = Date.now();
  const partial = opts.fonts === false || opts.operators === false || opts.icons === false || !!opts.onlyUids;
  const prev = partial ? readUiManifest(ctx.cacheDir) : undefined;
  const manifest: AssetManifest = {
    version: 1,
    builtAt: new Date().toISOString(),
    fonts: opts.fonts === false ? (prev?.fonts ?? []) : [],
    operators: opts.operators === false || opts.onlyUids ? { ...prev?.operators } : {},
    icons: opts.icons === false ? { ...prev?.icons } : {},
    mapArt: opts.icons === false ? { ...prev?.mapArt } : {},
  };
  const dir = path.join(ctx.cacheDir, 'ui');
  fs.mkdirSync(dir, { recursive: true });
  const step = (phase: string, done: number, total: number, message?: string) =>
    ctx.progress({ phase, done, total, message });

  // fonts
  if (opts.fonts !== false) {
    step('fonts', 0, 1, 'scanning UI forges for fonts');
    try {
      manifest.fonts = await extractFonts(ctx.forge, ctx.cacheDir, {
        force: ctx.force,
        signal: ctx.signal,
      });
      ctx.log(`ui: ${manifest.fonts.length} fonts`);
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      ctx.log(`ui: font extraction failed: ${(e as Error).message}`);
    }
    step('fonts', 1, 1, `${manifest.fonts.length} fonts`);
  }

  // operators
  if (opts.operators !== false) {
    step('scan', 0, 1, 'collecting operator image uids');
    const uids = collectOperatorUids(ctx, opts);
    step('scan', 1, 1, `${uids.length} operator images`);
    // cached PNGs from an older layout (e.g. before the orientation rule) are re-decoded
    const versionFile = path.join(dir, 'operators', '.version');
    const stale = readText(versionFile) !== String(OPERATOR_CACHE_VERSION);
    const force = ctx.force || stale;
    let failed = 0;
    for (let i = 0; i < uids.length; i++) {
      ctx.signal?.throwIfAborted();
      if (i % 8 === 0) step('operators', i, uids.length, uids[i]);
      try {
        const r = await extractOperatorImage(ctx.forge, uids[i], ctx.cacheDir, { force });
        if (r.tiers.length)
          manifest.operators[r.uid] = { tiers: r.tiers.map(({ url, w, h }) => ({ url, w, h })) };
        else failed++;
      } catch (e) {
        if (ctx.signal?.aborted) throw e;
        failed++;
        ctx.log(`ui: operator image ${uids[i]} failed: ${(e as Error).message}`);
      }
    }
    // only a full run has re-decoded every cached PNG, so only it may mark the cache current
    if (!opts.onlyUids) {
      fs.mkdirSync(path.dirname(versionFile), { recursive: true });
      fs.writeFileSync(versionFile, String(OPERATOR_CACHE_VERSION));
    }
    step('operators', uids.length, uids.length, `${Object.keys(manifest.operators).length} extracted`);
    ctx.log(`ui: ${Object.keys(manifest.operators).length}/${uids.length} operator images (${failed} empty)`);
  }

  // HUD icons + map art (unit 08)
  if (opts.icons !== false) {
    step('icons', 0, 1, 'known HUD icons');
    try {
      const known = await extractKnownIcons(ctx.forge, ctx.cacheDir);
      manifest.icons = { ...known.icons };
      manifest.mapArt = { ...known.mapArt };
    } catch (e) {
      if (ctx.signal?.aborted) throw e;
      ctx.log(`ui: icon extraction failed: ${(e as Error).message}`);
    }
    step(
      'icons',
      1,
      1,
      `${Object.keys(manifest.icons).length} icons, ${Object.keys(manifest.mapArt).length} map art`,
    );
  }

  writeJson(path.join(dir, 'manifest.json'), manifest, true);
  step(
    'done',
    1,
    1,
    `ui: ${manifest.fonts.length} fonts, ${Object.keys(manifest.operators).length} operator images, ${
      Object.keys(manifest.icons).length
    } icons in ${((Date.now() - t0) / 1000).toFixed(1)} s`,
  );
  return manifest;
}
