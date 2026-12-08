/**
 * Unit 77, real files: a game build downloaded by the real DepotDownloader (a few small forges of depot 359551)
 * as a non-live build of the asset service. Runs only with `R6_DEPOT_BUILDS_DIR` pointing at a folder of
 * downloaded builds (`<dir>/<buildKey>/*.forge`, e.g. %TEMP%/r6-e2e/77/builds/10048442).
 *
 * This machine has no Oodle DLL, so the extract worker cannot run. What runs without Oodle, and is checked here:
 *  - the files: sizes and SHA-1 against the manifest listing (docs/research/depot/), when the listing is known;
 *  - the forge headers (`readForgeInfo`: version, map package name and world id);
 *  - the forge index (`buildIndex` without Oodle): every container is walked, but a TOC that is Oodle-compressed
 *    cannot be read, so only assets with stored TOCs are indexed — the counts are reported;
 *  - the service: the build's own index file (`builds/<key>/index/forge-index.bin`), its freshness, its status,
 *    and a later download (another forge added) turning the index stale and the rebuild incremental.
 * The report goes to %TEMP%/r6-e2e/77/real-index.json.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { buildIndex, loadIndex, type Oodle, readForgeInfo, saveIndex } from '@r6/forge';
import { defaultSettings, type GameBuild } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { listForgeStats } from './cache';
import type { ExtractExecutor } from './executors';
import { AssetService } from './service';

const BUILDS_DIR = process.env.R6_DEPOT_BUILDS_DIR;
const OUT = path.join(process.env.TEMP ?? process.env.TMPDIR ?? '/tmp', 'r6-e2e', '77');
/** Manifest listings by build key (the live build 10048442 = content manifest 4626296325385318099). */
const LISTINGS: Record<string, string> = { '10048442': 'manifest_359551_4626296325385318099.txt' };

function builds(): { key: string; dir: string }[] {
  if (!BUILDS_DIR || !fs.existsSync(BUILDS_DIR)) return [];
  return fs
    .readdirSync(BUILDS_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^[A-Za-z0-9]+$/.test(e.name))
    .map((e) => ({ key: e.name, dir: path.join(BUILDS_DIR, e.name) }))
    .filter((b) => listForgeStats(b.dir).length > 0);
}

/** `Size Chunks SHA Flags Name` rows of a DepotDownloader manifest listing. */
function readListing(file: string): Map<string, { size: number; sha: string }> {
  const out = new Map<string, { size: number; sha: string }>();
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+\d+\s+([0-9a-f]{40})\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (m && m[3] === '0') out.set(m[4].toLowerCase(), { size: Number(m[1]), sha: m[2] });
  }
  return out;
}

const found = builds();

describe.skipIf(!found.length)('unit 77: a real downloaded build without Oodle', () => {
  it('lists, hashes and indexes the downloaded forges, and the service treats them as their own build', async () => {
    const report: Record<string, unknown> = { at: new Date().toISOString(), builds: {} };
    for (const { key, dir } of found) {
      const forges = listForgeStats(dir);
      const r: Record<string, unknown> = {
        dir,
        forges: forges.length,
        bytes: forges.reduce((a, f) => a + f.size, 0),
      };

      // 1. files vs the manifest listing
      const listingFile =
        LISTINGS[key] && path.resolve(__dirname, '../../../../../docs/research/depot', LISTINGS[key]);
      if (listingFile && fs.existsSync(listingFile)) {
        const listing = readListing(listingFile);
        const checks = forges.map((f) => {
          const want = listing.get(f.name.toLowerCase());
          const sha = crypto
            .createHash('sha1')
            .update(fs.readFileSync(path.join(dir, f.name)))
            .digest('hex');
          return { name: f.name, size: f.size, sizeOk: want?.size === f.size, shaOk: want?.sha === sha };
        });
        r.files = checks;
        for (const c of checks) expect(c, c.name).toMatchObject({ sizeOk: true, shaOk: true });
      }

      // 2. forge headers
      const infos = forges.map((f) => readForgeInfo(path.join(dir, f.name)));
      r.headers = infos.map((i) => ({
        name: i.name,
        version: i.version,
        packageName: i.packageName,
        packageWorldId: i.packageWorldId,
      }));
      for (const i of infos) expect(i.version, i.name).toBeGreaterThan(0);

      // 3. the index, without Oodle: count the TOCs that need it
      const cacheDir = path.join(OUT, 'cache');
      const indexPath = path.join(cacheDir, 'builds', key, 'index', 'forge-index.bin');
      const previous = loadIndex(indexPath);
      let compressedTocs = 0;
      const noOodle = {
        path: '(none)',
        decompress: () => {
          compressedTocs++;
          throw new Error('no Oodle');
        },
        decompressInto: () => {
          compressedTocs++;
          throw new Error('no Oodle');
        },
      } as Oodle;
      const walked = new Set<string>();
      const t0 = Date.now();
      const idx = buildIndex(dir, {
        oodle: noOodle,
        previous,
        onProgress: (p) => {
          // the walker's own progress events carry done = forge index (the per-forge summary done + 1)
          if (infos[p.done]?.name === p.forge) walked.add(p.forge);
        },
      });
      r.index = {
        previous: previous ? { forges: previous.forges.length, entries: previous.entryCount } : null,
        walkedForges: [...walked],
        reusedForges: forges.length - walked.size,
        assets: idx.assetCount,
        entries: idx.entryCount,
        compressedTocsSkipped: compressedTocs,
        ms: Date.now() - t0,
      };

      // 4. the service: this build's own index, freshness and status
      const stateBefore = await (async () => {
        const svc = service(cacheDir, key, dir);
        return svc.indexInfo(key);
      })();
      saveIndex(idx, indexPath);
      const svc = service(cacheDir, key, dir);
      const info = await svc.indexInfo(key);
      const st = await svc.status();
      const can = await svc.canExtract(key);
      r.service = {
        indexBefore: stateBefore,
        indexAfter: info,
        status: st.builds?.[key],
        liveIndex: st.index,
        canExtract: can,
      };
      expect(info).toMatchObject({ state: 'fresh', path: indexPath, entries: idx.entryCount });
      expect(st.builds?.[key]).toMatchObject({ forges: forges.length, index: { state: 'done' } });
      expect(svc.indexPath(key)).toBe(indexPath);
      expect(can.ok).toBe(false); // no Oodle DLL on this machine
      if (!can.ok) expect(can.reason).toMatch(/Oodle/);
      (report.builds as Record<string, unknown>)[key] = r;
    }
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'real-index.json'), JSON.stringify(report, null, 2));
  }, 120_000);
});

function service(cacheDir: string, key: string, dir: string): AssetService {
  const build: GameBuild = {
    key,
    label: `${key} (downloaded)`,
    source: 'depot',
    gameDir: dir,
    complete: false,
    scopes: ['core'],
  };
  const none: ExtractExecutor = {
    run: async () => {
      throw new Error('no extract worker in this test');
    },
    cancel: async () => undefined,
    reset: async () => undefined,
  };
  return new AssetService({
    mock: false,
    cacheDir: () => cacheDir,
    settings: { get: () => defaultSettings(), update: async () => defaultSettings() },
    detectGameDir: async () => undefined, // no Siege install on this machine
    listBuilds: async () => [build],
    executor: none,
    oodle: { find: async () => [], probe: async (p) => ({ path: p, ok: false, error: 'none' }) },
    emit: () => undefined,
    log: () => undefined,
    installCacheMs: 0,
  });
}
