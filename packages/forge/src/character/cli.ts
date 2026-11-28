/**
 * `cli character …` — OWNER: unit 13.
 *   character <heroName…> [--out <dir>] [--force] [--tier N] [--no-preview]
 *       build CharacterAssets into `<out>/characters/<heroName>/` (+ preview_front/side.png)
 *   character list            operator records in datapc64.forge (name uid → record count)
 *   character inspect <heroName>   print the resolved chain (items, models, bindings, skeletons)
 *   character look <heroName…>     build (cached) + textured GLB previews beside the game's full-body
 *                                   render: look_<hero>.png (front | back | game art), look_<hero>_fp.png,
 *                                   look_<hero>_eyes.png (eye close-up, unit 48)
 *                                   (first-person body + weapons)
 *   character anim …               animation clips / graphs / library (unit 45, animation/cli.ts)
 * heroName = replay header `heroname` (decimal or 0x hex), e.g. 423855929 (Thermite).
 */
import fs from 'node:fs';
import path from 'node:path';
import { run as animCli } from '../animation/cli';
import { hex } from '../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { decodePng } from '../core/png';
import { extractOperatorImage, heroImagesFromRecord } from '../operator';
import { readSub } from './forgeRead';
import { buildCharacter, collectModel, operatorIndex, resolveOperator } from './index';
import { hstack, type LookImage, loadGlbPrims, lookPng, renderLook, resizeToHeight } from './lookPreview';

export async function run(args: string[], ctx: CliContext): Promise<number> {
  if (args[0] === 'anim') return animCli(args.slice(1), ctx);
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
  const look = sub === 'look';
  const heroes = look ? rest : [sub, ...rest];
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
        { previews: !noPreview && !look },
      );
      if (look) await writeLook(forge, path.join(out, 'characters', asset.heroName), asset.heroName, out);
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

const LOOK_H = 900;

/** Full-body game render (hero record image 1, 1040×1776) for a heroname, decoded. */
async function fullBodyArt(
  forge: Awaited<ReturnType<CliContext['forge']>>,
  hero: string,
  out: string,
): Promise<LookImage | undefined> {
  const rec = readSub(forge, BigInt(hero));
  if (!rec) return undefined;
  const imgs = heroImagesFromRecord(forge, BigInt(hero), rec.payload).images;
  const full = imgs.find((i) => (i.w ?? 0) > 640 && (i.h ?? 0) > (i.w ?? 0));
  if (!full) return undefined;
  const res = await extractOperatorImage(forge, full.uid, path.join(out, 'art'));
  const best = res.tiers[res.tiers.length - 1];
  if (!best) return undefined;
  return decodePng(fs.readFileSync(path.join(out, 'art', best.file)));
}

async function writeLook(
  forge: Awaited<ReturnType<CliContext['forge']>>,
  dir: string,
  hero: string,
  out: string,
): Promise<void> {
  const read = (f: string) => (fs.existsSync(path.join(dir, f)) ? [fs.readFileSync(path.join(dir, f))] : []);
  const tp = await loadGlbPrims([...read('body.glb'), ...read('head.glb')].map((b) => new Uint8Array(b)));
  const panels: LookImage[] = [renderLook(tp, 'front', LOOK_H), renderLook(tp, 'back', LOOK_H)];
  const art = await fullBodyArt(forge, hero, out);
  if (art) panels.push(resizeToHeight(art, LOOK_H));
  const file = path.join(out, `look_${hero}.png`);
  fs.writeFileSync(file, lookPng(hstack(panels)));
  // eye close-up: the head fit to its eye primitives (or the whole head) with a 3 cm margin
  const head = await loadGlbPrims(read('head.glb').map((b) => new Uint8Array(b)));
  const eyes = head.filter((p) => p.shader === 'eye');
  if (head.length)
    fs.writeFileSync(
      path.join(out, `look_${hero}_eyes.png`),
      lookPng(renderLook(head, 'front', 500, 10, { prims: eyes.length ? eyes : head, margin: 0.03 })),
    );
  const fpPanels: LookImage[] = [];
  const fp = await loadGlbPrims(read('fparms.glb').map((b) => new Uint8Array(b)));
  if (fp.length) fpPanels.push(renderLook(fp, 'front', 600));
  for (const w of fs
    .readdirSync(dir)
    .filter((f) => /^weapon_d+.glb$/.test(f))
    .sort()) {
    const wp = await loadGlbPrims(read(w).map((b) => new Uint8Array(b)));
    if (wp.length) fpPanels.push(renderLook(wp, 'side', 300));
  }
  if (fpPanels.length) {
    const h = Math.max(...fpPanels.map((p) => p.height));
    fs.writeFileSync(
      path.join(out, `look_${hero}_fp.png`),
      lookPng(hstack(fpPanels.map((p) => (p.height === h ? p : padTo(p, h))))),
    );
  }
  console.log(`  look → ${file}`);
}

function padTo(img: LookImage, height: number): LookImage {
  const rgba = new Uint8Array(img.width * height * 4);
  for (let i = 0; i < img.width * height; i++) rgba.set([30, 32, 36, 255], i * 4);
  const y0 = Math.floor((height - img.height) / 2);
  rgba.set(img.rgba, y0 * img.width * 4);
  return { rgba, width: img.width, height };
}
