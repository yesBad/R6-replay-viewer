/**
 * Real-data smoke test (R6_REAL=1): parse corpus rounds with @r6/rec-parser, build cues against the mock
 * SoundMap and write a timing histogram summary to %TEMP%/r6-e2e/28/cues.json. Prints counts only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SoundCue } from '../contracts/sound';
import { createMockSoundMap } from '../mock/soundmap';
import { corpus, corpusRounds, scratchDir, testEnv } from '../node';
import { buildSoundCues } from '.';

const BIN = 10;

function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return out;
}

function quantiles(xs: number[], qs: number[]): number[] {
  if (!xs.length) return [];
  const s = [...xs].sort((a, b) => a - b);
  return qs.map((q) => Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))] * 1000) / 1000);
}

function histogram(cues: SoundCue[], duration: number): Record<string, number[]> {
  const bins = Math.max(1, Math.ceil(duration / BIN));
  const out: Record<string, number[]> = { all: new Array(bins).fill(0) };
  for (const c of cues) {
    const b = Math.min(bins - 1, Math.max(0, Math.floor(c.t / BIN)));
    out.all[b]++;
    out[c.kind] ??= new Array(bins).fill(0);
    out[c.kind][b]++;
  }
  return out;
}

describe.skipIf(!testEnv().real)('real rounds (R6_REAL=1)', () => {
  it('builds cues from parseRound on corpus rounds without throwing', async () => {
    const { parseRound } = await import('@r6/rec-parser');
    const match = corpus()[0];
    const files = corpusRounds(match);
    expect(files.length).toBeGreaterThan(0);
    const map = createMockSoundMap();
    const rounds: unknown[] = [];
    for (const file of files) {
      const round = await parseRound(file);
      const rec = round.players.find((p) => p.isRecordingPlayer)?.index;
      let best = Number.POSITIVE_INFINITY;
      let cues: SoundCue[] = [];
      for (let k = 0; k < 3; k++) {
        const t0 = performance.now();
        cues = buildSoundCues(round, map, { perspectivePlayer: rec });
        best = Math.min(best, performance.now() - t0);
      }
      for (let i = 1; i < cues.length; i++) expect(cues[i].t).toBeGreaterThanOrEqual(cues[i - 1].t);
      expect(best).toBeLessThan(30);
      const shots = cues.filter((c) => c.kind === 'shot').map((c) => c.t);
      const gaps = shots.slice(1).map((t, i) => t - shots[i]);
      rounds.push({
        file: path.basename(file),
        duration: round.duration,
        phases: round.phases,
        players: round.players.length,
        tracks: round.tracks.length,
        devices: round.devices.length,
        events: countBy(round.events, (e) => e.kind),
        decoders: Object.fromEntries(Object.entries(round.diagnostics.decoders).map(([k, v]) => [k, v.ok])),
        cues: cues.length,
        cuesByKind: countBy(cues, (c) => c.kind),
        buildMs: Math.round(best * 100) / 100,
        shotGapP10P50P90: quantiles(gaps, [0.1, 0.5, 0.9]),
        histogram: { binSec: BIN, ...histogram(cues, round.duration) },
      });
    }
    const out = path.join(scratchDir('28'), 'cues.json');
    fs.writeFileSync(out, JSON.stringify({ match: match.folder, map: match.map, rounds }, null, 2));
    console.log(`[28] ${files.length} rounds → ${out}`);
  });
});
