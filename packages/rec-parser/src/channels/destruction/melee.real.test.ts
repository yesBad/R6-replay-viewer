/**
 * Real-corpus checks for melee events (unit 43, R6_REAL=1) over the first and last round of every match
 * folder in the replay directory (not only the 5 test-corpus matches): one event per swing, every event derived from recorded data (`source`), kill-feed melee kills
 * present exactly once. Writes per-round counts to %TEMP%/r6-e2e/43/melee-corpus.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MELEE_WEAPON_HASH } from '@r6/game-data';
import type { DestructionEvent, KillEvent, MeleeEvent } from '@r6/shared';
import { corpusRounds, scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { PacketStream } from '../../core/PacketStream';
import { parseRoundFromStream } from '../../match';
import { MELEE_MERGE_S } from './index';

const env = testEnv();

describe.skipIf(!env.realReplays)('melee events (real corpus)', () => {
  it('emits one sourced event per swing and every melee kill once', async () => {
    const rows: Record<string, unknown>[] = [];
    let swings = 0;
    let kills = 0;
    const folders = env.hasReplays
      ? fs
          .readdirSync(env.replayDir)
          .filter((d) => d.startsWith('Match-'))
          .sort()
      : [];
    for (const m of folders) {
      const files = corpusRounds(m);
      for (const f of [...new Set([files[0], files.at(-1)])].filter(Boolean) as string[]) {
        const ps = await PacketStream.open(f);
        const rd = parseRoundFromStream(ps, { file: f });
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
      JSON.stringify({ swings, kills, rows }, null, 1),
    );
    expect(rows.length).toBeGreaterThan(40);
    expect(swings).toBeGreaterThan(200);
    expect(kills).toBeGreaterThan(0);
  }, 900_000);
});
