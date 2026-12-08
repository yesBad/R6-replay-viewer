/**
 * `cli attachment …` — unit 55.
 *   attachment <uid…> [--uids-file f.json] [--out dir] [--force] [--tier N] [--preview]
 *       build AttachmentAssets into `<out>/attachments/<uid>/` and print one line per uid
 *   attachment inspect <uid…>   print the resolved chain (role, name, category, mount, bindings, skeleton nodes)
 * `--uids-file`: JSON array of uids (e.g. every `Loadout.attachments[].uid` of a round).
 */
import fs from 'node:fs';
import { isAttachmentKey } from '@r6/shared';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { attachmentKey, buildAttachment, mountOf } from './build';
import { hex8 } from './records';
import { mergeSkeletons, nodesInMount, resolveAttachment } from './resolve';

const r4 = (x: number) => x.toFixed(4);

export async function run(args: string[], ctx: CliContext): Promise<number> {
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
