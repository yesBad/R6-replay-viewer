/** Unit 97: the round cache decode the parse worker runs (`decodeRoundFile`), and what it may transfer. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decodeRound, encodeRound } from '@r6/rec-parser';
import { createMockRound } from '@r6/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { decodeRoundFile } from './decodeFile';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r6-decodefile-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

function typedArrays(v: unknown, out: ArrayBufferView[] = [], seen = new Set<unknown>()): ArrayBufferView[] {
  if (!v || typeof v !== 'object' || seen.has(v)) return out;
  seen.add(v);
  if (ArrayBuffer.isView(v)) {
    out.push(v);
    return out;
  }
  for (const x of Array.isArray(v) ? v : Object.values(v)) typedArrays(x, out, seen);
  return out;
}

describe('decodeRoundFile', () => {
  const bytes = encodeRound(createMockRound(2));
  const file = path.join(dir, 'r.r6rd');
  fs.writeFileSync(file, bytes);

  it('decodes the same round as decodeRound, listing its buffers for transfer', async () => {
    const t = await decodeRoundFile(file);
    expect(t.value).toEqual(decodeRound(bytes));
    const arrays = typedArrays(t.value).filter((a) => a.byteLength > 0);
    expect(arrays.length).toBeGreaterThan(10);
    expect(new Set(t.list).size).toBe(t.list.length);
    for (const a of arrays) expect(t.list).toContain(a.buffer);
  });

  it('every listed buffer belongs to the round alone (never the file bytes), so a transfer moves only it', async () => {
    const t = await decodeRoundFile(file);
    const arrays = typedArrays(t.value).filter((a) => a.byteLength > 0);
    const used = new Map<ArrayBufferLike, number>();
    for (const a of arrays) used.set(a.buffer, (used.get(a.buffer) ?? 0) + a.byteLength);
    for (const b of t.list) expect(used.get(b)).toBe(b.byteLength);
    // the transfer itself: buffers detach on this side, the copy keeps the data
    const expected = decodeRound(bytes);
    const moved = structuredClone(t.value, { transfer: t.list });
    expect(moved).toEqual(expected);
    expect(t.list.every((b) => b.byteLength === 0)).toBe(true);
  });

  it('rejects a missing or corrupt file (the round cache then parses the .rec)', async () => {
    await expect(decodeRoundFile(path.join(dir, 'missing.r6rd'))).rejects.toThrow();
    const bad = path.join(dir, 'bad.r6rd');
    fs.writeFileSync(bad, bytes.subarray(0, 40));
    await expect(decodeRoundFile(bad)).rejects.toThrow();
  });
});
