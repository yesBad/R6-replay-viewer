/**
 * `cli match <folder>` and `cli export <round.rec> <out.json>`. OWNER: unit 05.
 * SCAFFOLD: prints a summary / writes a JSON export (typed arrays → plain arrays).
 */

import { summarizeMatch } from '../core/summary';
import { parseRound } from '../match';

export async function matchCli(args: string[]): Promise<number> {
  const folder = args[0];
  if (!folder) {
    console.error('usage: cli match <MatchReplay/Match-… folder>');
    return 2;
  }
  const s = await summarizeMatch(folder);
  console.log(
    JSON.stringify(
      {
        matchId: s.matchId,
        map: s.mapName,
        worldId: s.worldId,
        rounds: s.rounds.length,
        finalScore: s.finalScore,
        result: s.result,
        winners: s.rounds.map((r) => r.winnerTeam),
      },
      null,
      2,
    ),
  );
  return 0;
}

function toPlain(_k: string, v: unknown) {
  if (ArrayBuffer.isView(v) && !(v instanceof DataView)) return Array.from(v as unknown as ArrayLike<number>);
  return v;
}

export async function exportCli(args: string[]): Promise<number> {
  const [file, out] = args;
  if (!file) {
    console.error('usage: cli export <round.rec> [out.json]');
    return 2;
  }
  const r = await parseRound(file);
  const json = JSON.stringify(r, toPlain);
  if (out) {
    const fs = await import('node:fs/promises');
    await fs.writeFile(out, json);
    console.log(`wrote ${out} (${json.length} bytes)`);
  } else console.log(json);
  return 0;
}
