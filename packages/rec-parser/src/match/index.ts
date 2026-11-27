/**
 * Round / match assembly. OWNER: unit 05.
 * SCAFFOLD: a working baseline that runs every decoder in contract order and joins their results.
 * Unit 05 owns the real implementation (de-duplication, phase inference, win reason, stats, cache).
 */
import { mapByWorldId } from '@r6/game-data';
import type { GameEvent, MatchSummary, RoundData, RoundPhases } from '@r6/shared';
import { decodeDevices } from '../channels/devices';
import { decodePawns } from '../channels/entities';
import { decodeHealth } from '../channels/health';
import { decodeLoadouts } from '../channels/loadout';
import { decodeMisc } from '../channels/misc';
import { decodePossession } from '../channels/possession';
import { decodeMatchEvents } from '../channels/properties';
import { decodeWeapons } from '../channels/weapons';
import type { DecodeContext, DecoderName, ParseOptions } from '../contracts';
import { readContainer } from '../core/container';
import { PacketStream } from '../core/PacketStream';
import { attackerTeamOf, headerFromKV, listRoundFiles, summarizeMatch } from '../core/summary';

function matchIdFromFile(file: string): { matchId: string; roundIndex?: number } {
  const base = file.replace(/\\/g, '/').split('/').pop() ?? file;
  const m = /^(Match-.+?)-R(\d+)\.rec$/i.exec(base);
  if (m) return { matchId: m[1], roundIndex: Number(m[2]) - 1 };
  const dir = file.replace(/\\/g, '/').split('/').slice(-2, -1)[0];
  return { matchId: dir ?? base };
}

async function loadBytes(input: string | Uint8Array): Promise<Uint8Array> {
  if (typeof input !== 'string') return input;
  const fs = await import('node:fs/promises');
  const b = await fs.readFile(input);
  return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
}

export async function parseRound(input: string | Uint8Array, opts: ParseOptions = {}): Promise<RoundData> {
  const file = typeof input === 'string' ? input : '<memory>';
  const ps = new PacketStream(readContainer(await loadBytes(input)));
  const { header, players } = headerFromKV(ps.header);
  const ctx: DecodeContext = {
    header,
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
  };
  const reports: RoundData['diagnostics']['decoders'] = {};
  const enabled = (n: DecoderName) => opts.decoders?.[n] !== false;
  const run = <R>(name: DecoderName, fn: () => R, fallback: R): R => {
    if (!enabled(name)) return fallback;
    const t0 = performance.now();
    try {
      const r = fn();
      reports[name] = { ok: true, ms: Math.round(performance.now() - t0) };
      return r;
    } catch (e) {
      reports[name] = { ok: false, ms: Math.round(performance.now() - t0), note: String(e) };
      ctx.warnings.push(`${name}: ${String(e)}`);
      return fallback;
    }
  };

  const poss = run('possession', () => decodePossession(ps, ctx), {
    pawnToPlayer: {},
    viewing: {},
    lookAngles: {},
    presence: {},
  });
  Object.assign(ctx.pawnToPlayer, poss.pawnToPlayer);
  const pawns = run('pawns', () => decodePawns(ps, ctx), { tracks: [] });
  const me = run('matchEvents', () => decodeMatchEvents(ps, ctx), { events: [] });
  if (me.playerEntityToPlayer) Object.assign(ctx.playerEntityToPlayer, me.playerEntityToPlayer);
  const weapons = run('weapons', () => decodeWeapons(ps, ctx), { weapons: [], events: [] });
  const devices = run('devices', () => decodeDevices(ps, ctx), { devices: [], events: [] });
  const health = run('health', () => decodeHealth(ps, ctx), { health: [], events: [] });
  const loadouts = run('loadouts', () => decodeLoadouts(ps, ctx), { loadouts: [] });
  const misc = run('misc', () => decodeMisc(ps, ctx), { misc: [] });

  for (const tr of pawns.tracks) {
    if (poss.viewing[tr.playerIndex]) tr.viewing = poss.viewing[tr.playerIndex];
    if (poss.lookAngles[tr.playerIndex]) tr.lookAngles = poss.lookAngles[tr.playerIndex];
    if (poss.presence[tr.playerIndex]?.length) tr.presence = poss.presence[tr.playerIndex];
  }

  const events: GameEvent[] = [...me.events, ...weapons.events, ...devices.events, ...health.events].sort(
    (a, b) => a.t - b.t,
  );
  const duration = ps.duration;
  const phases: RoundPhases = { prepStart: 0, end: duration, ...me.phases };
  const ids = matchIdFromFile(file);
  return {
    schema: 1,
    ref: { file },
    matchId: opts.matchId ?? ids.matchId,
    roundIndex: opts.roundIndex ?? ids.roundIndex ?? header.roundNumber,
    file,
    header,
    players,
    attackerTeam: me.attackerTeam ?? attackerTeamOf(players),
    duration,
    phases,
    mapKey: mapByWorldId(header.worldId)?.key,
    site: me.site,
    events,
    clock: me.clock,
    tracks: pawns.tracks,
    devices: devices.devices,
    weapons: weapons.weapons,
    health: health.health,
    loadouts: loadouts.loadouts,
    misc: misc.misc,
    scoreboard: me.scoreboard,
    diagnostics: { warnings: ctx.warnings, decoders: reports },
  };
}

export interface ParsedMatch {
  summary: MatchSummary;
  rounds: RoundData[];
}

export async function parseMatchFolder(folder: string, opts: ParseOptions = {}): Promise<ParsedMatch> {
  const summary = await summarizeMatch(folder);
  const files = await listRoundFiles(folder);
  const rounds: RoundData[] = [];
  for (let i = 0; i < files.length; i++)
    rounds.push(await parseRound(files[i], { ...opts, roundIndex: i, matchId: summary.matchId }));
  return { summary, rounds };
}
