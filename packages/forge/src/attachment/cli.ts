/**
 * `cli attachment …` — unit 55.
 *   attachment <uid…> [--uids-file f.json] [--out dir] [--force] [--tier N] [--preview]
 *       build AttachmentAssets into `<out>/attachments/<uid>/` and print one line per uid
 *   attachment inspect <uid…>   print the resolved chain (role, name, category, mount, bindings, skeleton nodes)
 *   attachment coverage --parts parts.json [--code <build,…>] [--skins] [--operators] [--limit N] [--json f]
 *       unit 129: build every replay weapon part of `parts.json` (rec-parser `cli weapon-parts`) with the app's
 *       path, validate the output, print one row per weapon and optic; `--operators`: also every game-data
 *       operator's own weapons (the character export). Exit 1 when anything fails.
 * `--uids-file`: JSON array of uids (e.g. every `Loadout.attachments[].uid` of a round).
 */
import fs from 'node:fs';
import { OPERATORS } from '@r6/game-data';
import { isAttachmentKey } from '@r6/shared';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { attachmentKey, buildAttachment, mountOf } from './build';
import {
  type CoverageWeapon,
  checkOperatorWeapons,
  checkParts,
  coverageRows,
  type OperatorWeaponCheck,
  type PartCheck,
} from './coverage';
import { hex8 } from './records';
import { mergeSkeletons, nodesInMount, resolveAttachment } from './resolve';

const r4 = (x: number) => x.toFixed(4);

export async function run(args: string[], ctx: CliContext): Promise<number> {
  if (args[0] === 'coverage') return coverage(args.slice(1), ctx);
  const force = takeFlag(args, '--force');
  const previews = takeFlag(args, '--preview');
  const tierOpt = Number(takeOpt(args, '--tier') ?? 2);
  const tier = Number.isFinite(tierOpt) ? Math.max(0, Math.min(4, Math.round(tierOpt))) : 2;
  const uidsFile = takeOpt(args, '--uids-file');
  const [sub, ...rest] = args;
  const listed = [...(sub && sub !== 'inspect' ? [sub] : []), ...rest];
  if (uidsFile) listed.push(...(JSON.parse(fs.readFileSync(uidsFile, 'utf8')) as string[]));
  // unit 85: `<uid>-<equipped skin record>` builds with the replay's skin
  const uids = [...new Set(listed.map(attachmentKey))].filter((u) => isAttachmentKey(u));
  if (!uids.length) {
    console.error('usage: attachment <uid…> | inspect <uid…> [--uids-file f.json] [--out dir] [--preview]');
    return 2;
  }
  const forge = await ctx.forge();
  if (sub === 'inspect') {
    for (const u of uids) {
      const r = resolveAttachment(forge, BigInt(u.split('-')[0]));
      const mount = mountOf(r.bindings, r.role);
      console.log(
        `${u}: ${r.role} kind ${r.kind !== undefined ? hex8(r.kind) : '-'} name ${JSON.stringify(r.name ?? '')} category ${r.category ?? '-'} mount ${mount !== undefined ? hex8(mount) : '-'} skin ${r.skin?.skin ?? '-'} bindings ${r.bindings.length} moved ${r.movedEntities}${r.error ? ` error: ${r.error}` : ''}`,
      );
      for (const b of r.bindings)
        console.log(
          `  binding mesh ${b.meshUid} bones ${b.bones.map((x) => hex8(x.hash)).join(',')} mats ${b.materialUids.join(',')}`,
        );
      const nodes = mount !== undefined ? nodesInMount(r.skeletons, mount) : new Map();
      for (const [h, x] of nodes) console.log(`  node ${hex8(h)} @ ${x.p.map(r4).join(',')}`);
      if (r.weaponItem !== undefined) {
        console.log(`  weapon item ${r.weaponItem} bindings ${r.weaponModel?.bindings.length ?? 0}`);
        for (const [h, x] of mergeSkeletons(r.weaponSkeletons ?? []))
          console.log(`  socket ${hex8(h)} @ ${x.p.map(r4).join(',')} q ${x.q.map(r4).join(',')}`);
      }
    }
    return 0;
  }
  const out = ctx.out('55');
  const jobCtx = {
    forge,
    cacheDir: out,
    jobId: 'cli',
    kind: 'attachments' as const,
    force,
    textureTier: tier,
    progress: () => {},
    log: (m: string) => console.error(m),
  };
  for (const u of uids) {
    const a = await buildAttachment(jobCtx, u, { previews });
    const s = a.sight;
    console.log(
      `${u}: ${a.role} ${JSON.stringify(a.name ?? '')}${a.none ? ' (none)' : ''} mount ${a.mount ?? '-'} ${a.model ? `${a.model.triangles}t/${a.model.primitives}p skin ${a.model.skin ?? '-'}` : 'no model'}${s ? ` sight ${s.category ?? '-'} x${s.magnification ?? '?'} aim ${s.aim?.map(r4).join(',') ?? '-'} reticles ${s.reticles.length} lenses ${s.lenses.length}` : ''}${a.weapon ? ` weapon ${a.weapon.itemUid} sockets ${Object.keys(a.weapon.sockets).length} iron ${a.weapon.ironAim?.map(r4).join(',') ?? '-'}` : ''}${a.equippedSkin ? ` equipped ${a.equippedSkin.applied ? `applied ${a.equippedSkin.applied}` : `missing ${a.equippedSkin.missing ?? '-'}`}${a.equippedSkin.dressing ? ` dressing ${a.equippedSkin.dressing}` : ''}` : ''}${a.error ? ` error: ${a.error}` : ''}`,
    );
  }
  console.log(`→ ${out}`);
  return 0;
}

