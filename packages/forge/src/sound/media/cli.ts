/**
 * `cli sound-index [--out <dir>] [--force] [--sample <n>]` — OWNER: unit 14.
 * Builds the media index (or loads `<out>/media-index.bin` when the sound forges are unchanged), prints
 * counts vs. sound.md §7 and writes `<out>/summary.json` (counts/timings only). `--sample n` also
 * writes n raw blobs per kind to `<out>/samples/` (local scratch only — never commit them).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { MediaIndexEntry } from '../../contracts';
import { type CliContext, takeFlag, takeOpt } from '../../core/cliUtil';
import { buildMediaIndex, type MediaIndexWithMeta, readMediaBytes } from './index';

/** sound.md §7 targets. */
const EXPECT = { banks: 654, inMemory: 55501, riff: 47847 };

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const force = takeFlag(args, '--force');
  const sample = Number(takeOpt(args, '--sample') ?? 0);
  const out = ctx.out('14');
  const cachePath = path.join(out, 'media-index.bin');
  const forge = await ctx.forge();
  process.stderr.write('\n');
  const t0 = performance.now();
  const idx = (await buildMediaIndex(forge, {
    cachePath,
    force,
    onProgress: (p) =>
      process.stderr.write(`\r${p.phase} ${p.done}/${p.total} ${(p.forge ?? '').padEnd(56).slice(0, 56)}`),
  })) as MediaIndexWithMeta;
  const first = Math.round(performance.now() - t0);
  const t1 = performance.now();
  const warm = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
  const warmMs = Math.round(performance.now() - t1);
  process.stderr.write('\n');

  const s = idx.stats;
  const ok = (v: number, want: number) => (v === want ? 'ok' : `MISMATCH (want ${want})`);
  console.log(`banks           ${s.banks}  ${ok(s.banks, EXPECT.banks)}`);
  console.log(`in-memory media ${s.inMemory}  ${ok(s.inMemory, EXPECT.inMemory)}`);
  console.log(`soundmedia RIFF ${s.riff}  ${ok(s.riff, EXPECT.riff)}`);
  const pct = s.streamedTotal ? ((100 * s.streamedResolved) / s.streamedTotal).toFixed(2) : '–';
  console.log(`streamed/prefetch sources resolved ${s.streamedResolved}/${s.streamedTotal} (${pct} %)`);
  const x = idx.extra ?? {};
  console.log(
    `  stream ${x.streamResolved}/${x.streamTotal}, prefetch ${x.prefetchResolved}/${x.prefetchTotal} (${x.musicTrackStreamed} from MusicTracks), via in-memory ${x.streamResolvedInMemory}`,
  );
  console.log(
    `in-memory sources resolved ${x.inMemorySourcesResolved}/${x.inMemorySources} (${x.inMemorySources ? ((100 * (x.inMemorySourcesResolved ?? 0)) / x.inMemorySources).toFixed(2) : '–'} %, ${x.inMemorySourcesByHash} by hash)`,
  );
  console.log(
    `assets: ${x.bankAssets} bank, ${x.mediaAssets} media (${x.prefetchHeads} prefetch heads, ${x.rejectedMedia} rejected); RIFF unique ${x.riffUnique}, unreferenced ${x.unreferencedRiffs}`,
  );
  console.log(
    `prefetch heads ${x.prefetchHeads}: linked by cacheID ${x.prefetchLinked} (size mismatch ${x.prefetchSizeMismatch}, hash mismatch ${x.prefetchHashMismatch}), by own hash32 ${x.prefetchHeadsByHash}, unresolved ${x.prefetchHeadsUnresolved}`,
  );
  console.log(
    `entries ${idx.media.length}: vorbis ${x.kind_vorbis ?? 0}, pcm ${x.kind_pcm ?? 0}, plug ${x.kind_plug ?? 0}`,
  );
  console.log(
    `time: ${first} ms (${idx.timings?.load !== undefined ? 'cache' : `cold build: banks ${idx.timings?.banks} ms, soundmedia ${idx.timings?.soundmedia} ms, link ${idx.timings?.link} ms`}), warm load ${warmMs} ms`,
  );
  if (warm.media.length !== idx.media.length) {
    console.error('warm cache mismatch');
    return 1;
  }

  if (sample > 0) {
    const dir = path.join(out, 'samples');
    fs.mkdirSync(dir, { recursive: true });
    const picks = new Map<string, MediaIndexEntry[]>();
    for (const e of idx.media) {
      const k = `${e.kind}-${e.source}`;
      const l = picks.get(k) ?? [];
      if (l.length < sample && (e.samples ?? 1) > 0) {
        l.push(e);
        picks.set(k, l);
      }
    }
    for (const [k, l] of picks)
      for (const e of l) {
        const b = readMediaBytes(forge, e);
        if (b) fs.writeFileSync(path.join(dir, `${k}-${e.id}.${e.kind === 'plug' ? 'plug' : 'wem'}`), b);
      }
    console.log(`samples → ${dir}`);
  }

  fs.writeFileSync(
    path.join(out, 'summary.json'),
    JSON.stringify(
      {
        stats: idx.stats,
        extra: idx.extra,
        timings: { ...idx.timings, first, warm: warmMs },
        entries: idx.media.length,
      },
      null,
      2,
    ),
  );
  console.log(`index → ${cachePath}`);
  const good =
    s.banks === EXPECT.banks &&
    s.inMemory === EXPECT.inMemory &&
    s.riff === EXPECT.riff &&
    s.streamedResolved === s.streamedTotal;
  return good ? 0 : 1;
}
