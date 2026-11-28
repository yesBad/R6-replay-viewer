/**
 * Local mock melee events (unit 39) for the mock round, until unit 35 adds melee to `createMockRound`.
 * Used only through the `characters.mockMelee` test hook, and only on mock rounds (`mock://` files):
 * real replays never get invented events.
 */
import { type KillEvent, type MeleeEvent, type RoundData, sampleVec3, type Vec3 } from '@r6/shared';

/** Impact time of the mock swing by player 0 (between the mock kills at 70 s and 82 s). */
export const MOCK_MELEE_T = 75;

export const isMockRound = (round: RoundData | null | undefined): boolean =>
  !!round?.file?.startsWith('mock://');

/** Player 0 hits the nearest living opponent at MOCK_MELEE_T; player 2 swings at nothing 0.3 s later. */
export function mockMeleeEvents(round: RoundData): MeleeEvent[] {
  if (!isMockRound(round) || !round.players.length) return [];
  const at = (i: number, t: number): Vec3 | null => {
    const tr = round.tracks[i];
    if (!tr?.t.length) return null;
    const p: Vec3 = [0, 0, 0];
    sampleVec3(tr.t, tr.pos, t, p);
    return p;
  };
  const t = MOCK_MELEE_T;
  const me = at(0, t);
  const team = round.players[0].teamIndex;
  const dead = new Set(
    round.events.filter((e): e is KillEvent => e.kind === 'kill' && e.t <= t).map((e) => e.victim),
  );
  let victim: number | undefined;
  let best = Number.POSITIVE_INFINITY;
  for (const p of round.players) {
    if (p.index === 0 || p.teamIndex === team || dead.has(p.index)) continue;
    const q = at(p.index, t);
    const d = me && q ? Math.hypot(q[0] - me[0], q[1] - me[1]) : Number.POSITIVE_INFINITY;
    if (victim === undefined || d < best) {
      best = d;
      victim = p.index;
    }
  }
  const out: MeleeEvent[] = [{ kind: 'melee', t, player: 0, victim, hit: victim !== undefined }];
  if (round.players.length > 2) out.push({ kind: 'melee', t: t + 0.3, player: 2, hit: false });
  return out;
}
