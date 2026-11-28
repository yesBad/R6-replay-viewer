/**
 * R6_REAL=1 (unit 36): every distinct spawn resource uid of the corpus — `DeviceTrack.assetUid` and misc
 * barricades — through the asset service's `ensureGadgets` with an in-process executor doing what the
 * extract worker does (openForge + buildGadgets). Reports the model rate per device kind, build times and
 * triangle counts to %TEMP%/r6-e2e/36/corpus-gadgets.json. Nothing is written to the game folder; the
 * fixture forge index is only hard-linked / copied into the scratch cache.
 */
import fs from 'node:fs';
import path from 'node:path';
import { assetCodeVersion, buildGadgets, type Forge, openForge } from '@r6/forge';
import { parseRoundCached } from '@r6/rec-parser';
import { defaultSettings, type GadgetAsset } from '@r6/shared';
import { corpus, corpusRounds, scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { ExtractExecutor } from './executors';
import { localOodleBackend } from './oodle';
import { AssetService } from './service';

function inProcessExecutor(): ExtractExecutor {
  let forge: Forge | undefined;
  return {
    run: async (job, env, onProgress) => {
      forge ??= await openForge({ gameDir: env.gameDir, indexPath: env.indexPath, oodlePath: env.oodlePath });
      if (job.req.kind !== 'gadgets') throw new Error(`unexpected ${job.req.kind} job`);
      const assets = await buildGadgets(
        {
          forge,
          cacheDir: env.cacheDir,
          jobId: job.jobId,
          kind: 'gadgets',
          key: job.req.key,
          force: job.req.force,
          textureTier: env.textureTier,
          progress: (p) => onProgress(p),
          log: (m) => console.log(`[36] ${m}`),
        },
        (job.req.key ?? '').split(','),
      );
      return { gadgets: assets.length };
    },
    cancel: async () => undefined,
    reset: async () => {
      forge?.close();
      forge = undefined;
    },
  };
}

const env = testEnv();

describe.runIf(env.real && env.hasOodle && env.hasForgeIndex)(
  'gadget models for the corpus (R6_REAL=1)',
  () => {
    it('resolves every distinct device / barricade spawn resource to a model', async () => {
      const out = scratchDir('36');
      const cacheDir = path.join(out, 'corpus-cache');
      const roundCache = path.join(out, 'roundcache');
      // uid → device kinds it appears as (+ counts)
      const uses = new Map<string, Map<string, number>>();
      let rounds = 0;
      let devices = 0;
      let withUid = 0;
      const note = (uid: string, kind: string) => {
        const m = uses.get(uid) ?? new Map<string, number>();
        m.set(kind, (m.get(kind) ?? 0) + 1);
        uses.set(uid, m);
      };
      const t0 = Date.now();
      for (const m of corpus(true))
        for (const file of corpusRounds(m)) {
          const r = await parseRoundCached(file, { cache: roundCache });
          rounds++;
          for (const d of r.devices) {
            devices++;
            const uid = (d as { assetUid?: string }).assetUid;
            if (!uid || uid === '0') continue;
            withUid++;
            note(uid, d.kind);
          }
          for (const o of r.misc) if (o.kind === 'barricade' && o.assetUid) note(o.assetUid, 'barricade');
        }
      const parseS = (Date.now() - t0) / 1000;
      expect(rounds).toBeGreaterThan(0);

      const svc = new AssetService({
        mock: false,
        cacheDir: () => cacheDir,
        settings: { get: () => defaultSettings(), update: async () => defaultSettings() },
        detectGameDir: async () => env.gameDir,
        executor: inProcessExecutor(),
        oodle: localOodleBackend(),
        emit: () => undefined,
        log: (m) => console.log(`[36] ${m}`),
        devIndexPath: env.forgeIndex,
        codeVersion: assetCodeVersion,
      });
      const uids = [...uses.keys()];
      const t1 = Date.now();
      const refs = await svc.ensureGadgets(uids);
      const buildS = (Date.now() - t1) / 1000;

      type Row = {
        uid: string;
        kinds: string;
        name: string;
        category: string;
        triangles?: number;
        ms?: number;
        error?: string;
      };
      const rows: Row[] = [];
      const perKind: Record<string, { uids: number; models: number; uses: number; usesWithModel: number }> =
        {};
      for (const uid of uids) {
        const ref = refs[uid];
        const dir = path.join(cacheDir, 'gadgets', uid);
        const a = ref
          ? (JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as GadgetAsset)
          : null;
        let ms: number | undefined;
        try {
          ms = (JSON.parse(fs.readFileSync(path.join(dir, 'build.json'), 'utf8')) as { ms: number }).ms;
        } catch {
          ms = undefined;
        }
        const kinds = uses.get(uid) ?? new Map();
        for (const [k, n] of kinds) {
          const s = perKind[k] ?? { uids: 0, models: 0, uses: 0, usesWithModel: 0 };
          perKind[k] = s;
          s.uids++;
          s.uses += n;
          if (a?.model) {
            s.models++;
            s.usesWithModel += n;
          }
        }
        rows.push({
          uid,
          kinds: [...kinds.entries()].map(([k, n]) => `${k}×${n}`).join(' '),
          name: a?.info.name ?? '-',
          category: a?.info.category ?? '-',
          triangles: a?.model?.triangles,
          ms,
          error: a ? a.error : 'no manifest',
        });
      }
      const tris = rows.flatMap((r) => (r.triangles ? [r.triangles] : [])).sort((a, b) => a - b);
      const times = rows.flatMap((r) => (r.ms !== undefined ? [r.ms] : [])).sort((a, b) => a - b);
      const q = (xs: number[], f: number) => xs[Math.min(xs.length - 1, Math.floor(xs.length * f))] ?? 0;
      const summary = {
        rounds,
        devices,
        devicesWithUid: withUid,
        distinctUids: uids.length,
        withModel: tris.length,
        parseSeconds: parseS,
        buildSeconds: buildS,
        triangles: { min: tris[0], median: q(tris, 0.5), p90: q(tris, 0.9), max: tris.at(-1) },
        buildMs: {
          median: q(times, 0.5),
          p90: q(times, 0.9),
          max: times.at(-1),
          total: times.reduce((s, x) => s + x, 0),
        },
        perKind,
        named: rows.filter((r) => r.name && !/^(Gadget|Device|Projectile)\b/.test(r.name)).length,
        failures: rows.filter((r) => !r.triangles),
      };
      fs.writeFileSync(path.join(out, 'corpus-gadgets.json'), JSON.stringify({ summary, rows }, null, 1));
      console.log(`[36] ${JSON.stringify(summary, null, 1)}`);
      for (const r of rows.sort((a, b) => a.kinds.localeCompare(b.kinds)))
        console.log(
          `[36] ${r.uid.padEnd(13)} ${r.kinds.padEnd(28)} ${r.name.padEnd(28)} ${r.category.padEnd(13)} ${r.triangles ?? '-'}t ${r.ms ?? '-'} ms ${r.error ?? ''}`,
        );

      expect(tris.length / uids.length).toBeGreaterThan(0.95);
      for (const k of ['drone', 'barricade']) if (perKind[k]) expect(perKind[k].models).toBe(perKind[k].uids);
      // second call is served from the cache
      const t2 = Date.now();
      await svc.ensureGadgets(uids);
      expect(Date.now() - t2).toBeLessThan(5000);
      await svc.dispose();
    }, 1_800_000);
  },
);
