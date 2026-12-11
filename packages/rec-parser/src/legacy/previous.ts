/**
 * The score before a round whose header has no `startingteamscore` (before Y9S4; unit 142): 0–0 for round 0,
 * else the `teamscore0/1` of the previous round's file in the same match folder, when that file is the round
 * before (its `roundnumber` is one less). Only the previous file's first MiB is read.
 */
import { readLegacyHeader } from './index';
import type { Scores } from './outcome';

const HEAD_BYTES = 1 << 20;

const kvNum = (kv: readonly [string, string][], key: string) => {
  const v = kv.find(([k]) => k === key)?.[1];
  const n = v === undefined || v === '' ? Number.NaN : Number(v);
  return Number.isFinite(n) ? n : undefined;
};

export async function previousRoundScores(
  file: string,
  kv: readonly [string, string][],
): Promise<Scores | undefined> {
  if (kv.some(([k]) => k === 'startingteamscore0')) return undefined;
  const round = kvNum(kv, 'roundnumber');
  if (round === undefined) return undefined;
  if (round === 0) return [0, 0];
  try {
    const fs = await import('node:fs/promises');
    const path = await import('node:path');
    const dir = path.dirname(file);
    const names = (await fs.readdir(dir)).filter((f) => f.toLowerCase().endsWith('.rec')).sort();
    const i = names.indexOf(path.basename(file));
    if (i <= 0) return undefined;
    const fh = await fs.open(path.join(dir, names[i - 1]), 'r');
    let head: Uint8Array;
    try {
      const buf = new Uint8Array(HEAD_BYTES);
      const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
      head = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
    const prev = readLegacyHeader(head).kv;
    if (kvNum(prev, 'roundnumber') !== round - 1) return undefined;
    const s0 = kvNum(prev, 'teamscore0');
    const s1 = kvNum(prev, 'teamscore1');
    return s0 === undefined || s1 === undefined ? undefined : [s0, s1];
  } catch {
    return undefined;
  }
}
