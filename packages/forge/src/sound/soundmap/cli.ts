/**
 * `cli soundmap [--synthetic] [--names <wwnames.txt>] [--cache <dir>] [--list]` — OWNER: unit 17.
 * Builds the SoundMap (real install via unit 14's media index, or the synthetic install), prints the
 * weapon bank classification (by name and by structure) and category coverage, and writes
 * `soundmap.json` to the output dir (`--out` or %TEMP%/r6-e2e/17).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SoundMap } from '@r6/shared';
import type { JobContext } from '../../contracts';
import { type CliContext, takeFlag, takeOpt } from '../../core/cliUtil';
import { buildMediaIndex } from '../media';
import { buildSoundMapFrom } from './build';
import { parseNameList } from './fnv';
import { buildSoundMap } from './index';
import { createSyntheticProvider } from './synthetic';
import { classifyBankNames, parseWeaponBankName, weaponEntries } from './weapons';

function fmtCounts(c: Record<string, number>): string {
  const total = Object.entries(c)
    .filter(([k]) => k !== 'skins')
    .reduce((a, [, v]) => a + v, 0);
  return `${total} (${Object.entries(c)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(', ')})`;
}

export function printReport(map: SoundMap, out: (s: string) => void = console.log): void {
  const s = map.stats;
  if (!s) return;
  out(`banks: ${s.banks.total} listed, ${s.banks.loaded} loaded, ${s.banks.weapon} weapon banks named`);
  out(`weapon banks by name (install): ${fmtCounts(s.weaponBanksByName)}`);
  const w = s.weaponBanks;
  out(
    `weapon banks by structure: ${w.classified}/${w.loaded} classified · 3P single ${w.npcSingle} · 3P auto ${w.npcAuto} · suppressed ${w.npcSilenced} · 1P ${w.player} · reload ${w.reload}`,
  );
  if (w.unclassified.length) out(`  unclassified: ${w.unclassified.join(', ')}`);
  out(`categories: ${s.categories.covered}/${s.categories.total} covered`);
  if (s.categories.missing.length) out(`  missing: ${s.categories.missing.join(', ')}`);
  out(
    `recipes: ${s.recipes} · weapons: ${Object.keys(map.weapons).length} · names: ${Object.keys(map.weaponNameToKey).length}`,
  );
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const synthetic = takeFlag(args, '--synthetic');
  const list = takeFlag(args, '--list');
  const namesFile = takeOpt(args, '--names');
  const cacheOpt = takeOpt(args, '--cache');
  const outDir = ctx.out('17');
  const names = namesFile ? parseNameList(fs.readFileSync(namesFile, 'utf8')) : undefined;

  const curated = classifyBankNames(weaponEntries().map((e) => e.bankName));
  console.log(`weapon banks by name (curated table, ${weaponEntries().length} rows): ${fmtCounts(curated)}`);
  if (names) {
    const listed = [...names.values()].filter((n) => parseWeaponBankName(n));
    console.log(
      `weapon banks by name (${path.basename(namesFile as string)}): ${fmtCounts(classifyBankNames(listed))}`,
    );
  }

  const t0 = performance.now();
  let map: SoundMap;
  if (synthetic) {
    map = await buildSoundMapFrom(createSyntheticProvider(), { names });
  } else {
    const forge = await ctx.forge();
    const media = await buildMediaIndex(forge);
    console.log(
      `media index: ${media.banks.length} banks, ${media.media.length} media (in-memory ${media.stats.inMemory}, riff ${media.stats.riff})`,
    );
    const job: JobContext = {
      forge,
      cacheDir: cacheOpt ?? outDir,
      jobId: 'cli-soundmap',
      kind: 'sound',
      textureTier: 0,
      progress: (p) =>
        process.stderr.write(
          `\r${p.phase} ${p.done}/${p.total} ${(p.message ?? '').padEnd(48).slice(0, 48)}`,
        ),
      log: (m) => console.log(m),
    };
    map = await buildSoundMap(job, media, { names });
    process.stderr.write('\n');
  }
  printReport(map);
  if (list) {
    for (const [k, w] of Object.entries(map.weapons).sort(([a], [b]) => a.localeCompare(b))) {
      const roles = [
        w.npc.single && 'npc1',
        w.npc.auto && 'npcA',
        (w.npc.silencedSingle || w.npc.silencedAuto) && 'sil',
        (w.player?.single || w.player?.auto) && '1P',
        w.reload?.length && `rl${w.reload.length}`,
      ].filter(Boolean);
      console.log(
        `  ${k.padEnd(24)} ${(w.bankName ?? '').padEnd(44)} ${roles.join(' ')}${w.cadence ? ` ${Math.round(60 / w.cadence)} rpm` : ''}`,
      );
    }
  }
  const file = path.join(outDir, synthetic ? 'soundmap.synthetic.json' : 'soundmap.json');
  fs.writeFileSync(file, JSON.stringify(map, null, 1));
  console.log(`→ ${file} (${Math.round(performance.now() - t0)} ms)`);
  return 0;
}
