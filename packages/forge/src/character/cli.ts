/**
 * `cli character …` — OWNER: unit 13.
 *   character <heroName…> [--out <dir>] [--force] [--tier N] [--no-preview]
 *       build CharacterAssets into `<out>/characters/<heroName>/` (+ preview_front/side.png)
 *   character list            operator records in datapc64.forge (name uid → record count)
 *   character inspect <heroName>   print the resolved chain (items, models, bindings, skeletons)
 * heroName = replay header `heroname` (decimal or 0x hex), e.g. 423855929 (Thermite).
 */
import path from 'node:path';
import { hex } from '../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { buildCharacter, collectModel, operatorIndex, resolveOperator } from './index';

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const force = takeFlag(args, '--force');
  const noPreview = takeFlag(args, '--no-preview');
  const tierOpt = Number(takeOpt(args, '--tier') ?? 2);
  const tier = Number.isFinite(tierOpt) ? Math.max(0, Math.min(4, Math.round(tierOpt))) : 2;
  const [sub, ...rest] = args;
  if (!sub) {
    console.error(
      'usage: character <heroName…> | list | inspect <heroName> [--out dir] [--force] [--tier N]',
    );
    return 2;
  }
  const forge = await ctx.forge();
  if (sub === 'list') {
    const idx = operatorIndex(forge);
    const byName = new Map<string, number>();
    for (const e of idx)
      if (e.nameUid) byName.set(e.nameUid.toString(), (byName.get(e.nameUid.toString()) ?? 0) + 1);
    console.log(`${idx.length} operator records, ${byName.size} distinct names`);
    for (const [n, c] of [...byName].sort((a, b) => b[1] - a[1]))
      console.log(`  ${n.padStart(14)}  ${c} records`);
    return 0;
  }
  if (sub === 'inspect') {
    for (const h of rest) {
      const op = resolveOperator(forge, h);
      if (!op) {
        console.log(`${h}: no operator record`);
        continue;
      }
      console.log(`${h}: operator ${hex(op.operatorUid)} (+${op.alternatives.length} variants)`);
      for (const it of op.items) {
        console.log(
          `  slot ${String(it.slot).padStart(2)} item ${hex(it.itemUid)} kind ${it.itemKind ? hex(it.itemKind) : '-'} appearance ${it.appearanceUid ? hex(it.appearanceUid) : '-'} groups ${it.groups.map((g) => g.length).join('')}`,
        );
        for (const [gi, g] of it.groups.entries()) {
          if (!g.length || (gi !== 0 && gi !== 2)) continue;
          const m = collectModel(forge, g);
          for (const b of m.bindings)
            console.log(
              `      g${gi} binding ${hex(b.uid)} bones ${b.bones.length} mesh ${b.meshUid ? hex(b.meshUid) : '-'} materials ${b.materialUids.length}`,
            );
          for (const s of m.skeletons)
            console.log(`      g${gi} skeleton ${hex(s.uid)} nodes ${s.nodes.length}`);
        }
      }
    }
    return 0;
  }
  const heroes = [sub, ...rest];
  const out = ctx.out('13');
  let failed = 0;
  for (const h of heroes) {
    try {
      const asset = await buildCharacter(
        {
          forge,
          cacheDir: out,
          jobId: 'cli',
          kind: 'characters',
          key: heroes.join(','),
          force,
          textureTier: tier,
          progress: () => {},
          log: (m) => console.log(m),
        },
        h,
        { previews: !noPreview },
      );
      const hips = asset.skeleton.bones.find((b) => b.name === 'Hips');
      console.log(
        `  → ${path.join(out, 'characters', asset.heroName)}: bones ${asset.skeleton.bones.length} (body joints ${asset.body?.bones ?? '-'}) Hips z ${hips?.bindPos?.[2].toFixed(3) ?? '-'} weapons ${asset.weapons.length} sockets ${Object.values(asset.sockets).join(',')}`,
      );
    } catch (e) {
      failed++;
      console.error(`${h}: ${(e as Error).message}`);
    }
  }
  return failed ? 1 : 0;
}
