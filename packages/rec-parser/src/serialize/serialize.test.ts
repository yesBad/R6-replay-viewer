import fs from 'node:fs';
import path from 'node:path';
import * as v8 from 'node:v8';
import { createMockRound } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { createRoundCache } from './cache';
import {
  decodeRound,
  encodeRound,
  ROUND_CACHE_VERSION,
  readRoundCacheMeta,
  roundCacheMetaBytes,
} from './codec';

describe('round codec', () => {
  it('round-trips the mock round exactly (typed array kinds, shared columns, non-finite numbers)', () => {
    const r = createMockRound(3);
    r.misc = [
      {
        kind: 'x',
        t: 1,
        data: { nan: Number.NaN, inf: Number.POSITIVE_INFINITY, ninf: Number.NEGATIVE_INFINITY },
      },
    ];
    const bytes = encodeRound(r, { srcSize: 123, srcMtimeMs: 456.5 });
    const back = decodeRound(bytes);
    expect(back).toEqual(r);
    expect(back.tracks[0].pos).toBeInstanceOf(Float32Array);
    expect(back.tracks[0].view?.stance).toBeInstanceOf(Uint8Array);
    expect(back.weapons[0].magazine).toBeInstanceOf(Int16Array);
    expect(back.tracks[0].bodyT).toBe(back.tracks[0].t); // shared once
    expect(back.tracks[0].view?.t).toBe(back.tracks[0].t);
    expect(back.tracks[1].pos.buffer.byteLength).toBe(back.tracks[1].pos.byteLength); // own buffer
    expect(Number.isNaN(back.misc[0].data?.nan as number)).toBe(true);
    expect(back.misc[0].data?.ninf).toBe(Number.NEGATIVE_INFINITY);
    expect(structuredClone(back).tracks[2].pos).toEqual(r.tracks[2].pos);
  });

  it('stores typed array views compactly', () => {
    const r = createMockRound(1);
    const big = new Float32Array(1_000_000);
    r.tracks[0].pos = big.subarray(0, r.tracks[0].pos.length);
    const bytes = encodeRound(r);
    expect(bytes.length).toBeLessThan(big.byteLength);
  });

  it('meta block, magic and version checks', () => {
    const bytes = encodeRound(createMockRound(1), {
      file: 'x.rec',
      srcSize: 10,
      srcMtimeMs: 20,
      parserId: 'p',
    });
    expect(readRoundCacheMeta(bytes)).toMatchObject({
      version: ROUND_CACHE_VERSION,
      srcSize: 10,
      srcMtimeMs: 20,
      parserId: 'p',
    });
    expect(roundCacheMetaBytes(bytes.subarray(0, 24))).toBeGreaterThan(24);
    const bad = bytes.slice();
    bad[0] = 0x58;
    expect(() => decodeRound(bad)).toThrow(/bad magic/);
    const old = bytes.slice();
    new DataView(old.buffer).setUint32(4, ROUND_CACHE_VERSION - 1, true);
    expect(() => decodeRound(old)).toThrow(/version/);
    expect(() => decodeRound(bytes.subarray(0, bytes.length - 100))).toThrow(/truncated/);
    expect(() => decodeRound(new Uint8Array(3))).toThrow(/too short/);
  });

  it('rejects the scaffold v1 (node:v8) format', () => {
    const body = v8.serialize(createMockRound(1));
    const v1 = new Uint8Array(8 + body.length);
    v1.set([0x52, 0x36, 0x52, 0x44], 0);
    new DataView(v1.buffer).setUint32(4, 1, true);
    v1.set(body, 8);
    expect(() => decodeRound(v1)).toThrow(/version 1/);
  });
});

describe('round cache', () => {
  const dir = scratchDir('05-cache-test');
  const src = path.join(dir, 'Match-2026-01-01_12-00-00-0000-R05.rec');
  const cacheDir = path.join(dir, 'cache');
  const reset = () => {
    fs.rmSync(cacheDir, { recursive: true, force: true });
    fs.writeFileSync(src, Buffer.alloc(1000, 1));
    fs.utimesSync(src, new Date(1_700_000_000_000), new Date(1_700_000_000_000));
  };

  it('hit after put; invalidated by mtime, size, parser id, corruption', async () => {
    reset();
    const cache = createRoundCache(cacheDir);
    const round = createMockRound(1);
    expect(await cache.get(src)).toBeUndefined();
    const p = await cache.put(src, round);
    expect(p.startsWith(cacheDir)).toBe(true);
    expect(path.basename(p)).toMatch(/^Match-2026-01-01_12-00-00-0000-R05-[0-9a-f]{12}\.r6rd$/);
    expect(await cache.get(src)).toEqual(round);
    expect(cache.stats.hits).toBe(1);

    // mtime change → stale (and the entry is deleted)
    fs.utimesSync(src, new Date(1_700_000_100_000), new Date(1_700_000_100_000));
    expect(await cache.get(src)).toBeUndefined();
    expect(fs.existsSync(p)).toBe(false);

    // size change → stale
    await cache.put(src, round);
    fs.appendFileSync(src, 'x');
    fs.utimesSync(src, new Date(1_700_000_100_000), new Date(1_700_000_100_000));
    expect(await cache.get(src)).toBeUndefined();

    // another parser build → stale
    await cache.put(src, round);
    expect(await createRoundCache(cacheDir, { parserId: 'other' }).get(src)).toBeUndefined();

    // corrupted file → stale, no throw
    await cache.put(src, round);
    fs.writeFileSync(p, 'garbage');
    expect(await cache.get(src)).toBeUndefined();
    expect(cache.stats.stale).toBeGreaterThanOrEqual(2);

    // missing source → miss
    expect(await cache.get(path.join(dir, 'missing.rec'))).toBeUndefined();
  });

  it('prune keeps the newest entries within the budget', async () => {
    reset();
    const cache = createRoundCache(cacheDir);
    const other = path.join(dir, 'other.rec');
    fs.writeFileSync(other, 'y');
    const a = await cache.put(src, createMockRound(1));
    const b = await cache.put(other, createMockRound(2));
    fs.utimesSync(a, new Date(1_600_000_000_000), new Date(1_600_000_000_000));
    const freed = await cache.prune(fs.statSync(b).size);
    expect(freed).toBeGreaterThan(0);
    expect(fs.existsSync(a)).toBe(false);
    expect(fs.existsSync(b)).toBe(true);
    await cache.invalidate(other);
    expect(fs.existsSync(b)).toBe(false);
  });
});
