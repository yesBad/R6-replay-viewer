/**
 * `cli material …` — OWNER: unit 11. Writes only under `--out` / `%TEMP%/r6-e2e/11`.
 *   material <uid…> [--tier N] [--size PX]   resolve materials, print refs, dump PNGs + contact sheet
 *   material --texture <uid> [--tier N]       assemble one TextureMap, print mips, dump PNG
 *   material --sweep [--world ID | --map NAME] [--deep] [--tier N] [--dump N]
 *                                              resolution rate over a map's materials (default Clubhouse)
 *   material --list [--world ID | --map NAME] [--limit N]   list a map's material uids
 *   material --formats                         print the format-code table
 */
import fs from 'node:fs';
import path from 'node:path';
import { corpus } from '@r6/shared/node';
import { hex, toUid } from '../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import type { Forge } from '../core/forge';
import { writePng } from '../core/png';
import { catalogueMapForges } from '../world';
import { dumpMaterialPngs } from './dump';
import { formatReport, TEXTURE_FORMATS } from './formats';
import { ROLE_NAMES } from './layout';
import { resolveMaterial } from './material';
import { forgeSource } from './source';
import { collectMapMaterials, sweepMaterials } from './sweep';
import { decodeTextureData, mipForSize, resolveTextureMap } from './texture';

const CLUBHOUSE = '407193663917';

function json(v: unknown): string {
  return JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `0x${x.toString(16)}` : x), 2);
}

function resolveWorld(forge: Forge, world?: string, map?: string): string | undefined {
  if (world) return world;
  if (!map) return CLUBHOUSE;
  const m = map.toLowerCase();
  const c = corpus(true).find((x) => x.map.toLowerCase() === m);
  if (c) return c.worldId;
  return catalogueMapForges(forge).find((f) => f.packageName?.toLowerCase().includes(m))?.worldId;
}

/** Integer option with range check; throws a usage error on garbage. */
function intOpt(args: string[], name: string, def: number, min: number, max: number): number {
  const raw = takeOpt(args, name);
  if (raw === undefined) return def;
  const v = Number(raw);
  if (!Number.isInteger(v) || v < min || v > max)
    throw new UsageError(`${name} expects an integer ${min}..${max}, got '${raw}'`);
  return v;
}

class UsageError extends Error {}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  try {
    return await runInner(args, ctx);
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`material: ${e.message}`);
      return 2;
    }
    throw e;
  }
}

