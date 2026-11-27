/** Real-install checks (R6_REAL=1): sound.md §7 index targets. Reads the game folder, writes only to %TEMP%. */
import path from 'node:path';
import { scratchDir, testEnv } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MediaIndexEntry } from '../../contracts';
import { type Forge, openForge } from '../../core/forge';
import { buildMediaIndex, type MediaIndexWithMeta, mediaLookup, readMediaBytes } from './index';
import { parseMediaHeader } from './riff';

const env = testEnv();
const run = env.real && env.hasOodle && env.hasForgeIndex;

describe.runIf(run)('media index (real install)', () => {
  let forge: Forge;
  let idx: MediaIndexWithMeta;
  const cachePath = path.join(scratchDir('14'), 'media-index.real-test.bin');

  beforeAll(async () => {
    forge = await openForge({ gameDir: env.gameDir, indexPath: env.forgeIndex, oodlePath: env.oodleDll });
    idx = (await buildMediaIndex(forge, { cachePath, force: true })) as MediaIndexWithMeta;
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

  it('indexes the AK-12 NPC gunfire PLUG (sound.md §2.3)', () => {
    const { byId } = mediaLookup(idx);
    const ak = byId.get(0x2b14f8df);
    expect(ak).toMatchObject({ kind: 'plug', channels: 1, rate: 48000, samples: 189067, source: 'inmemory' });
  });
});
