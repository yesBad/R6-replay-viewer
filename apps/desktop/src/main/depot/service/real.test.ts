/**
 * Real DepotDownloader through the service pipeline (unit 75). Opt-in: R6_REAL=1 with R6_DEPOT_TOOL (an exe with a
 * remembered login) and R6_DEPOT_USERNAME. Downloads ~43 MB of the live build (code 10048442): a few small
 * `datapc64_dmtx*` forges + `streaminginstall.ini` (core), then `datapc64_dmtx_bnk_textures0.forge` (41 MB, a
 * stand-in "map" scope), then cancels a 114 MB file mid-way. Units 72 / 74 are stubs in this branch, so the run
 * uses the minimal runner and listing parser from ./testing.ts; selection is by name here (unit 74 owns the real one).
 * Summary (username-free): %TEMP%/r6-e2e/75/real-run.json.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DepotListing, DepotSelectOptions } from '@r6/forge';
import { buildForCode, buildForManifest, manifestsForCode } from '@r6/game-data';
import { type DepotJob, defaultSettings, type Settings } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { applySettingsPatch } from '../../settings/store';
import { BUILD_META, type BuildMeta } from '../store';
import { DepotService } from '.';
import { listingText, parseListingText, spawnDepot } from './testing';

const TOOL = process.env.R6_DEPOT_TOOL;
const USER = process.env.R6_DEPOT_USERNAME;
const RUN = process.env.R6_REAL === '1' && !!TOOL && !!USER && fs.existsSync(TOOL);
const OUT = path.join(os.tmpdir(), 'r6-e2e', '75');
const BUILDS = process.env.R6_DEPOT_BUILDS_DIR || path.join(OUT, 'builds');
const CODE = 10048442;

const CORE = new Set([
  'streaminginstall.ini',
  'datapc64_dmtx.depgraphbin',
  'datapc64_dmtx.forge',
  'datapc64_dmtx_bnk_mesh.forge',
  'datapc64_dmtx_bnk_textures3.forge',
  'datapc64_dmtx_playgo.forge',
]);
const MAP = new Set(['datapc64_dmtx_bnk_textures0.forge']);
const ALL = new Set(['datapc64_dmtx_bnk_textures1.forge']);

function select(listing: DepotListing, o: DepotSelectOptions) {
  const pick = o.scope === 'core' ? CORE : o.scope === 'map' ? MAP : ALL;
  const files = listing.files.filter((f) => pick.has(f.path.toLowerCase()));
  return { files, bytes: files.reduce((s, f) => s + f.size, 0) };
}

describe.skipIf(!RUN)('real DepotDownloader (R6_REAL=1, R6_DEPOT_TOOL, R6_DEPOT_USERNAME)', () => {
  it('manifest-only → filelist → download → verify → .r6-build.json; extend; cancel', {
    timeout: 900_000,
  }, async () => {
    fs.mkdirSync(OUT, { recursive: true });
    let settings: Settings = defaultSettings();
    const progress: DepotJob[] = [];
    const logs: string[] = [];
    const service = new DepotService({
      userData: path.join(OUT, 'userData'),
      mock: false,
      tool: { ensureTool: async (o) => o.override ?? (TOOL as string), runDepot: spawnDepot },
      listing: { parse: parseListingText, select, toFilelist: (f) => `${f.map((x) => x.path).join('\n')}\n` },
      catalog: {
        manifestsForCode,
        seasonForCode: (c) => buildForCode(c)?.season,
        codeForManifest: (d, m) => buildForManifest(d, m)?.code,
      },
      settings: {
        get: () => settings,
        update: async (p) => {
          settings = applySettingsPatch(settings, p);
          return settings;
        },
      },
      env: { toolPath: TOOL, buildsDir: BUILDS, username: USER, loginId: 75 },
      liveInstall: async () => undefined,
      emitStatus: () => {},
      emitProgress: (j) => progress.push(j),
      emitQr: () => {
        throw new Error('a QR login must never start here');
      },
      log: (m) => logs.push(m),
      tempRoot: path.join(OUT, 'tmp'),
    });
    await service.refresh();
    if (service.build(String(CODE))) await service.deleteBuild(String(CODE));
    expect(service.status().login.state).toBe('remembered');
    expect(service.status().tool.state).toBe('ready');

    const t0 = Date.now();
    const core = await service.waitFor((await service.download({ code: CODE, scope: 'core' })).jobId);
    const tCore = Date.now() - t0;
    expect(core.state, core.error).toBe('done');
    expect(core.filesTotal).toBe(CORE.size);
    expect(core.filesDone).toBe(CORE.size);

    const t1 = Date.now();
    const map = await service.waitFor(
      (await service.download({ buildKey: String(CODE), scope: 'map', worldId: '1' })).jobId,
    );
    const tMap = Date.now() - t1;
    expect(map.state, map.error).toBe('done');

    // cancel a 114 MB download once it is under way
    const { jobId } = await service.download({ buildKey: String(CODE), scope: 'all' });
    const t2 = Date.now();
    let since = 0;
    while (Date.now() - t2 < 120_000) {
      const j = service.status().jobs.find((x) => x.jobId === jobId);
      if (j?.state === 'downloading') since ||= Date.now();
      if (since && (j?.bytesDone || Date.now() - since > 1500)) break;
      if (j && (j.state === 'done' || j.state === 'error')) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    service.cancel(jobId);
    const cancelled = await service.waitFor(jobId);
    const tCancel = Date.now() - t2;

    const dir = path.join(BUILDS, String(CODE));
    const meta = JSON.parse(fs.readFileSync(path.join(dir, BUILD_META), 'utf8')) as BuildMeta;
    const build = service.build(String(CODE));
    const summary = {
      code: CODE,
      manifests: meta.manifests,
      listingFiles: Object.fromEntries(Object.entries(meta.listings).map(([d, l]) => [d, l.files.length])),
      files: meta.files.map((f) => ({ path: f.path, size: f.size, verified: f.verified })),
      scopes: meta.scopes,
      bytes: meta.bytes,
      build,
      jobs: {
        core: { state: core.state, files: core.filesTotal, bytes: core.bytesTotal, ms: tCore },
        map: { state: map.state, files: map.filesTotal, bytes: map.bytesTotal, ms: tMap },
        cancel: {
          state: cancelled.state,
          bytesDone: cancelled.bytesDone,
          bytesTotal: cancelled.bytesTotal,
          ms: tCancel,
        },
      },
      progressEvents: progress.length,
      maxEventsPerSecond: maxRate(progress),
      runs: logs.filter((l) => l.startsWith('run DepotDownloader')),
    };
    const text = JSON.stringify(summary, null, 1);
    expect(text).not.toContain(USER as string);
    fs.writeFileSync(path.join(OUT, 'real-run.json'), text);
    // the listings the service cached, in DepotDownloader's format, for the report (no username in them)
    for (const [d, l] of Object.entries(meta.listings))
      fs.writeFileSync(
        path.join(OUT, `cached_${d}_${l.manifestId}.txt`),
        listingText(d, String(l.manifestId), l.files),
      );

    expect(meta.manifests).toEqual(manifestsForCode(CODE));
    expect(meta.listings['359551'].files.length).toBe(483);
    expect(meta.scopes).toEqual(['core', 'map:1']);
    expect(meta.files.every((f) => f.verified === 'sha')).toBe(true);
    expect(meta.bytes).toBe(1858 + 655360 + 393216 + 327680 + 32768 + 40239 + 40960000);
    expect(cancelled.state).toBe('cancelled');
    expect(maxRate(progress)).toBeLessThanOrEqual(16);
    expect(logs.join('\n')).not.toContain(USER as string);
  });
});

/** Most progress events of one job within any 1 s window. */
function maxRate(events: DepotJob[]): number {
  let best = 0;
  const byJob = new Map<string, number[]>();
  for (const e of events) byJob.set(e.jobId, [...(byJob.get(e.jobId) ?? []), e.updatedAt]);
  for (const ts of byJob.values())
    for (let i = 0, j = 0; i < ts.length; i++) {
      while (ts[i] - ts[j] > 1000) j++;
      best = Math.max(best, i - j + 1);
    }
  return best;
}
