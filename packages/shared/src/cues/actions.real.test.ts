/**
 * Unit 148 real-data check (R6_REAL=1): over every round of the first corpus match (Villa, the sound reference),
 * each weapon switch a live player makes after the first item, and each revive, gets one cue (switches closer
 * than `switchMinGap` merge). Writes %TEMP%/r6-e2e/148/actions.json. `R6_148_SOUNDMAP` (a v4 soundmap.json) uses
 * the real recipes instead of the mock ones.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SoundMap } from '../contracts/sound';
import { createMockSoundMap } from '../mock/soundmap';
import { corpus, corpusRounds, scratchDir, testEnv } from '../node';
import { buildSoundCues, DEFAULT_CUE_TUNING } from '.';

describe.skipIf(!testEnv().real)('weapon switch and revive cues on real rounds (R6_REAL=1)', () => {
  it('plays one cue per switch and revive', async () => {
    const { parseRound } = await import('@r6/rec-parser');
    const file = process.env.R6_148_SOUNDMAP;
    const map: SoundMap = file ? JSON.parse(fs.readFileSync(file, 'utf8')) : createMockSoundMap();
    expect(map.categories['weapon.switch']?.length, 'weapon.switch recipes').toBeGreaterThan(0);
    expect(map.categories['player.revive']?.length, 'player.revive recipes').toBeGreaterThan(0);
    const match = corpus()[0];
    const rounds: Record<string, unknown>[] = [];
    let switches = 0;
    for (const f of corpusRounds(match)) {
      const round = await parseRound(f);
      const death = new Map<number, number>();
      for (const e of round.events)
        if ((e.kind === 'kill' || e.kind === 'death') && !death.has(e.victim)) death.set(e.victim, e.t);
      // what the builder should play: live, non-initial switches to another item, merged within the gap
      const last = new Map<number, number>();
      let expected = 0;
      let all = 0;
      for (const e of round.events) {
        if (e.kind !== 'weaponSwitch') continue;
        all++;
        if ((e as { initial?: boolean }).initial || (e.from !== undefined && e.from === e.to)) continue;
        if (!(e.t < (death.get(e.player) ?? Number.POSITIVE_INFINITY))) continue;
        if (e.t - (last.get(e.player) ?? Number.NEGATIVE_INFINITY) < DEFAULT_CUE_TUNING.switchMinGap)
          continue;
        last.set(e.player, e.t);
        expected++;
      }
      const revives = round.events.filter((e) => e.kind === 'revive').length;
      const t0 = performance.now();
      const cues = buildSoundCues(round, map);
      const ms = performance.now() - t0;
      const sw = cues.filter((c) => c.kind === 'weaponSwitch');
      const rv = cues.filter((c) => c.kind === 'revive');
      expect(sw.length, path.basename(f)).toBe(expected);
      expect(rv.length, path.basename(f)).toBe(revives);
      for (const c of [...sw, ...rv]) expect(c.pos, `${c.kind}@${c.t}`).toBeDefined();
      switches += sw.length;
      rounds.push({
        file: path.basename(f),
        switchEvents: all,
        switchCues: sw.length,
        revives,
        reviveCues: rv.length,
        buildMs: Math.round(ms * 100) / 100,
        firstSwitches: sw.slice(0, 5).map((c) => Math.round(c.t * 100) / 100),
      });
    }
    expect(switches).toBeGreaterThan(0);
    const out = path.join(scratchDir('148'), 'actions.json');
    fs.writeFileSync(out, JSON.stringify({ match: match.folder, map: match.map, rounds }, null, 2));
    console.log(`[148] ${rounds.length} rounds, ${switches} switch cues → ${out}`);
  });
});
