/**
 * `cli mesh …` — OWNER: unit 10. Writes only to `--out` (default %TEMP%/r6-e2e/10).
 *   mesh <uid>… [--lod n] [--size px] [--no-obj]   decode, print a summary, write <uid>.obj + <uid>.png
 *   mesh --sweep [N|all] [--forge substr] [--json f] decode N mesh-bank objects (spread evenly), print stats
 *   mesh --list [N|all] [--format f] [--min-verts n] [--max-verts n] [--limit k]
 *                                                     list mesh uids with format / size / extent
 */
import fs from 'node:fs';
import path from 'node:path';
import { hex, toUid } from '../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { writePng } from '../core/png';
import type { DecodedMeshEx } from './decode';
import { readMeshPayload, tryDecodeMeshPayload } from './index';
import { meshToObj } from './obj';
import { renderMeshSheet } from './preview';
import { formatSweepStats, isMeshBankForge, listMeshUids, spread, sweepMeshes } from './sweep';

function summary(m: DecodedMeshEx): string {
  const i = m.info;
  const e = m.bounds.max.map((x, k) => x - m.bounds.min[k]);
  const lods = m.lods
    .map((l, k) => `L${k}:${l.submeshes.reduce((a, s) => a + s.count / 3, 0)}t/${l.submeshes.length}s`)
    .join(' ');
  const attrs = [
    m.normals && 'normal',
    m.tangents && 'tangent',
    m.uv0 && 'uv0',
    m.uv1 && 'uv1',
    m.colors && 'color',
    m.joints && `skin${i.influences}`,
  ]
    .filter(Boolean)
    .join(',');
  const lines = [
    `${hex(m.uid, 10)} (${m.uid}) format ${i.format} stride ${i.stride} v${i.version} ${i.layout}${i.guessed ? ' (GUESSED)' : ''}`,
    `  vertices ${m.vertexCount}  attrs ${attrs}  islands ${i.islandCount}  lods ${i.lodCount}  ${lods}`,
    `  bounds min ${m.bounds.min.map((x) => x.toFixed(3)).join(',')} max ${m.bounds.max.map((x) => x.toFixed(3)).join(',')}  extent ${e.map((x) => x.toFixed(3)).join(' × ')} m`,
    `  degenerate ${i.degenerateTriangles}  out-of-range ${i.outOfRangeTriangles}  island-range ${i.islandRangeViolations}  slots ${[...new Set(m.lods[0]?.submeshes.map((s) => s.slot))].join(',')}`,
  ];
  if (i.palettes)
    lines.push(`  palettes ${i.palettes.map((p) => p.length).join(',')}  palette misses ${i.paletteMisses}`);
  if (i.warnings.length) lines.push(`  warnings: ${i.warnings.join('; ')}`);
  return lines.join('\n');
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const sweep = args.includes('--sweep');
  const list = args.includes('--list');
  const forgeSub = takeOpt(args, '--forge')?.toLowerCase();
  const json = takeOpt(args, '--json');
  const lod = Number(takeOpt(args, '--lod') ?? 0);
  const size = Number(takeOpt(args, '--size') ?? 512);
  const noObj = takeFlag(args, '--no-obj');
  const fmt = takeOpt(args, '--format');
  const minV = Number(takeOpt(args, '--min-verts') ?? 0);
  const maxV = Number(takeOpt(args, '--max-verts') ?? Infinity);
  const limit = Number(takeOpt(args, '--limit') ?? 50);
  const forge = await ctx.forge();
  const filter = (n: string) => isMeshBankForge(n) && (!forgeSub || n.toLowerCase().includes(forgeSub));

  if (sweep || list) {
    const flag = sweep ? '--sweep' : '--list';
    const i = args.indexOf(flag);
    const nArg = args[i + 1];
    const all = listMeshUids(forge.index, filter);
    const n =
      !nArg || nArg.startsWith('--') ? (sweep ? 5000 : 2000) : nArg === 'all' ? all.length : Number(nArg);
    if (!Number.isInteger(n) || n <= 0) {
      console.error(`${flag}: expected a positive count or "all", got ${nArg}`);
      return 2;
    }
    const uids = spread(all, n);
    console.error(`${all.length} mesh-bank uids; decoding ${uids.length}`);
    if (sweep) {
      const stats = sweepMeshes(forge, uids, {
        onProgress: (d, t) => process.stderr.write(`\r${d}/${t}`),
      });
      process.stderr.write('\n');
      console.log(formatSweepStats(stats));
      if (json) {
        fs.mkdirSync(path.dirname(path.resolve(json)), { recursive: true });
        fs.writeFileSync(json, JSON.stringify(stats, null, 2));
      }
      const ok =
        stats.outOfRangeTriangles === 0 && stats.badOutputMeshes === 0 && !Object.keys(stats.failed).length;
      return ok ? 0 : 1;
    }
    let shown = 0;
    sweepMeshes(forge, uids, {
      decode: { skip: { normals: true, tangents: true, uvs: true, colors: true, skin: true } },
      accept: (h) =>
        (fmt === undefined || h.format === Number(fmt)) && h.vertexCount >= minV && h.vertexCount <= maxV,
      stop: () => shown >= limit,
      onMesh: (m) => {
        const e = m.bounds.max.map((x, k) => (x - m.bounds.min[k]).toFixed(2)).join('x');
        const tris = m.lods[0].submeshes.reduce((a, s) => a + s.count / 3, 0);
        console.log(
          `${m.uid}\tfmt ${m.info.format}\tv${m.info.version}\t${m.vertexCount} v\t${tris} t\tlods ${m.info.lodCount}\tisl ${m.info.islandCount}\t${e} m`,
        );
        shown++;
      },
    });
    return 0;
  }

  const uids = args.filter((a) => !a.startsWith('--'));
  if (!uids.length) {
    console.error(
      'usage: mesh <uid>… [--out dir] [--lod n] [--size px] [--no-obj] | --sweep [N|all] | --list [N]',
    );
    return 2;
  }
  const out = ctx.out('10');
  let bad = 0;
  for (const a of uids) {
    let uid: bigint;
    try {
      uid = toUid(a);
    } catch {
      console.error(`${a}: not a uid (decimal or 0x-hex)`);
      bad++;
      continue;
    }
    const r = readMeshPayload(forge, uid);
    const d = 'payload' in r ? tryDecodeMeshPayload(r.payload, uid) : r;
    if (!('mesh' in d)) {
      const kind = d.error === 'not-mesh' ? ` (kind ${hex(forge.kindOf(uid) ?? 0)})` : '';
      console.error(`${a}: not a decodable mesh: ${d.error}${kind}`);
      bad++;
      continue;
    }
    const m = d.mesh;
    console.log(summary(m));
    const base = path.join(out, uid.toString());
    const img = renderMeshSheet(m, { lod, size });
    writePng(`${base}.png`, img.rgba, img.width, img.height);
    if (!noObj) fs.writeFileSync(`${base}.obj`, meshToObj(m, { lod }));
    console.log(`  → ${base}.png${noObj ? '' : ` + .obj`}`);
  }
  return bad ? 1 : 0;
}
