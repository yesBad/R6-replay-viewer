/** Real-install checks (R6_REAL=1): sound.md §7 index targets. Reads the game folder, writes only to %TEMP%. */
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaIndexEntry } from '../../contracts';
import { type Forge, openForge } from '../../core/forge';
import {
  buildMediaIndex,
  type MediaIndexWithMeta,
  mediaLookup,
  type PrefetchHead,
  readMediaBytes,
} from './index';
import { parseMediaHeader } from './riff';

const env = testEnv();
const run = env.real && env.hasOodle && env.hasForgeIndex;

describe.runIf(run)('media index (real install)', () => {
  let forge: Forge;
  let idx: MediaIndexWithMeta;
  const heads: [PrefetchHead, MediaIndexEntry | undefined][] = [];
  const cachePath = path.join(scratchDir('14'), 'media-index.real-test.bin');

  beforeAll(async () => {
    forge = await openForge({ gameDir: env.gameDir, indexPath: env.forgeIndex, oodlePath: env.oodleDll });
    idx = (await buildMediaIndex(forge, {
      cachePath,
      force: true,
      onPrefetchHead: (h, e) => heads.push([h, e]),
    })) as MediaIndexWithMeta;
  }, 300_000);

  afterAll(() => forge?.close());

  it('matches the research counts', () => {
    expect(idx.stats.banks).toBe(654);
    expect(idx.stats.inMemory).toBe(55501);
    expect(idx.stats.riff).toBe(47847);
    expect(idx.stats.streamedTotal).toBeGreaterThan(46000);
    expect(idx.stats.streamedResolved).toBe(idx.stats.streamedTotal);
    const x = idx.extra ?? {};
    expect(x.bankAssets).toBe(826);
    expect(x.mediaAssets).toBe(56399);
    expect((x.inMemorySourcesResolved ?? 0) / (x.inMemorySources ?? 1)).toBeGreaterThanOrEqual(0.99);
    expect(new Set(idx.media.map((e) => e.id)).size).toBe(idx.media.length);
    // cold build target (sound.md §7)
    expect(idx.timings?.total ?? 0).toBeLessThan(10_000);
  });

  it('loads warm from the persistent cache in < 1 s', async () => {
    const t0 = performance.now();
    const warm = (await buildMediaIndex(forge, { cachePath })) as MediaIndexWithMeta;
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(warm.timings?.load).toBeDefined();
    expect(warm.media.length).toBe(idx.media.length);
    expect(warm.stats).toEqual(idx.stats);
  });

  it('reads media bytes whose headers match the entries', () => {
    const groups = new Map<string, MediaIndexEntry[]>();
    for (const e of idx.media) {
      const k = `${e.kind}/${e.source}`;
      const l = groups.get(k) ?? [];
      if (l.length < 25) l.push(e);
      groups.set(k, l);
    }
    expect([...groups.keys()].sort()).toEqual(
      expect.arrayContaining([
        'pcm/inmemory',
        'plug/inmemory',
        'vorbis/inmemory',
        'vorbis/prefetch',
        'vorbis/stream',
      ]),
    );
    for (const l of groups.values())
      for (const e of l) {
        const b = readMediaBytes(forge, e);
        expect(b, `media ${e.id}`).toBeDefined();
        const info = parseMediaHeader(b as Uint8Array);
        expect(typeof info, `media ${e.id}`).toBe('object');
        if (typeof info !== 'object') continue;
        expect(info.kind).toBe(e.kind);
        expect(info.channels).toBe(e.channels);
        expect(info.hash32).toBe(e.hash32);
        expect(info.size).toBe(e.length);
      }
  });

  it('resolves every prefetch head to its full soundmedia file by hash32 (unit 15: 1,878 heads)', () => {
    const x = idx.extra ?? {};
    // 1,853 unique ids on the build unit 15 measured (1,851 on Y11S3.3, 531256703915714247); every head resolves
    expect(heads.length).toBeGreaterThan(1800);
    expect(x.prefetchHeads).toBe(heads.length);
    expect((x.prefetchLinked ?? 0) + (x.prefetchHeadsByHash ?? 0)).toBe(heads.length);
    expect(x.prefetchSizeMismatch).toBe(0);
    expect(x.prefetchHashMismatch).toBe(0);
    // 7 heads whose sourceIDs no current bank references, resolved by their own hash32
    expect(x.prefetchHeadsByHash).toBeLessThan(100); // 7 on the measured build, 33 on Y11S3.3
    expect(x.prefetchHeadsUnresolved).toBe(0);
    for (const e of idx.media) if (e.source === 'prefetch') expect(e.resourceUid, `media ${e.id}`).toBe('0');
    for (const [h, e] of heads) {
      expect(e, `head ${h.id}`).toBeDefined();
      expect(e).toMatchObject({
        id: h.id,
        source: 'prefetch',
        resourceUid: '0',
        length: h.size,
        hash32: h.hash32,
      });
    }
    // the head is byte-for-byte the start of the full file (every 10th head)
    for (let i = 0; i < heads.length; i += 10) {
      const [h, e] = heads[i] as [PrefetchHead, MediaIndexEntry];
      const head = readMediaBytes(forge, {
        ...e,
        forge: h.forge,
        resourceUid: h.resourceUid,
        offset: h.offset,
        length: h.length,
      });
      const full = readMediaBytes(forge, { ...e, length: h.length });
      expect(head, `head ${h.id}`).toBeDefined();
      expect(full, `head ${h.id}`).toBeDefined();
      expect(Buffer.from(head as Uint8Array).equals(full as Uint8Array), `head ${h.id}`).toBe(true);
    }
  });

  it('indexes the AK-12 NPC gunfire PLUG (sound.md §2.3)', () => {
    const { byId } = mediaLookup(idx);
    const ak = byId.get(0x2b14f8df);
    expect(ak).toMatchObject({ kind: 'plug', channels: 1, rate: 48000, samples: 189067, source: 'inmemory' });
  });
});
