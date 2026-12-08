import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { ByteReader, indexOfBytes } from './ByteReader';
import { CHANNEL, PacketStream } from './PacketStream';
import { tokenize, tokenizeRecord, valStr, valU32 } from './propertyTree';
import { likelyPawns } from './rawTransforms';
import { summarizeMatch } from './summary';

describe('ByteReader', () => {
  it('reads little-endian values', () => {
    const b = Uint8Array.from([1, 0, 2, 0, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const r = new ByteReader(b);
    expect(r.u16()).toBe(1);
    expect(r.u32()).toBe(2);
    expect(r.u64s()).toBe('18446744073709551615');
    expect(() => r.u8()).toThrow(RangeError);
    expect(indexOfBytes(b, Uint8Array.of(2, 0))).toBe(2);
  });
});

describe('propertyTree', () => {
  it('tokenizes all token kinds', () => {
    const toks: number[] = [];
    const u32 = (v: number) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
    const u64 = (v: number) => [...u32(v), 0, 0, 0, 0];
    toks.push(0x18, ...u64(0xf0000001), ...u32(0x09e48417), ...u32(4));
    toks.push(0x23, ...u64(0xf0000002), ...u32(0xc9ef071f), 4, ...u32(44));
    toks.push(0x22, ...u32(0xdc9b9407), 3, 0x41, 0x42, 0x43);
    toks.push(0x26, ...u32(0x790009e3), ...u32(1), 1, 0);
    toks.push(0x1b, ...u64(0xf0000002), ...u32(0x1234), ...u64(0xf0000003), ...u32(0x5678));
    const buf = Uint8Array.from([0x04, ...u32(toks.length), ...toks, 0, 0, 0, 0]);
    const r = tokenizeRecord(buf);
    expect(r.ok).toBe(true);
    expect(r.tokens.map((t) => t.op)).toEqual([0x18, 0x23, 0x22, 0x26, 0x1b]);
    expect(valU32(buf, r.tokens[1])).toBe(44);
    expect(valStr(buf, r.tokens[2])).toBe('ABC');
    expect(r.tokens[2].ent).toBe(String(0xf0000002));
    expect(tokenize(Uint8Array.of(0x99)).ok).toBe(false);
  });
});

const env = testEnv();
describe.skipIf(!env.realReplays)('real replays', () => {
  const m = corpus()[0];
  const files = corpusRounds(m);
  it('opens, demuxes and tokenizes every property record', async () => {
    const ps = await PacketStream.open(files[0]);
    expect(ps.container.kv.length).toBeGreaterThan(100);
    expect(ps.typeIds()).toContain(CHANNEL.entities);
    let bad = 0;
    for (const p of ps.byType(CHANNEL.properties)) if (!tokenizeRecord(p.data).ok) bad++;
    expect(bad).toBe(0);
    expect(tokenizeRecord(ps.static(CHANNEL.properties) as Uint8Array).ok).toBe(true);
    expect(likelyPawns(ps).length).toBeGreaterThanOrEqual(9);
  });
  it('summarizes the corpus matches', async () => {
    for (const c of corpus()) {
      if (!corpusRounds(c).length) continue;
      const s = await summarizeMatch(`${env.replayDir}/${c.folder}`);
      expect(s.worldId).toBe(c.worldId);
      expect(s.rounds.length).toBe(c.rounds);
      expect(s.players.length).toBeGreaterThanOrEqual(9);
    }
  });
});
