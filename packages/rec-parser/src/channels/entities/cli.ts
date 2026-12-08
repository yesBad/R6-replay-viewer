/**
 * `cli calibrate-eye [<match folder | .rec>…] [--edge] [--json]` — eye height per stance (and lean
 * offset) from kill aim over the corpus (default: docs/research/test-corpus.json). OWNER: unit 03.
 * Prints counts and angles only — never player names.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { KillEvent } from '@r6/shared';
import { corpus, corpusRounds, testEnv } from '@r6/shared/node';
import type { DecodeContext } from '../../contracts';
import { PacketStream } from '../../core/PacketStream';
import { identityFromKV, profileFor } from '../../core/profiles';
import { headerFromKV, listRoundFiles } from '../../core/summary';
import { decodePossession } from '../possession';
import { decodeMatchEvents } from '../properties';
import {
  aimSummary,
  CHEST_FRACTION,
  calibrateEye,
  DEFAULT_EYE,
  type EyeModel,
  type KillPair,
  type KillRef,
  killAimSamples,
  killFeedProbe,
} from './calibrate';
import { decodePawns } from './index';

export interface RoundPairs {
  file: string;
  players: number;
  attributed: number;
  kills: number;
  killSource: 'matchEvents' | 'probe' | 'none';
  pairs: KillPair[];
}

/** Fresh decode context from a round's header, with its version profile (shared by the CLI and the R6_REAL tests). */
export function roundContext(ps: PacketStream): DecodeContext {
  const { header, players } = headerFromKV(ps.header);
  return {
    header,
    players,
    playerIndexById: Object.fromEntries(players.map((p) => [p.playerId, p.index])),
    pawnToPlayer: {},
    playerEntityToPlayer: {},
    warnings: [],
    profile: profileFor(identityFromKV(ps.header, ps.container.containerVersion)),
  };
}

/** Decode one round and pair every kill with the killer's and victim's tracks. */
export async function roundKillPairs(file: string): Promise<RoundPairs> {
  const ps = await PacketStream.open(file);
  const ctx = roundContext(ps);
  Object.assign(ctx.pawnToPlayer, decodePossession(ps, ctx).pawnToPlayer);
  const { tracks } = decodePawns(ps, ctx);
  let kills: KillRef[] = [];
  let killSource: RoundPairs['killSource'] = 'none';
  try {
    kills = decodeMatchEvents(ps, ctx)
      .events.filter((e): e is KillEvent => e.kind === 'kill')
      .map((e) => ({ t: e.t, killer: e.killer, victim: e.victim, headshot: e.headshot }));
    if (kills.length) killSource = 'matchEvents';
  } catch {
    kills = [];
  }
  if (!kills.length) {
    kills = killFeedProbe(ps, ctx.players);
    if (kills.length) killSource = 'probe';
  }
  const byIndex = new Map(tracks.map((t) => [t.playerIndex, t]));
  const pairs: KillPair[] = [];
  for (const k of kills) {
    if (k.killer === undefined || k.killer === k.victim) continue;
    const killer = byIndex.get(k.killer);
    const victim = byIndex.get(k.victim);
    if (killer && victim) pairs.push({ killer, victim, kill: k });
  }
  return {
    file,
    players: ctx.players.length,
    attributed: tracks.filter((t) => t.t.length > 0).length,
    kills: kills.length,
    killSource,
    pairs,
  };
}

/** Rounds named on the command line (match folders or .rec files), or the corpus. */
export async function resolveRounds(args: string[], edge = false): Promise<string[]> {
  if (!args.length) return corpus(edge).flatMap((m) => corpusRounds(m));
  const out: string[] = [];
  for (const a of args) {
    const p = fs.existsSync(a) ? a : path.join(testEnv().replayDir, a);
    if (!fs.existsSync(p)) {
      console.error(`calibrate-eye: skipping missing path argument #${args.indexOf(a) + 1}`);
      continue;
    }
    if (fs.statSync(p).isDirectory()) out.push(...(await listRoundFiles(p)));
    else out.push(p);
  }
  return out;
}

const f2 = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '–');

function fmtModel(m: EyeModel): string {
  return `stand ${f2(m.height[0])} / crouch ${f2(m.height[1])} / prone ${f2(m.height[2])} m; lean L ${f2(m.lean[1])} / R ${f2(m.lean[2])} m`;
}

