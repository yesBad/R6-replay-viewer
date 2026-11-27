import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { archiveMatchFolder, assertSafeArchiveRoot, isArchiveComplete, PARTIAL_SUFFIX } from './archive';
import { readMatchFolder } from './folders';
import { makeMatch } from './testkit';

let root: string;
const snapshot = (dir: string) =>
  fs
    .readdirSync(dir)
    .sort()
    .map((f) => {
      const p = path.join(dir, f);
      const st = fs.statSync(p);
      return `${f}:${st.size}:${Math.floor(st.mtimeMs)}:${createHash('sha1').update(fs.readFileSync(p)).digest('hex')}`;
    });

beforeAll(() => {
  root = scratchDir(`18/archive-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('archive copy', () => {
  it('copies every .rec, preserves mtimes and never touches the source', async () => {
    const game = path.join(root, 'game', 'MatchReplay');
    const src = makeMatch(game, 'Match-2026-01-01_10-00-00-1', 3);
    fs.writeFileSync(path.join(src, 'notes.txt'), 'ignored');
    const before = snapshot(src);
    const arch = path.join(root, 'archive');
    const r = await archiveMatchFolder(src, arch, { forbidden: [path.join(root, 'game')] });
    expect(r.copied).toHaveLength(3);
    expect(r.dest).toBe(path.join(arch, 'Match-2026-01-01_10-00-00-1'));
    expect(snapshot(src)).toEqual(before); // source untouched
    const copied = snapshot(r.dest);
    expect(copied).toEqual(before.filter((x) => x.includes('.rec')));
    expect(fs.readdirSync(r.dest).some((f) => f.endsWith(PARTIAL_SUFFIX))).toBe(false);
    const a = await readMatchFolder(src);
    const b = await readMatchFolder(r.dest);
    expect(a && isArchiveComplete(a, b)).toBe(true);
    expect(a?.sig).toBe(b?.sig); // same size + mtime → same cache key
  });

  it('is incremental: only new rounds are copied on a later pass', async () => {
    const game = path.join(root, 'game2');
    const src = makeMatch(game, 'Match-2026-01-02_10-00-00-1', 2);
    const arch = path.join(root, 'archive2');
    expect((await archiveMatchFolder(src, arch)).copied).toHaveLength(2);
    const r2 = await archiveMatchFolder(src, arch);
    expect(r2.copied).toEqual([]);
    expect(r2.skipped).toHaveLength(2);
    makeMatch(game, 'Match-2026-01-02_10-00-00-1', 3); // R03 appears (R01/R02 rewritten identically)
    const r3 = await archiveMatchFolder(src, arch);
    expect(r3.copied).toEqual(['Match-2026-01-02_10-00-00-1-R03.rec']);
    const a = await readMatchFolder(src);
    const partial = { ...(a as NonNullable<typeof a>), files: (a?.files ?? []).slice(0, 2) };
    expect(isArchiveComplete(a as NonNullable<typeof a>, partial)).toBe(false);
    expect(isArchiveComplete(a as NonNullable<typeof a>, undefined)).toBe(false);
  });

  it('leaves files that are still being written for later', async () => {
    const src = makeMatch(path.join(root, 'game3'), 'Match-2026-01-03_10-00-00-1', 2);
    const fresh = path.join(src, 'Match-2026-01-03_10-00-00-1-R02.rec');
    const now = Date.now();
    fs.utimesSync(fresh, now / 1000, now / 1000);
    const r = await archiveMatchFolder(src, path.join(root, 'archive3'), { minAgeMs: 60_000, now });
    expect(r.copied).toEqual(['Match-2026-01-03_10-00-00-1-R01.rec']);
    expect(r.pending).toEqual(['Match-2026-01-03_10-00-00-1-R02.rec']);
  });

  it('refuses archive roots inside the game install or the source', async () => {
    const gameDir = path.join(root, 'gameX');
    const src = makeMatch(path.join(gameDir, 'MatchReplay'), 'Match-2026-01-04_10-00-00-1', 1);
    await expect(
      archiveMatchFolder(src, path.join(gameDir, 'backup'), { forbidden: [gameDir] }),
    ).rejects.toThrow(/must not be inside/);
    await expect(archiveMatchFolder(src, path.join(src, 'sub'))).rejects.toThrow(/must not be inside/);
    expect(() => assertSafeArchiveRoot(gameDir.toUpperCase(), [gameDir])).toThrow();
    expect(() => assertSafeArchiveRoot(path.join(root, 'elsewhere'), [gameDir, undefined])).not.toThrow();
    expect(fs.existsSync(path.join(gameDir, 'backup'))).toBe(false);
  });

  it('is a no-op for a folder already in the archive', async () => {
    const arch = path.join(root, 'archive5');
    const src = makeMatch(arch, 'Match-2026-01-05_10-00-00-1', 1);
    const r = await archiveMatchFolder(src, arch);
    expect(r.copied).toEqual([]);
    expect(r.dest).toBe(src);
  });
});
