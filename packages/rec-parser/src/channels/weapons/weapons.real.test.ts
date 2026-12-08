/**
 * Real-data checks for the weapons decoder (R6_REAL=1). Prints counts only (no names).
 * Kill-feed weapon hashes come from a throwaway raw-byte probe (`22 F8 6C DD 65 08 <u64>`); the kill
 * feed itself is unit 01's decoder.
 */

import type { ReloadEvent, ShotEvent, WeaponSwitchEvent } from '@r6/shared';
import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import type { DecodeContext } from '../../contracts';
import { CHANNEL, PacketStream } from '../../core/PacketStream';
import { headerFromKV } from '../../core/summary';
import { decodeWeapons } from './index';

const env = testEnv();

function ctxFor(ps: PacketStream): DecodeContext {
  const { header, players } = headerFromKV(ps.header);
  return {
    header,
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  };
}

/** Distinct non-zero kill-feed weapon hashes (duplicates within 3 s dropped). */
function killWeaponHashes(ps: PacketStream): { t: number; hash: string }[] {
  const out: { t: number; hash: string }[] = [];
  const pat = [0x22, 0xf8, 0x6c, 0xdd, 0x65, 0x08];
  for (const p of ps.byType(CHANNEL.properties)) {
    const d = p.data;
    next: for (let i = 0; i + 14 <= d.length; i++) {
      for (let k = 0; k < 6; k++) if (d[i + k] !== pat[k]) continue next;
      const dv = new DataView(d.buffer, d.byteOffset + i + 6, 8);
      const hash = dv.getBigUint64(0, true).toString();
      if (hash !== '0' && !out.some((x) => x.hash === hash && p.t - x.t < 3)) out.push({ t: p.t, hash });
    }
  }
  return out;
}

const RESEARCH_MATCH = 'Match-2026-11-25_20-06-26-22976'; // rec-format.md §4.2: "R04 has 628 shots" (Chalet)

describe.skipIf(!env.realReplays)('weapons on real replays', () => {
  const rounds = corpus(true).flatMap((m) => corpusRounds(m));

  it('decodes every corpus round with attributed, consistent shots', async () => {
    let gunKills = 0;
    let killsWithShot = 0;
    let shotsTotal = 0;
    let heldOk = 0;
    let heldN = 0;
    for (const file of rounds) {
      const ps = await PacketStream.open(file);
      const ctx = ctxFor(ps);
      const r = decodeWeapons(ps, ctx);
      const s = r.stats;
      expect(s).toBeDefined();
      if (!s) continue;
      const shots = r.events.filter((e): e is ShotEvent => e.kind === 'shot');
      const reloads = r.events.filter((e): e is ReloadEvent => e.kind === 'reload');
      const switches = r.events.filter((e): e is WeaponSwitchEvent => e.kind === 'weaponSwitch');
      const name = file.split(/[\\/]/).pop();
      console.log(
        `${name}: weapons ${s.weapons} shots ${s.shots} (events ${s.shotEvents}, multi ${s.multiRoundEvents}) reloads ${s.reloads} switches ${s.switches} gadget ${s.gadgetRounds} | per player ${s.shotsByPlayer.join(',')} | reloads ${s.reloadsByPlayer.join(',')}`,
      );
      // every shot is attributed to a player
      expect(s.unattributedShots).toBe(0);
      expect(shots.every((e) => e.player !== undefined && e.player < ctx.players.length)).toBe(true);
      expect(s.inconsistentSteps).toBe(0);
      expect(s.badRecords).toBe(0);
      // plausible totals; most players fire
      expect(s.shots).toBeGreaterThan(50);
      expect(s.shots).toBeLessThan(3000);
      expect(s.shotsByPlayer.filter((n) => n > 0).length).toBeGreaterThanOrEqual(
        Math.min(6, ctx.players.length - 2),
      );
      expect(reloads.length).toBeGreaterThan(5);
      expect(switches.length).toBeGreaterThan(ctx.players.length);
      // shots never exceed the magazine between reloads
      for (const w of r.weapons) {
        const cap = (w.capacity ?? 0) + 1;
        let budget = Math.max(w.magazine[0], cap);
        let since = 0;
        const rl = reloads.filter((e) => e.weaponEntity === w.entityId).map((e) => e.t);
        let ri = 0;
        for (const e of shots) {
          if (e.weaponEntity !== w.entityId) continue;
          while (ri < rl.length && rl[ri] <= e.t) {
            ri++;
            since = 0;
            budget = cap;
          }
          since += e.count;
          expect(since).toBeLessThanOrEqual(budget);
          expect(e.magazine ?? 0).toBeGreaterThanOrEqual(0);
        }
        for (let i = 0; i < w.magazine.length; i++) {
          expect(w.magazine[i]).toBeGreaterThanOrEqual(0);
          if (w.capacity) expect(w.magazine[i]).toBeLessThanOrEqual(cap);
        }
      }
      // kill-feed weapon hash = item uid of a weapon that fired shortly before the kill
      const gunHashes = new Set(
        r.weapons.filter((w) => w.slot === 2 || w.slot === 3).map((w) => w.weaponHash),
      );
      for (const k of killWeaponHashes(ps)) {
        if (!gunHashes.has(k.hash)) continue;
        gunKills++;
        if (shots.some((e) => e.weaponHash === k.hash && e.t <= k.t + 0.2 && e.t >= k.t - 4)) killsWithShot++;
      }
      // the firing weapon is the item in hand (weaponSwitch stream)
      for (const e of shots) {
        const last = switches.filter((x) => x.player === e.player && x.t <= e.t).pop();
        heldN++;
        if (last?.to === e.weaponEntity) heldOk++;
      }
      shotsTotal += s.shots;
    }
    console.log(
      `corpus: ${rounds.length} rounds, ${shotsTotal} shots; gun kills with a matching shot ${killsWithShot}/${gunKills}; shots from the held item ${heldOk}/${heldN}`,
    );
    expect(killsWithShot / Math.max(1, gunKills)).toBeGreaterThan(0.8);
    expect(heldOk / Math.max(1, heldN)).toBeGreaterThan(0.97);
  });

  it('matches the research shot count (≈628 on R04 of the rec-format.md match)', async () => {
    const file = corpusRounds(RESEARCH_MATCH).find((f) => f.endsWith('-R04.rec'));
    if (!file) return;
    const ps = await PacketStream.open(file);
    const r = decodeWeapons(ps, ctxFor(ps));
    const shots = r.stats?.shots ?? 0;
    console.log(`${RESEARCH_MATCH} R04: ${shots} shots (research: ~628)`);
    expect(Math.abs(shots - 628) / 628).toBeLessThan(0.1);
  });
});
