/**
 * `cli classids --old <gameDir> --old-index <file> [--new-index <file>] [--forges <regex>] [--candidates <file>]`
 * Compares the build at `--game` (new) with `--old` and prints the new → old class-id table for
 * `classIds.ts` (plus the raw pair statistics as JSON in `<out>/classids.json`). Candidates: a text file
 * of extra old-dialect hex values to look for inside payloads (default: none; every old header kind is
 * always a candidate). Default forges: every non-bank forge present in both builds.
 */
import fs from 'node:fs';
import path from 'node:path';
import { testEnv } from '@r6/shared/node';
import { hex } from './bytes';
import { collectClassIdPairs, resolveClassIdMap } from './classIdsDerive';
import { type CliContext, takeOpt } from './cliUtil';
import { openForge } from './forge';

const BANK = /(?:textures\d|_mesh\.forge$|meshshape|gidata|sound|wem)/i;

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const oldDir = takeOpt(args, '--old');
  const oldIndex = takeOpt(args, '--old-index');
  const newIndex = takeOpt(args, '--new-index') ?? testEnv().forgeIndex;
  const forgeRe = new RegExp(takeOpt(args, '--forges') ?? '.', 'i');
  const candFile = takeOpt(args, '--candidates');
  if (!oldDir || !oldIndex) {
    console.error(
      'usage: classids --old <gameDir> --old-index <file> [--new-index <file>] [--forges <regex>] [--candidates <file>]',
    );
    return 2;
  }
  const oodlePath = testEnv().oodleDll;
  const progress = (p: { done: number; total: number; forge: string }) =>
    process.stderr.write(`\rindexing ${p.done}/${p.total} ${p.forge.padEnd(60).slice(0, 60)}`);
  const oldForge = await openForge({
    gameDir: oldDir,
    indexPath: oldIndex,
    oodlePath,
    onIndexProgress: progress,
  });
  const newForge = await openForge({
    gameDir: ctx.gameDir,
    indexPath: newIndex,
    oodlePath,
    onIndexProgress: progress,
  });
  const oldNames = new Set(oldForge.index.forges.map((f) => f.name.toLowerCase()));
  const forges = newForge.index.forges
    .map((f) => f.name)
    .filter((n) => !BANK.test(n) && oldNames.has(n.toLowerCase()) && forgeRe.test(n));
  const candidates = candFile
    ? (fs.readFileSync(candFile, 'utf8').match(/0x[0-9a-f]{1,8}\b/gi) ?? []).map((s) => Number(s) >>> 0)
    : [];
  const t0 = performance.now();
  const stats = collectClassIdPairs(oldForge, newForge, {
    forges,
    candidates,
    onForge: (n, i, total) => process.stderr.write(`\r${i + 1}/${total} ${n.padEnd(60).slice(0, 60)}`),
  });
  const map = resolveClassIdMap(stats);
  process.stderr.write('\n');
  const out = ctx.out('classids');
  const json = (m: Map<number, Map<number, number>>) =>
    Object.fromEntries(
      [...m].map(([a, h]) => [hex(a), Object.fromEntries([...h].map(([b, n]) => [hex(b), n]))]),
    );
  fs.writeFileSync(
    path.join(out, 'classids.json'),
    JSON.stringify({ kinds: json(stats.kinds), markers: json(stats.markers) }, null, 1),
  );
  console.log(
    `// ${forges.length} forges, ${stats.pairs} shared resources (${stats.sameLength} same length), ${map.size} ids, ${Math.round(performance.now() - t0)} ms`,
  );
  const fmt = (n: number) => `0x${(n >>> 0).toString(16).padStart(8, '0')}`;
  for (const [n, o] of [...map].sort((a, b) => a[1] - b[1])) console.log(`  ${fmt(n)}, ${fmt(o)},`);
  return 0;
}