/** `attachment coverage` (unit 129). */
async function coverage(args: string[], ctx: CliContext): Promise<number> {
  const partsFile = takeOpt(args, '--parts');
  const codes = takeOpt(args, '--code')?.split(',').map(Number);
  const skins = takeFlag(args, '--skins');
  const operators = takeFlag(args, '--operators');
  const limit = Number(takeOpt(args, '--limit') ?? 0);
  const jsonFile = takeOpt(args, '--json');
  const tierOpt = Number(takeOpt(args, '--tier') ?? 2);
  if (!partsFile && !operators) {
    console.error(
      'usage: attachment coverage --parts parts.json [--code <build,…>] [--skins] [--operators] [--limit N] [--json f]',
    );
    return 2;
  }
  const forge = await ctx.forge();
  const reads0 = forge.reader.readErrors.count;
  let weapons: CoverageWeapon[] = [];
  if (partsFile) {
    const doc = JSON.parse(fs.readFileSync(partsFile, 'utf8')) as { weapons?: CoverageWeapon[] };
    weapons = (doc.weapons ?? []).filter((w) => !codes || codes.includes(w.code));
    if (limit > 0) weapons = weapons.slice(0, limit);
  }
  const out = ctx.out('129');
  const t0 = performance.now();
  const parts = new Map<string, PartCheck>();
  if (weapons.length) {
    const jobCtx = {
      forge,
      cacheDir: out,
      jobId: 'cli',
      kind: 'attachments' as const,
      force: true,
      textureTier: Number.isFinite(tierOpt) ? Math.max(0, Math.min(4, Math.round(tierOpt))) : 2,
      progress: () => {},
      log: () => {},
    };
    const res = await checkParts(jobCtx, weapons, {
      skins,
      onPart: (c, done, total) => {
        if (done % 25 === 0 || done === total) process.stderr.write(`\r${done}/${total} parts`);
        if (c.verdict === 'fail') process.stderr.write(`\n${c.expected} ${c.key}: ${c.error}\n`);
      },
    });
    for (const [k, v] of res) parts.set(k, v);
    process.stderr.write('\n');
  }
  const rows = coverageRows(weapons, parts, skins);
  const counts = { ok: 0, empty: 0, fail: 0 };
  for (const c of parts.values()) counts[c.verdict]++;
  const pad = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s.padEnd(n));
  if (rows.length) {
    console.log(
      `${pad('weapon / optic', 44)} ${pad('kind', 6)} ${'loadouts'.padStart(8)} ok empty fail  error`,
    );
    for (const r of rows)
      console.log(
        `${pad(r.what, 44)} ${pad(r.kind, 6)} ${String(r.loadouts).padStart(8)} ${String(r.ok).padStart(2)} ${String(r.empty).padStart(5)} ${String(r.fail).padStart(4)}  ${r.errors.join('; ')}`,
      );
  }
  let ops: OperatorWeaponCheck[] = [];
  if (operators) {
    const list = OPERATORS.filter((o) => o.heroNames?.length).map((o) => ({
      name: o.name,
      heroName: o.heroNames?.[0] as string,
    }));
    ops = checkOperatorWeapons(forge, list);
    const bad = ops.filter((o) => o.verdict === 'fail');
    console.log(
      `operator weapons: ${list.length} operators, ${ops.length} slots: ok ${ops.filter((o) => o.verdict === 'ok').length}, other item ${ops.filter((o) => o.verdict === 'empty').length}, fail ${bad.length}`,
    );
    for (const o of bad) console.log(`  ${o.operator} slot ${o.slot} item ${o.itemUid}: ${o.error}`);
  }
  const reads = forge.reader.readErrors.count - reads0;
  console.log(
    `parts: ${parts.size} (ok ${counts.ok}, empty ${counts.empty}, fail ${counts.fail}) of ${weapons.length} loadout weapons in ${Math.round((performance.now() - t0) / 1000)} s; forge read errors ${reads}${reads ? ` (first: ${forge.reader.readErrors.first})` : ''} → ${out}`,
  );
  if (jsonFile)
    fs.writeFileSync(
      jsonFile,
      JSON.stringify(
        { gameDir: ctx.gameDir, codes, skins, counts, rows, parts: [...parts.values()], operators: ops },
        null,
        1,
      ),
    );
  return counts.fail || ops.some((o) => o.verdict === 'fail') || reads ? 1 : 0;
}
