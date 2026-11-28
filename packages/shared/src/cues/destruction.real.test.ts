/**
 * Unit 40 real-data check (R6_REAL=1): unit-40 cues from real rounds (impact decals, barricade despawns,
 * explosions; `destruction` / `melee` events once unit 33 decodes them) against the real SoundMap built by
 * `packages/forge/src/sound/soundmap/destruction.real.test.ts` (`%TEMP%/r6-e2e/40/soundmap.json`).
 * Writes `%TEMP%/r6-e2e/40/cues-real.json`. Prints counts only (no player names).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SoundCue, SoundMap } from '../contracts/sound';
import { corpus, corpusRounds, scratchDir, testEnv } from '../node';
import { buildSoundCues } from '.';

const env = testEnv();
const MATCH = 'Match-2026-11-26_20-04-49-3440';
const soundmapFile = path.join(scratchDir('40'), 'soundmap.json');

function countBy<T>(xs: T[], key: (x: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const x of xs) out[key(x)] = (out[key(x)] ?? 0) + 1;
  return out;
}

function roundFiles(): string[] {
  const dir = path.join(env.replayDir, MATCH);
  if (fs.existsSync(dir))
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.rec'))
      .sort()
      .map((f) => path.join(dir, f));
  const m = corpus()[0];
  return m ? corpusRounds(m) : [];
}

describe.skipIf(!env.real || !fs.existsSync(soundmapFile))('unit 40 cues on real rounds (R6_REAL=1)', () => {
  it('voices impacts by material, barricade despawns and explosions', async () => {
    const { parseRound } = await import('@r6/rec-parser');
    const map = JSON.parse(fs.readFileSync(soundmapFile, 'utf8')) as SoundMap;
    const files = roundFiles();
    expect(files.length).toBeGreaterThan(0);
    const rounds: unknown[] = [];
    for (const file of files) {
      const round = await parseRound(file);
      const rec = round.players.find((p) => p.isRecordingPlayer)?.index;
      const t0 = performance.now();
      const cues = buildSoundCues(round, map, { perspectivePlayer: rec });
      const ms = performance.now() - t0;
      const unit40 = cues.filter(
        (c) => c.kind === 'impact' || c.kind === 'destruction' || c.kind === 'melee',
      );
      for (const c of unit40) {
        expect(map.recipes[c.recipe], c.recipe).toBeDefined();
        expect(c.pos, c.recipe).toBeDefined();
      }
      const impacts = round.misc.filter((m) => m.kind === 'impact');
      const types = map.destruction?.surfaces?.byImpactType ?? {};
      const mapped = impacts.filter(
        (m) => types[String(m.data?.type ?? '').toUpperCase()] !== undefined,
      ).length;
      const despawns = round.misc.filter(
        (m) =>
          m.kind === 'barricade' && typeof m.data?.despawn === 'number' && (m.data.despawn as number) > 0,
      ).length;
      const impactCues = cues.filter((c) => c.kind === 'impact');
      const material = impactCues.filter((c) => map.recipes[c.recipe]?.materialState !== undefined).length;
      const breaks = cues.filter(
        (c) => c.kind === 'destruction' && map.recipes[c.recipe]?.destructionCategory === 'barricade.break',
      );
      // barricade breaks are voiced from `destruction` break events (unit 33), plus despawns that no break
      // explains; every one of them is at least one cue (merging can fold near-simultaneous ones)
      const barricadeIds = new Set(round.misc.filter((m) => m.kind === 'barricade').map((m) => m.entityId));
      const barricadeBreaks = round.events.filter(
        (e) => e.kind === 'destruction' && e.action === 'break' && barricadeIds.has(e.entityId),
      ).length;
      expect(breaks.length).toBeGreaterThanOrEqual(Math.min(1, barricadeBreaks + despawns));
      expect(breaks.length).toBeLessThanOrEqual(barricadeBreaks + despawns);
      expect(impactCues.length).toBeLessThanOrEqual(impacts.length);
      rounds.push({
        file: path.basename(file),
        map: round.mapKey,
        duration: Math.round(round.duration),
        events: countBy(
          round.events.filter((e) => ['destruction', 'melee', 'explosion', 'gadget'].includes(e.kind)),
          (e) => e.kind,
        ),
        misc: {
          impacts: impacts.length,
          impactsMapped: mapped,
          barricades: round.misc.filter((m) => m.kind === 'barricade').length,
          despawns,
        },
        cues: {
          total: cues.length,
          impact: impactCues.length,
          impactMaterial: material,
          impactMerged: impactCues.filter((c) => (c.gainDb ?? 0) > 0).length,
          barricadeBreak: breaks.length,
          destruction: cues.filter((c) => c.kind === 'destruction').length,
          melee: cues.filter((c) => c.kind === 'melee').length,
          explosion: cues.filter((c) => c.kind === 'explosion').length,
          gadget: cues.filter((c) => c.kind === 'gadget').length,
        },
        impactRecipes: countBy(impactCues, (c: SoundCue) => c.recipe),
        buildMs: Math.round(ms * 10) / 10,
      });
    }
    const out = path.join(scratchDir('40'), 'cues-real.json');
    fs.writeFileSync(out, JSON.stringify({ match: MATCH, rounds }, null, 1));
    console.log(`[40] ${files.length} rounds → ${out}`);
  }, 600_000);
});
