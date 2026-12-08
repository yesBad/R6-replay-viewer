/**
 * R6_REAL=1 corpus checks for the match-events decoder. Prints counts only (never player names).
 * Per round: kills == scoreboard deaths rises, credited kills == scoreboard kills rises, every kill
 * participant resolves, the winner matches the header, and the bomb sequence agrees with the winner.
 */
import type { GameEvent } from '@r6/shared';
import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { attackerTeamOf, headerFromKV, winnerOf } from '../../core/summary';
import { collectFacts, decodeMatchEvents, PROP } from './index';
import { counterRises } from './resolve';

const ofKind = <K extends GameEvent['kind']>(events: GameEvent[], kind: K) =>
  events.filter((e): e is Extract<GameEvent, { kind: K }> => e.kind === kind);

const env = testEnv();
describe.skipIf(!env.realReplays)('matchEvents on the corpus', () => {
  for (const m of corpus(true)) {
    it(`${m.map} ${m.folder.slice(6, 25)}`, async () => {
      const files = corpusRounds(m);
      if (!files.length) return;
      const tally = {
        rounds: 0,
        kills: 0,
        plants: 0,
        defuses: 0,
        swaps: 0,
        messages: 0,
        sites: 0,
        recovered: 0,
      };
      for (const file of files) {
        const ps = await PacketStream.open(file);
        const { header, players } = headerFromKV(ps.header);
        for (const p of players) p.name = `P${p.index}`;
        const ctx: DecodeContext = {
          header,
          players,
          playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
          pawnToPlayer: {},
          playerEntityToPlayer: {},
          warnings: [],
        };
        const res = decodeMatchEvents(ps, ctx);
        const facts = collectFacts(ps.static(CHANNEL.properties), ps.byType(CHANNEL.properties));
        const sum = (h: number) => counterRises(facts.counters.get(h)).reduce((s, r) => s + r.by, 0);
        const round = file.slice(-7, -4);

        const kills = ofKind(res.events, 'kill');
        const credited = kills.filter((k) => k.killer !== undefined && !k.teamkill).length;
        expect(kills.length, `${round} kills vs scoreboard deaths`).toBe(sum(PROP.deaths));
        expect(credited, `${round} credited kills vs scoreboard kills`).toBe(sum(PROP.kills));
        for (const k of kills) {
          expect(k.victim).toBeGreaterThanOrEqual(0);
          expect(k.victim).toBeLessThan(players.length);
          if (k.killer !== undefined) expect(k.killer).toBeLessThan(players.length);
        }
        expect(
          ctx.warnings.filter((w) => !w.includes('recovered from scoreboard counters')),
          round,
        ).toEqual([]);

        const end = ofKind(res.events, 'roundEnd')[0];
        const hw = winnerOf(header);
        if (hw !== undefined) expect(end?.winnerTeam, `${round} winner`).toBe(hw);
        const att = res.attackerTeam;
        const hdrAtt = attackerTeamOf(players);
        if (att !== undefined && hdrAtt !== undefined) expect(att, `${round} attacker team`).toBe(hdrAtt);
        const planted = ofKind(res.events, 'plant').some((p) => p.phase === 'complete');
        const defused = ofKind(res.events, 'defuse').some((d) => d.phase === 'complete');
        if (att !== undefined && hw !== undefined) {
          if (defused) expect(hw, `${round} defused → defenders win`).not.toBe(att);
          else if (planted && ofKind(res.events, 'detonate').length)
            expect(hw, `${round} detonated`).toBe(att);
        }
        if (defused) expect(planted, `${round} defuse without plant`).toBe(true);
        if (defused) expect(end?.reason).toBe('defuse');

        const ph = res.phases ?? {};
        const order = [ph.prepStart, ph.actionStart, ph.plantAt, ph.end].filter(
          (x): x is number => x !== undefined,
        );
        expect(
          [...order].sort((a, b) => a - b),
          `${round} phase order`,
        ).toEqual(order);
        const c = res.clock;
        if (c) for (let i = 1; i < c.t.length; i++) expect(c.t[i]).toBeGreaterThan(c.t[i - 1]);
        expect(res.startOperators?.filter(Boolean).length, `${round} start operators`).toBe(players.length);

        tally.rounds++;
        tally.kills += kills.length;
        tally.plants += ofKind(res.events, 'plant').filter((p) => p.phase === 'complete').length;
        tally.defuses += ofKind(res.events, 'defuse').filter((d) => d.phase === 'complete').length;
        tally.swaps += ofKind(res.events, 'operatorSwap').length;
        tally.messages += ofKind(res.events, 'message').length;
        if (res.site) tally.sites++;
        if (planted) expect(res.site, `${round} plant without site`).toBeDefined();
        tally.recovered += ctx.warnings.length;
      }
      console.log(`[matchEvents] ${m.map}: ${JSON.stringify(tally)}`);
    }, 300_000);
  }
});
