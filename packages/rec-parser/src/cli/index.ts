/**
 * `cli match <folder>` and `cli export <round.rec | folder> [out.json]`. OWNER: unit 05.
 *
 *   match <folder> [--json] [--names] [--cache <dir>] [--header-only]
 *       Parses every round and prints a readable summary: map / mode / final score / winner / result,
 *       a per-round table (attackers, winner, win reason, score, duration, kills, parse time) and the match
 *       stats per player (K/D/A, HS%, KOST, opening kills / deaths, trades, plants, defuses). `--json`
 *       prints the same report as JSON.
 *   export <round.rec | match folder> [out.json] [--names] [--pretty] [--cache <dir>]
 *       Writes the RoundData (or { summary, outcome, stats, rounds } for a folder) as JSON; typed arrays
 *       become plain arrays. Without out.json the JSON goes to stdout.
 * Player names are replaced by P<index> unless --names is given.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { type MatchParseOptions, type ParsedMatch, parseMatchFolder, parseRoundCached } from '../match';
import {
  anonymizeMatch,
  anonymizeRound,
  buildMatchReport,
  describeRound,
  fmtMs,
  formatMatchReport,
  toExportJson,
} from './format';

function flag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}
function opt(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

const HEADER_ONLY: MatchParseOptions['decoders'] = {
  possession: false,
  pawns: false,
  matchEvents: false,
  weapons: false,
  devices: false,
  health: false,
  loadouts: false,
  misc: false,
};

export async function matchCli(args: string[]): Promise<number> {
  args = [...args];
  const json = flag(args, '--json');
  const names = flag(args, '--names');
  const headerOnly = flag(args, '--header-only');
  const cache = opt(args, '--cache');
  const folder = args[0];
  if (!folder) {
    console.error(
      'usage: cli match <MatchReplay/Match-… folder> [--json] [--names] [--cache <dir>] [--header-only]',
    );
    return 2;
  }
  const quiet = json || !process.stderr.isTTY;
  const m = await parseMatchFolder(path.resolve(folder), {
    cache,
    decoders: headerOnly ? HEADER_ONLY : undefined,
    onRound: quiet
      ? undefined
      : ({ index, total, ms, cached }) =>
          process.stderr.write(`\r  round ${index + 1}/${total} ${fmtMs(ms)}${cached ? ' (cache)' : ''}   `),
  });
  if (!quiet) process.stderr.write('\r\x1b[K');
  if (!names) anonymizeMatch(m);
  const rep = buildMatchReport(m);
  console.log(json ? JSON.stringify(rep, null, 2) : formatMatchReport(rep));
  return 0;
}

export async function exportCli(args: string[]): Promise<number> {
  args = [...args];
  const names = flag(args, '--names');
  const pretty = flag(args, '--pretty');
  const cache = opt(args, '--cache');
  const [input, out] = args;
  if (!input) {
    console.error(
      'usage: cli export <round.rec | match folder> [out.json] [--names] [--pretty] [--cache <dir>]',
    );
    return 2;
  }
  const t0 = performance.now();
  const isDir = (await fs.stat(input)).isDirectory();
  // JSON is produced in parts (one per round for a folder) so a long match never builds one huge string
  let parts: Iterable<string>;
  let what: string;
  if (isDir) {
    const m: ParsedMatch = await parseMatchFolder(path.resolve(input), { cache });
    if (!names) anonymizeMatch(m);
    const head = toExportJson(
      { summary: m.summary, outcome: m.outcome, stats: m.stats, timings: m.timings },
      pretty,
    );
    parts = (function* () {
      yield `${head.slice(0, head.lastIndexOf('}')).trimEnd()},"rounds":[`;
      for (let i = 0; i < m.rounds.length; i++) yield (i ? ',' : '') + toExportJson(m.rounds[i], pretty);
      yield ']}';
    })();
    what = `${m.summary.matchId}: ${m.rounds.length} rounds, ${m.outcome?.finalScore.join('-')}`;
  } else {
    const r = await parseRoundCached(path.resolve(input), { cache });
    if (!names) anonymizeRound(r);
    parts = [toExportJson(r, pretty)];
    what = describeRound(r);
  }
  const t1 = performance.now();
  let bytes = 0;
  if (out) {
    await fs.mkdir(path.dirname(path.resolve(out)), { recursive: true });
    const fh = await fs.open(out, 'w');
    try {
      for (const p of parts) {
        bytes += Buffer.byteLength(p);
        await fh.write(p);
      }
    } finally {
      await fh.close();
    }
    const t2 = performance.now();
    console.log(what);
    console.log(
      `wrote ${out} (${(bytes / 1048576).toFixed(2)} MB) · parse ${fmtMs(t1 - t0)} · json+write ${fmtMs(t2 - t1)}`,
    );
  } else {
    for (const p of parts) process.stdout.write(p);
    process.stdout.write('\n');
    console.error(`${what} · parse ${fmtMs(t1 - t0)} · json ${fmtMs(performance.now() - t1)}`);
  }
  return 0;
}
