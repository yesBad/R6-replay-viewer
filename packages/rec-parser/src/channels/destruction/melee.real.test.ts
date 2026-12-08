/**
 * Real-corpus checks for melee events (unit 43, R6_REAL=1) over the first and last round of every match
 * folder in the replay directory (not only the 5 test-corpus matches): one event per swing, every event derived from recorded data (`source`), kill-feed melee kills
 * present exactly once. Writes per-round counts to %TEMP%/r6-e2e/43/melee-corpus.json. Truncated files
 * (unit 78) have no frame data: they are checked to assemble header-only, then skipped and listed. Matches the
 * full parser does not decode (legacy seasons such as Y9S3) are skipped.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MELEE_WEAPON_HASH } from '@r6/game-data';
import type { DestructionEvent, KillEvent, MeleeEvent } from '@r6/shared';
import { corpusRounds, scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { describeDamage, inspectHeader } from '../../core/container';
import { formatSupport } from '../../core/formatSupport';
import { PacketStream } from '../../core/PacketStream';
import { parseRoundFromStream } from '../../match';
import { MELEE_MERGE_S } from './index';

const env = testEnv();

/** The first MiB of a file (enough for the header). */
function head(file: string, n = 1 << 20): Uint8Array {
  const fd = fs.openSync(file, 'r');
  try {
    const b = new Uint8Array(n);
    return b.subarray(0, fs.readSync(fd, b, 0, n, 0));
  } finally {
    fs.closeSync(fd);
  }
}

describe.skipIf(!env.realReplays)('melee events (real corpus)', () => {
  it('emits one sourced event per swing and every melee kill once', async () => {
    const rows: Record<string, unknown>[] = [];
    const truncated: { round: string; damage: string }[] = [];
    let swings = 0;
    let kills = 0;
    const folders = env.hasReplays
      ? fs
          .readdirSync(env.replayDir)
          .filter((d) => d.startsWith('Match-'))
          .sort()
      : [];
    let legacy = 0;
    for (const m of folders) {
      const files = corpusRounds(m);
      if (files.length && formatSupport(inspectHeader(head(files[0]))).support !== 'full') {
        legacy++;
        continue;
      }
      for (const f of [...new Set([files[0], files.at(-1)])].filter(Boolean) as string[]) {
        const ps = await PacketStream.open(f);
        const rd = parseRoundFromStream(ps, { file: f });
        const cut = rd.diagnostics.truncated;
        if (cut || ps.container.truncated) {
          // a truncated / unfinished file (unit 78: e.g. Match-2026-11-30_21-40-24-4668-R05, no frame data):
          // the round must still assemble with the damage reported; its (partial) melee data is not checked
          expect(cut, f).toBeDefined();
          expect(cut?.section, f).toBe(ps.container.truncated?.section ?? 'frame stream');
          expect(rd.diagnostics.decoders.container?.ok, f).toBe(false);
          if (cut?.frameData === 'none')
            expect(
              rd.events.filter((e) => e.kind === 'melee'),
              f,
            ).toHaveLength(0);
          if (cut) truncated.push({ round: path.basename(f), damage: describeDamage(cut) });
          continue;
        }
        const melee = rd.events.filter((e): e is MeleeEvent => e.kind === 'melee');
        const meleeHits = rd.events.filter(
          (e): e is DestructionEvent =>
            e.kind === 'destruction' && e.cause === 'melee' && e.player !== undefined,
        );
        const meleeKills = rd.events.filter(
          (e): e is KillEvent =>
            e.kind === 'kill' && e.weaponHash === MELEE_WEAPON_HASH && e.killer !== undefined,
        );
        for (const e of melee) {
          expect(rd.players[e.player], f).toBeDefined();
          expect(e.hit, f).toBe(true);
          expect(['destruction', 'kill'], f).toContain(e.source);
          if (e.source === 'destruction') {
            expect(e.target, f).toBeDefined();
            // the swing's first hit is a recorded melee-category hit by the same player at the same time
            expect(
              meleeHits.some((h) => h.player === e.player && h.t === e.t),
              f,
            ).toBe(true);
          } else expect(e.victim, f).toBeDefined();
        }
        // one event per swing: no two events of one player closer than the swing window
        const byPlayer = new Map<number, number[]>();
        for (const e of melee) byPlayer.set(e.player, [...(byPlayer.get(e.player) ?? []), e.t]);
        for (const ts of byPlayer.values())
          for (let i = 1; i < ts.length; i++) expect(ts[i] - ts[i - 1], f).toBeGreaterThan(MELEE_MERGE_S);
        // every melee-category hit belongs to a swing event of its player that started ≤ MELEE_MERGE_S before
        for (const h of meleeHits)
          expect(
            melee.some((e) => e.player === h.player && h.t >= e.t && h.t - e.t <= MELEE_MERGE_S),
            f,
          ).toBe(true);
        for (const k of meleeKills)
          expect(
            melee.filter((e) => e.victim === k.victim && e.player === k.killer),
            f,
          ).toHaveLength(1);
        const nSwing = melee.filter((e) => e.source === 'destruction').length;
        swings += nSwing;
        kills += meleeKills.length;
        rows.push({
          round: path.basename(f),
          swings: nSwing,
          meleeHits: meleeHits.length,
          meleeKills: meleeKills.length,
          events: melee.length,
        });
      }
    }
    fs.writeFileSync(
      path.join(scratchDir('43'), 'melee-corpus.json'),
      JSON.stringify({ swings, kills, rows, truncated }, null, 1),
    );
    if (legacy) console.log(`melee: skipped ${legacy} match(es) the full parser does not decode (legacy)`);
    if (truncated.length)
      console.log(
        `melee: skipped ${truncated.length} truncated round(s):\n  ${truncated.map((t) => `${t.round}: ${t.damage}`).join('\n  ')}`,
      );
    // truncated rounds are the exception, not the corpus
    expect(truncated.length).toBeLessThan(rows.length / 10);
    expect(rows.length).toBeGreaterThan(40);
    expect(swings).toBeGreaterThan(200);
    expect(kills).toBeGreaterThan(0);
  }, 900_000);
});