export async function calibrateEyeCli(args: string[]): Promise<number> {
  const a = [...args];
  const take = (flag: string) => {
    const i = a.indexOf(flag);
    if (i < 0) return false;
    a.splice(i, 1);
    return true;
  };
  const edge = take('--edge');
  const json = take('--json');
  const files = await resolveRounds(a, edge);
  if (!files.length) {
    console.error(
      'calibrate-eye: no rounds (pass match folders / .rec files, or set R6_REPLAY_DIR for the corpus)',
    );
    return 2;
  }
  const t0 = performance.now();
  const rounds: RoundPairs[] = [];
  let failed = 0;
  for (const [k, f] of files.entries()) {
    try {
      rounds.push(await roundKillPairs(f));
    } catch (e) {
      failed++;
      console.error(`calibrate-eye: round #${k + 1} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (!rounds.length) {
    console.error('calibrate-eye: every round failed to decode');
    return 1;
  }
  const pairs = rounds.flatMap((r) => r.pairs);
  const before = aimSummary(killAimSamples(pairs, DEFAULT_EYE));
  const cal = calibrateEye(pairs, DEFAULT_EYE);
  const after = aimSummary(killAimSamples(pairs, cal.model));
  const sources = rounds.reduce<Record<string, number>>((acc, r) => {
    acc[r.killSource] = (acc[r.killSource] ?? 0) + 1;
    return acc;
  }, {});
  const fullyAttributed = rounds.filter((r) => r.attributed === r.players).length;
  if (json) {
    console.log(
      JSON.stringify(
        {
          rounds: rounds.length,
          failed,
          kills: rounds.reduce((s, r) => s + r.kills, 0),
          pairs: pairs.length,
          killSources: sources,
          fullyAttributed,
          model: cal.model,
          perStance: cal.perStance,
          perLean: cal.perLean,
          before,
          after,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  console.log(
    `calibrate-eye: ${rounds.length} rounds${failed ? ` (${failed} failed)` : ''}, ${pairs.length} kills with both tracks (kill source: ${Object.entries(
      sources,
    )
      .map(([k, v]) => `${k} ${v}`)
      .join(
        ', ',
      )}), ${fullyAttributed}/${rounds.length} rounds with every header player attributed, ${Math.round(
      performance.now() - t0,
    )} ms`,
  );
  console.log('');
  console.log('stance   kills  source  eye height (m)  prior (m)  median aim (deg)  implied h p50 (m)');
  ['stand', 'crouch', 'prone'].forEach((name, st) => {
    const s = cal.perStance[st];
    console.log(
      `${name.padEnd(8)} ${String(s.n).padStart(5)}  ${s.source.padEnd(6)}  ${f2(cal.model.height[st]).padStart(14)}  ${f2(DEFAULT_EYE.height[st]).padStart(9)}  ${f2(s.medianAngle).padStart(16)}  ${f2(s.impliedMedian).padStart(17)}`,
    );
  });
  console.log('');
  console.log('lean     kills  lateral offset (m, + = right)');
  ['none', 'left(1)', 'right(2)'].forEach((name, l) => {
    const s = cal.perLean[l];
    console.log(`${name.padEnd(8)} ${String(s.n).padStart(5)}  ${f2(s.median).padStart(8)}`);
  });
  console.log('');
  console.log('kill aim (deg)        chest p50  p75   p90   | target p50  p75   p90   | chest <10°');
  for (const [name, s] of [
    ['prior', before],
    ['calibrated', after],
  ] as const)
    console.log(
      `${name.padEnd(20)}  ${f2(s.chest.p50).padStart(8)} ${f2(s.chest.p75).padStart(5)} ${f2(s.chest.p90).padStart(5)} | ${f2(
        s.target.p50,
      ).padStart(
        9,
      )} ${f2(s.target.p75).padStart(5)} ${f2(s.target.p90).padStart(5)} | ${(100 * s.under10).toFixed(0)}%`,
    );
  console.log('');
  console.log(`model: ${fmtModel(cal.model)}`);
  console.log(
    `(chest = victim feet + ${CHEST_FRACTION.toFixed(3)} × eye height; target = head for headshots, chest otherwise)`,
  );
  return 0;
}
