/**
 * Real-data checks for the Y11S4 profile (R6_REAL=1, replays in R6_REPLAY_DIR): every Y11S4 round found in
 * the replay directory decodes with the Y11S4 profile as completely as a Y11S3 round
 * (docs/research/rec-y11s4.md). Skips when the directory holds no Y11S4 replay. Asserts counts only, never
 * names.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DestructionEvent, KillEvent } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { openRecProbe, seasonOf } from '../core/container';
import { listRoundFiles } from '../core/summary';
import { parseRound } from './index';

const env = testEnv();

/** Round files of every match folder whose first round is a Y11S4 replay. */
async function y11s4Rounds(): Promise<string[]> {
  if (!fs.existsSync(env.replayDir)) return [];
  const out: string[] = [];
  for (const d of fs.readdirSync(env.replayDir).sort()) {
    if (!d.startsWith('Match-')) continue;
    const files = await listRoundFiles(path.join(env.replayDir, d));
    if (!files.length) continue;
    const probe = await openRecProbe(files[0]).catch(() => undefined);
    if (seasonOf(probe?.version) === 'Y11S4') out.push(...files);
  }
  return out;
}

const BROKEN =
  /possession: .*(did not parse exactly|pawn trailer|byte-search|not in the header|claimed by players)|destructible update\(s\) not parsed|no position samples|camera block parsed in/;

describe.skipIf(!env.realReplays)('Y11S4 rounds in the replay directory', () => {
  it('decode with the Y11S4 profile: every player tracked, exact possession and destruction', async () => {
    const files = await y11s4Rounds();
    if (!files.length) return; // no Y11S4 replay here
    let rounds = 0;
    let kills = 0;
    let destruction = 0;
    for (const f of files) {
      const r = await parseRound(f);
      if (r.diagnostics.truncated || !r.duration) continue;
      rounds++;
      const tag = path.basename(f);
      expect(r.diagnostics.profile, tag).toBe('Y11S4');
      expect(r.diagnostics.formatReason, tag).toBeUndefined();
      expect(
        r.diagnostics.warnings.filter((w) => BROKEN.test(w)),
        tag,
      ).toEqual([]);
      expect(r.tracks.filter((t) => t.t.length > 0).length, tag).toBe(r.players.length);
      for (const t of r.tracks)
        expect(t.view?.t.length ?? 0, `${tag} player ${t.playerIndex}`).toBeGreaterThan(0);
      const k = r.events.filter((e): e is KillEvent => e.kind === 'kill');
      for (const e of k) expect(e.weaponHash, tag).toBeDefined();
      kills += k.length;
      destruction += r.events.filter((e): e is DestructionEvent => e.kind === 'destruction').length;
    }
    console.log(`Y11S4: ${rounds} rounds, ${kills} kills, ${destruction} destruction events`);
    expect(kills).toBeGreaterThan(0);
    expect(destruction / Math.max(1, rounds)).toBeGreaterThan(50);
  }, 600_000);
});
