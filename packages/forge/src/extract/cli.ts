/**
 * `cli ui …` — OWNER: unit 07. Runs the UI job against the install into `--out <dir>` (the cache dir).
 *   ui [--out <dir>] [--force] [--only fonts,operators,icons] [--uids a,b,…] [--sheet] [--json]
 *     --only    run only these parts            --uids   only these operator image uids (skip the scan)
 *     --sheet   also write <out>/operators-icons.png / operators-portraits.png contact sheets
 */
import fs from 'node:fs';
import path from 'node:path';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { decodePng, writePng } from '../core/png';
import type { HeroImages } from '../operator';
import { runUiJob } from './index';
import { contactSheet, type SheetImage } from './sheet';

function writeSheets(out: string, manifest: Awaited<ReturnType<typeof runUiJob>>): string[] {
  const icons: SheetImage[] = [];
  const portraits: SheetImage[] = [];
  for (const { tiers } of Object.values(manifest.operators)) {
    const big = tiers[tiers.length - 1];
    if (!big) continue;
    const rel = decodeURIComponent(big.url.replace(/^r6asset:\/\/cache\//, ''));
    const img = decodePng(fs.readFileSync(path.join(out, rel)));
    (img.width === img.height ? icons : portraits).push(img);
  }
  const files: string[] = [];
  if (icons.length) {
    const s = contactSheet(icons, { cell: 72, cols: 16 });
    files.push(path.join(out, 'operators-icons.png'));
    writePng(files[files.length - 1], s.rgba, s.width, s.height);
  }
  if (portraits.length) {
    const s = contactSheet(portraits, { cell: 120, cols: 16 });
    files.push(path.join(out, 'operators-portraits.png'));
    writePng(files[files.length - 1], s.rgba, s.width, s.height);
  }
  return files;
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const force = takeFlag(args, '--force');
  const sheet = takeFlag(args, '--sheet');
  const json = takeFlag(args, '--json');
  const only = takeOpt(args, '--only')
    ?.split(',')
    .map((s) => s.trim());
  const uids = takeOpt(args, '--uids')
    ?.split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const out = ctx.out('ui');
  const forge = await ctx.forge();
  let heroes: HeroImages[] = [];
  const t0 = performance.now();
  const manifest = await runUiJob(
    {
      forge,
      cacheDir: out,
      jobId: 'cli',
      kind: 'ui',
      force,
      textureTier: 4,
      progress: (p) =>
        process.stderr.write(
          `\r[${p.phase}] ${p.done}/${p.total} ${(p.message ?? '').padEnd(50).slice(0, 50)}`,
        ),
      log: (m) => process.stderr.write(`\n${m}\n`),
    },
    {
      fonts: !only || only.includes('fonts'),
      operators: !only || only.includes('operators'),
      icons: !only || only.includes('icons'),
      onlyUids: uids,
      onHeroes: (h) => {
        heroes = h;
      },
    },
  );
  process.stderr.write('\n');
  const ops = Object.entries(manifest.operators);
  const tierCount = ops.reduce((s, [, o]) => s + o.tiers.length, 0);
  console.log(`ui → ${path.join(out, 'ui', 'manifest.json')} in ${Math.round(performance.now() - t0)} ms`);
  console.log(`fonts: ${manifest.fonts.length}`);
  for (const f of manifest.fonts)
    console.log(`  ${f.family.padEnd(24)} ${f.weight} ${f.style.padEnd(6)} ${f.file}`);
  if (heroes.length)
    console.log(
      `hero records: ${heroes.length} (with icon ${heroes.filter((h) => h.roleImage).length}, with portrait ${
        heroes.filter((h) => h.rolePortrait).length
      })`,
    );
  console.log(`operator images: ${ops.length} (${tierCount} PNG tiers)`);
  const sizes = new Map<string, number>();
  for (const [, o] of ops) {
    const k = o.tiers.map((t) => `${t.w}x${t.h}`).join('+');
    sizes.set(k, (sizes.get(k) ?? 0) + 1);
  }
  for (const [k, n] of [...sizes].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(24)} ${n}`);
  console.log(
    `icons: ${Object.keys(manifest.icons).length}, map art: ${Object.keys(manifest.mapArt).length}`,
  );
  if (sheet) for (const f of writeSheets(out, manifest)) console.log(`sheet → ${f}`);
  if (json) console.log(JSON.stringify(manifest, null, 2));
  return 0;
}