async function runInner(args: string[], ctx: CliContext): Promise<number> {
  const tier = intOpt(args, '--tier', 2, 0, 4);
  const size = intOpt(args, '--size', 1024, 1, 16384);
  const world = takeOpt(args, '--world');
  const mapName = takeOpt(args, '--map');
  const dumpN = intOpt(args, '--dump', 0, 0, 10000);
  const limit = intOpt(args, '--limit', 50, 1, 1_000_000);
  const textureUid = takeOpt(args, '--texture');
  const sweep = takeFlag(args, '--sweep');
  const list = takeFlag(args, '--list');
  const deep = takeFlag(args, '--deep');
  const formats = takeFlag(args, '--formats');

  if (formats) {
    for (const f of Object.values(TEXTURE_FORMATS))
      console.log(
        `${String(f.code).padStart(3)}  ${(f.format ?? '—').padEnd(8)} ${f.name.padEnd(32)} ${f.confidence.padEnd(9)} ${f.note}`,
      );
    return 0;
  }

  const forge = await ctx.forge();
  const out = ctx.out('11');

  if (textureUid) {
    const uid = toUid(textureUid);
    const t = resolveTextureMap(forgeSource(forge), uid, tier);
    if (!t) {
      console.error(`texture ${hex(uid, 10)}: unresolved (${formatReport.summary()})`);
      return 1;
    }
    console.log(
      `${hex(uid, 10)} ${t.format} ${t.width}x${t.height} srgb ${t.srgb} tier ${t.tier} mips ${t.mips.length} (${t.mips.map((m) => m.width).join(',')}) ${t.data.length} B`,
    );
    const img = await decodeTextureData(t, mipForSize(t, size));
    if (img) {
      const f = path.join(out, `${uid.toString(16)}.png`);
      writePng(f, img.rgba, img.width, img.height);
      console.log(`→ ${f}`);
    }
    return 0;
  }

  if (sweep || list) {
    const worldId = resolveWorld(forge, world, mapName);
    if (!worldId) {
      console.error(`unknown map ${mapName}`);
      return 2;
    }
    const mm = await collectMapMaterials(forge, worldId);
    console.log(
      `world ${worldId}: ${mm.uids.length} materials via ${mm.via} (${mm.forges.join(', ')}${mm.wrappers !== undefined ? `; ${mm.entities} entities, ${mm.wrappers} wrappers` : ''})`,
    );
    if (list) {
      for (const u of mm.uids.slice(0, limit)) console.log(`  ${hex(u, 10)} (${u})`);
      return 0;
    }
    formatReport.clear();
    const s = await sweepMaterials(forge, mm.uids, { deep, tier });
    const real = s.total - s.notMaterial;
    const pct = (n: number) => `${((100 * n) / Math.max(1, real)).toFixed(1)} %`;
    console.log(`materials ${s.total} (${s.notMaterial} uids are not materials) in ${s.ms} ms`);
    console.log(`  albedo (role 0)          ${s.albedo}  ${pct(s.albedo)}`);
    console.log(`  albedo ← emissive map    ${s.albedoFromEmissive}  ${pct(s.albedoFromEmissive)}`);
    console.log(
      `  any colour texture       ${s.albedo + s.albedoFromEmissive}  ${pct(s.albedo + s.albedoFromEmissive)}`,
    );
    console.log(`  constant colour only     ${s.colourOnly}  ${pct(s.colourOnly)}`);
    console.log(`  textures but no albedo   ${s.noAlbedo}`);
    console.log(`  normal maps              ${s.normal}`);
    console.log(`  alpha modes ${json(s.alphaModes)} doubleSided ${s.doubleSided}`);
    console.log(`  hints ${json(s.hints)} shader classes ${json(s.shaderClasses)}`);
    console.log(`  texture maps ${s.textureMaps}; formats by role ${json(s.formatsByRole)}`);
    console.log(`  selector records ${json(s.records)}`);
    if (s.assembled) console.log(`  assembled @tier ≤ ${tier}: ${json(s.assembled)}`);
    const b = s.subIndexBug;
    console.log(
      `  core u16 sub-index bug: ${b.materials} materials affected (${b.materialsWithAlbedo} still with albedo); ${b.reads} wrong-uid reads, ${b.recovered} recovered from siblings`,
    );
    console.log(`  ${formatReport.summary()}`);
    fs.writeFileSync(path.join(out, `sweep-${worldId}.json`), json({ worldId, via: mm.via, ...s }));
    if (dumpN > 0) {
      const src = forgeSource(forge);
      const step = Math.max(1, Math.floor(mm.uids.length / dumpN));
      for (let i = 0, n = 0; i < mm.uids.length && n < dumpN; i += step) {
        const def = resolveMaterial(src, mm.uids[i]);
        if (!def?.albedo) continue;
        n++;
        const d = await dumpMaterialPngs(forge, def, path.join(out, 'sweep'), { tier, maxSize: size });
        console.log(`  dump ${hex(def.uid, 10)} → ${d.files.at(-1)}`);
      }
    }
    console.log(`→ ${path.join(out, `sweep-${worldId}.json`)}`);
    return 0;
  }

  if (!args.length) {
    console.error(
      'usage: material <uid…> | --texture <uid> | --sweep | --list | --formats  [--tier N] [--out dir]',
    );
    return 2;
  }
  const src = forgeSource(forge);
  let failed = 0;
  for (const a of args) {
    const uid = toUid(a);
    const def = resolveMaterial(src, uid);
    if (!def) {
      console.error(`${hex(uid, 10)}: not a material (kind ${hex(src.kindOf(uid) ?? 0)})`);
      failed++;
      continue;
    }
    console.log(
      `${hex(uid, 10)} shader ${def.shader ? hex(def.shader, 10) : '-'} class ${def.shaderClass ?? '-'} ${def.alphaMode}${def.alphaCutoff !== undefined ? `@${def.alphaCutoff.toFixed(2)}` : ''}${def.doubleSided ? ' 2-sided' : ''}${def.hint ? ` hint=${def.hint}` : ''} colour ${def.color.map((c) => c.toFixed(2)).join(',')}`,
    );
    for (const r of def.textures ?? []) {
      const name = r.map === def.emissive ? 'emissive' : (ROLE_NAMES[r.role] ?? `role${r.role}`);
      console.log(
        `   ${name.padEnd(8)} map ${hex(r.map, 10)} spec ${hex(r.spec, 10)} role ${r.role} ${r.source}${r.source === 'record' ? ` L${r.layer} s${r.slot}` : ''}`,
      );
    }
    const d = await dumpMaterialPngs(forge, def, out, { tier, maxSize: size });
    for (const t of d.textures)
      console.log(`   ${t.role.padEnd(8)} ${t.format} ${t.width}x${t.height} tier ${t.tier} mips ${t.mips}`);
    if (d.missing.length) console.log(`   missing: ${d.missing.join(', ')}`);
    console.log(`   → ${d.files.at(-1) ?? '(no files)'}`);
  }
  const rep = formatReport.summary();
  if (!rep.startsWith('unknown codes: none; size mismatches: none')) console.log(rep);
  return failed ? 1 : 0;
}
