/**
 * Real-corpus checks for decodeDestruction (R6_REAL=1). The forge check loads the round's map with
 * `readMapPlacements(forge, worldId, { fragments: true })` from @r6/forge through a runtime import (the
 * parser package does not depend on forge) and checks targets, hole positions and piece indices.
 */
import type { DestructionEvent, MeleeEvent } from '@r6/shared';
import { corpus, corpusRounds, primaryRound, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { PacketStream } from '../../core/PacketStream';
import { headerFromKV } from '../../core/summary';
import { parseRoundFromStream } from '../../match';
import { destructionEvents, scanDestruction } from './index';

const env = testEnv();

type Box = { min: [number, number, number]; max: [number, number, number] };
interface ForgeModule {
  openForge(o: { gameDir: string; indexPath: string; oodlePath?: string }): Promise<{ close(): void }>;
  readMapPlacements(
    forge: unknown,
    worldId: string,
    o: { fragments: boolean },
  ): Promise<{
    instances: { worldBounds?: Box }[];
    breakables?: { entityUid: bigint; intact: number[]; fragments: number[] }[];
  }>;
}

function boxDist(b: Box, p: readonly number[]): number {
  let s = 0;
  for (let a = 0; a < 3; a++) {
    const d = Math.max(b.min[a] - p[a], 0, p[a] - b.max[a]);
    s += d * d;
  }
  return Math.sqrt(s);
}

describe.skipIf(!env.realReplays)('decodeDestruction (real corpus)', () => {
  it('parses the destructible component of every corpus round it opens', async () => {
    for (const m of corpus()) {
      for (const f of corpusRounds(m).slice(0, 2)) {
        const ps = await PacketStream.open(f);
        const scan = scanDestruction(ps);
        const updates = scan.lives.reduce((s, l) => s + l.updates, 0);
        const failed = scan.lives.reduce((s, l) => s + l.failed, 0);
        expect(updates, f).toBeGreaterThan(100);
        expect(failed / updates, f).toBeLessThan(0.002);
        const { events, counts } = destructionEvents(scan, {});
        expect(counts.holes, f).toBeGreaterThan(50);
        for (const e of events) {
          expect(e.t, f).toBeGreaterThanOrEqual(0);
          expect(e.t, f).toBeLessThanOrEqual(ps.duration + 1);
          if (e.kind !== 'destruction') continue;
          const d = e as DestructionEvent;
          expect(!!d.target !== !!d.entityId, f).toBe(true);
          if (d.pos) for (const v of d.pos) expect(Number.isFinite(v), f).toBe(true);
          for (const p of d.pieces ?? []) expect(Number.isInteger(p) && p >= 0, f).toBe(true);
        }
        // no hit before its object is replicated
        for (const l of scan.lives) for (const h of l.hits) expect(h.t, f).toBeGreaterThanOrEqual(l.spawnT);
      }
    }
  }, 300_000);

  it('puts destruction and melee events into RoundData with players attributed', async () => {
    const f = primaryRound() as string;
    const ps = await PacketStream.open(f);
    const rd = parseRoundFromStream(ps, { file: f });
    const d = rd.events.filter((e): e is DestructionEvent => e.kind === 'destruction');
    const melee = rd.events.filter((e): e is MeleeEvent => e.kind === 'melee');
    expect(d.length).toBeGreaterThan(100);
    expect(d.some((e) => e.action === 'break')).toBe(true);
    const withInst = d.filter((e) => e.instigator && e.action !== 'break');
    const attributed = withInst.filter((e) => e.player !== undefined);
    expect(attributed.length / withInst.length).toBeGreaterThan(0.9);
    expect(melee.length).toBeGreaterThan(0);
    for (const m of melee) expect(rd.players[m.player], f).toBeDefined();
    expect(rd.diagnostics.decoders.destruction?.ok).toBe(true);
  }, 120_000);

  it.skipIf(!env.hasOodle || !env.hasForgeIndex)(
    'resolves targets to map breakables, holes to their bounds and pieces to fragments',
    async () => {
      const spec = '@r6/forge';
      const fm = (await import(/* @vite-ignore */ spec)) as ForgeModule;
      const forge = await fm.openForge({
        gameDir: env.gameDir,
        indexPath: env.forgeIndex,
        oodlePath: env.oodleDll,
      });
      try {
        const f = primaryRound() as string;
        const ps = await PacketStream.open(f);
        const { header } = headerFromKV(ps.header);
        const mp = await fm.readMapPlacements(forge, String(header.worldId), { fragments: true });
        const byUid = new Map((mp.breakables ?? []).map((b) => [b.entityUid.toString(), b]));
        const box = (idx: number[]): Box | undefined => {
          let out: Box | undefined;
          for (const i of idx) {
            const wb = mp.instances[i]?.worldBounds;
            if (!wb) continue;
            out ??= { min: [...wb.min], max: [...wb.max] };
            for (let a = 0; a < 3; a++) {
              out.min[a] = Math.min(out.min[a], wb.min[a]);
              out.max[a] = Math.max(out.max[a], wb.max[a]);
            }
          }
          return out;
        };
        const { events } = destructionEvents(scanDestruction(ps), {});
        let targets = 0;
        let matched = 0;
        let holes = 0;
        let inBounds = 0;
        let pieces = 0;
        let inRange = 0;
        for (const e of events) {
          if (e.kind !== 'destruction' || !(e as DestructionEvent).target) continue;
          const d = e as DestructionEvent;
          targets++;
          const b = byUid.get(d.target as string);
          if (!b) continue;
          matched++;
          const bb = box([...b.intact, ...b.fragments]);
          if (d.action === 'hole' && d.pos && bb) {
            holes++;
            if (boxDist(bb, d.pos) <= Math.max(0.05, d.radius ?? 0)) inBounds++;
          }
          if (b.fragments.length)
            for (const p of d.pieces ?? []) {
              pieces++;
              if (p < b.fragments.length) inRange++;
            }
        }
        expect(targets).toBeGreaterThan(100);
        expect(matched / targets).toBeGreaterThan(0.99);
        // misses are mostly hits on pieces beyond the forge fragment list (more pieces than `fragments`)
        expect(inBounds / holes).toBeGreaterThan(0.93);
        expect(inRange / pieces).toBeGreaterThan(0.85);
      } finally {
        forge.close();
      }
    },
    300_000,
  );
});
