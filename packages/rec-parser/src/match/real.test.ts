/**
 * Real-data assembly checks (R6_REAL=1): parseMatchFolder on every corpus match (incl. edge cases).
 * Decoders 01–04 may still be stubs, so only structural invariants and the header-derived summary
 * (scores, winners, outcome) are asserted. Prints counts and timings, never names.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { RoundEndEvent } from '@r6/shared';
import { corpus, corpusRounds, primaryRound, scratchDir, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { exportCli } from '../cli/index';
import { decodeRound, encodeRound } from '../serialize';
import { DECODER_ORDER, parseMatchFolder, parseRoundCached } from './index';
import { isPlainData } from './plain';

const env = testEnv();

describe.skipIf(!env.realReplays)('parseMatchFolder on the real corpus', () => {
  for (const c of corpus(true)) {
    it(`${c.folder} (${c.map})`, async () => {
      const files = corpusRounds(c);
      if (!files.length) return;
      const m = await parseMatchFolder(path.join(env.replayDir, c.folder));
      const s = m.summary;
      expect(s.worldId).toBe(c.worldId);
      expect(s.mapKey).toBe(c.map);
      expect(m.rounds).toHaveLength(c.rounds);
      expect(s.rounds).toHaveLength(c.rounds);

      // score progression: each round starts where the previous ended, +1 for the winner
      const first = m.rounds[0].header;
      const wins: [number, number] = [first.startingScores[0], first.startingScores[1]];
      m.rounds.forEach((r, i) => {
        if (i > 0) expect(r.header.startingScores).toEqual(m.rounds[i - 1].header.finalScores);
        const end = r.events.find((e): e is RoundEndEvent => e.kind === 'roundEnd');
        expect(end?.winnerTeam).toBe(s.rounds[i].winnerTeam);
        if (end?.winnerTeam !== undefined) wins[end.winnerTeam]++;
      });
      expect(wins).toEqual(s.finalScore);
      expect(m.outcome?.finalScore).toEqual(m.rounds[m.rounds.length - 1].header.finalScores);
      const code = m.outcome?.matchResultCode;
      if (code === 1 || code === 2) {
        expect(m.outcome?.winnerTeam).toBe(s.finalScore[0] > s.finalScore[1] ? 0 : 1);
        expect(s.result).toBe(code === 2 ? 'win' : 'loss');
      }
      if (code === 7) expect(m.outcome?.abandoned).toBe(true);

      for (const r of m.rounds) {
        expect(r.tracks.map((t) => t.playerIndex)).toEqual(r.players.map((p) => p.index));
        expect(r.players.length).toBeGreaterThanOrEqual(8);
        expect(r.diagnostics.decoders.container?.ok).toBe(true);
        for (const n of DECODER_ORDER) expect(r.diagnostics.decoders[n]).toBeDefined();
        expect(r.duration).toBeGreaterThan(30);
        expect(r.phases.end).toBeLessThanOrEqual(r.duration);
        for (let i = 1; i < r.events.length; i++)
          expect(r.events[i].t).toBeGreaterThanOrEqual(r.events[i - 1].t);
        if (r.phases.actionStart !== undefined) expect(r.phases.actionStart).toBeGreaterThan(30);
        expect(isPlainData(r)).toBe(true);
      }
      expect(m.stats?.players.length).toBeGreaterThanOrEqual(9);

      const ms = m.timings?.rounds.map((t) => Math.round(t.ms)) ?? [];
      const rows = m.rounds.map((r, i) => {
        const end = r.events.find((e): e is RoundEndEvent => e.kind === 'roundEnd');
        const notes = r.diagnostics.decoders.assembly?.note ?? '';
        return `R${i + 1} atk=${r.attackerTeam ?? '?'} win=${end?.winnerTeam ?? '-'} ${end?.reason ?? '-'} act=${r.phases.actionStart?.toFixed(1) ?? '-'} trk=${r.tracks.filter((t) => t.t.length).length} ${ms[i]}ms [${notes}]`;
      });
      console.log(
        `${c.folder} ${s.mapName}: ${s.finalScore.join('-')} winner=${m.outcome?.winnerTeam ?? '-'} result=${s.result} ` +
          `mr=${code ?? '-'} total=${Math.round(m.timings?.totalMs ?? 0)}ms\n  ${rows.join('\n  ')}`,
      );
      const disagreements = m.rounds.flatMap((r) =>
        r.diagnostics.warnings.filter((w) => w.includes('attacker team:')),
      );
      if (disagreements.length) console.log(`  attacker-team disagreements: ${disagreements.length}`);
    });
  }

  it('cache round trip on the primary round, and the CLI export', async () => {
    const file = primaryRound();
    if (!file) return;
    const dir = scratchDir('05');
    const cacheDir = path.join(dir, 'cache-test');
    fs.rmSync(cacheDir, { recursive: true, force: true });
    const t0 = performance.now();
    const a = await parseRoundCached(file, { cache: cacheDir });
    const t1 = performance.now();
    const b = await parseRoundCached(file, { cache: cacheDir });
    const t2 = performance.now();
    expect(b).toEqual(a);
    expect(decodeRound(encodeRound(a))).toEqual(a);
    console.log(`primary round: parse ${Math.round(t1 - t0)} ms, cache hit ${Math.round(t2 - t1)} ms`);
    expect(t2 - t1).toBeLessThan(t1 - t0);

    const out = path.join(dir, 'real-test-export.json');
    expect(await exportCli([file, out])).toBe(0);
    const j = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(j.players.every((p: { name: string }) => /^P\d$/.test(p.name))).toBe(true);
    expect(j.tracks.length).toBe(j.players.length);
  });
});
