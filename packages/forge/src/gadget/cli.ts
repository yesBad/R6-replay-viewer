/**
 * `cli gadget …` — unit 36.
 *   gadget <uid…> [--uids-file f.json] [--out dir] [--force] [--tier N] [--no-preview]
 *       build GadgetAssets into `<out>/gadgets/<uid>/` (+ preview.png) and print one line per uid
 *   gadget inspect <uid…>      print the resolved chain (item, appearance, prefabs, parts)
 *   gadget sheet <uid…> [--uids-file f.json] [--out dir] [--name sheet]
 *       contact sheet of the built previews with name / category / triangle captions
 * `--uids-file`: JSON array of uids, or of `{ key: "<kind>|<uid>" }` rows (a corpus survey).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { GadgetAsset } from '@r6/shared';
import { fitSize, renderSheet, resizeRgba, sheetLayout } from '../catalog/sheet';
import { hex } from '../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { decodePng, writePng } from '../core/png';
import { forgeWorldSource } from '../world/source';
import { buildGadget, gadgetKey } from './build';
import type { GadgetHints } from './names';
import { resolveGadget } from './resolve';

function readUids(file: string | undefined): { uid: string; hints: GadgetHints }[] {
  if (!file) return [];
  const rows = JSON.parse(fs.readFileSync(file, 'utf8')) as (string | { key: string; gadget?: string })[];
  const out: { uid: string; hints: GadgetHints }[] = [];
  for (const r of rows) {
    if (typeof r === 'string') out.push({ uid: r, hints: {} });
    else {
      const [kind, uid] = r.key.split('|');
      out.push({ uid, hints: { deviceKind: kind as GadgetHints['deviceKind'], gadget: r.gadget } });
    }
  }
  return out;
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const force = takeFlag(args, '--force');
  const noPreview = takeFlag(args, '--no-preview');
  const tierOpt = Number(takeOpt(args, '--tier') ?? 2);
  const tier = Number.isFinite(tierOpt) ? Math.max(0, Math.min(4, Math.round(tierOpt))) : 2;
  const uidsFile = takeOpt(args, '--uids-file');
  const sheetName = takeOpt(args, '--name') ?? 'sheet';
  const [sub, ...rest] = args;
  const listed = [...(sub && sub !== 'inspect' && sub !== 'sheet' ? [sub] : []), ...rest].map((uid) => ({
    uid,
    hints: {} as GadgetHints,
  }));
  const seen = new Set<string>();
  const items = [...listed, ...readUids(uidsFile)].filter((x) => {
    const k = gadgetKey(x.uid);
    if (k === '0' || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  if (!items.length) {
    console.error('usage: gadget <uid…> | inspect <uid…> | sheet <uid…> [--uids-file f.json] [--out dir]');
    return 2;
  }
  const out = ctx.out('36');

  if (sub === 'sheet') {
    const thumb = 192;
    const cells: { image?: ReturnType<typeof decodePng>; captions: string[] }[] = [];
    for (const { uid } of items) {
      const dir = path.join(out, 'gadgets', gadgetKey(uid));
      let asset: GadgetAsset | undefined;
      try {
        asset = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as GadgetAsset;
      } catch {
        asset = undefined;
      }
      let image: ReturnType<typeof decodePng> | undefined;
      try {
        const png = decodePng(new Uint8Array(fs.readFileSync(path.join(dir, 'preview.png'))));
        const f = fitSize(png.width, png.height, thumb, 1);
        image = resizeRgba(png, f.w, f.h);
      } catch {
        image = undefined;
      }
      const m = asset?.model;
      cells.push({
        image,
        captions: [
          uid,
          `${asset?.info.name ?? '?'}`.slice(0, 30),
          `${asset?.info.category ?? '-'} ${m ? `${m.triangles}t ${m.from}${m.skinned ? ' skin' : ''}` : (asset?.error ?? 'missing').slice(0, 22)}`,
        ],
      });
    }
    const perSheet = 64;
    for (let s = 0; s * perSheet < cells.length; s++) {
      const part = cells.slice(s * perSheet, (s + 1) * perSheet);
      const layout = sheetLayout(part.length, {
        thumb,
        perSheet,
        captionLines: 3,
        scale: 2,
        captionChars: 30,
        headerLines: 1,
      });
      const img = renderSheet(part, layout, thumb, 2, [
        `gadgets ${s * perSheet + 1}-${s * perSheet + part.length} of ${cells.length}`,
      ]);
      const file = path.join(out, `${sheetName}-${s + 1}.png`);
      writePng(file, img.rgba, img.width, img.height);
      console.log(`sheet → ${file}`);
    }
    return 0;
  }

  const forge = await ctx.forge();
  if (sub === 'inspect') {
    const src = forgeWorldSource(forge);
    for (const { uid } of items) {
      const g = resolveGadget(src, BigInt(gadgetKey(uid)));
      console.log(
        `${uid}: kind ${g.kind !== undefined ? hex(g.kind) : '-'} appearance ${g.appearanceUid ?? '-'} category ${g.categoryUid ?? '-'} operator ${g.operatorUid ?? '-'} slot ${g.slot ?? '-'} skins ${g.skins} world ${g.world ? `${g.world.prefab}/${g.world.from}` : '-'}${g.error ? ` error: ${g.error}` : ''}`,
      );
      g.prefabs.forEach((p, i) => {
        console.log(
          `  prefab ${i}: ref ${p.refUid} entity ${p.entityUid} entities ${p.entities} parts ${p.parts.length} pieces ${p.pieces.length} groups ${p.breakableGroups.length}`,
        );
        for (const part of p.parts)
          console.log(
            `    ${part.source} ${part.wrapperUid ?? '-'} mesh ${part.meshUid} bones ${part.bones.length} materials ${part.materialUids.length} entity ${part.entityUid} T ${part.matrix
              .slice(12, 15)
              .map((v) => v.toFixed(3))
              .join(',')}`,
          );
      });
    }
    return 0;
  }

  let failed = 0;
  const t0 = performance.now();
  for (const [i, { uid, hints }] of items.entries()) {
    try {
      const t = performance.now();
      const a = await buildGadget(
        {
          forge,
          cacheDir: out,
          jobId: 'cli',
          kind: 'gadgets',
          key: uid,
          force,
          textureTier: tier,
          progress: () => {},
          log: (m) => console.log(`  ${m}`),
        },
        uid,
        { previews: !noPreview, hints },
      );
      const m = a.model;
      console.log(
        `[${i + 1}/${items.length}] ${uid.padEnd(13)} ${(hints.deviceKind ?? '').padEnd(10)} ${a.info.name.padEnd(28)} ${a.info.category.padEnd(13)} ${m ? `${String(m.triangles).padStart(6)}t ${m.from}${m.skinned ? ' skinned' : ''}${m.spin ? ` spin×${m.spin.length}` : ''} ${m.bounds.min.map((v) => v.toFixed(2)).join(',')}/${m.bounds.max.map((v) => v.toFixed(2)).join(',')}` : `— ${a.error}`} ${Math.round(performance.now() - t)} ms`,
      );
      if (!m) failed++;
    } catch (e) {
      failed++;
      console.error(`${uid}: ${(e as Error).stack}`);
    }
  }
  console.log(
    `${items.length - failed}/${items.length} with a model in ${Math.round(performance.now() - t0)} ms → ${path.join(out, 'gadgets')}`,
  );
  return 0;
}
