/**
 * Unit 42 forge CLI (`fx`). Wired into packages/forge/src/cli.ts as `fx`; also runs standalone:
 *
 *   bun packages/forge/src/fx/cli.ts resolve <assetUid…>        archetype + effect per asset uid
 *   bun packages/forge/src/fx/cli.ts table <uids.json | uid…>   TS table `{ assetUid: fx }` for the renderer
 *   bun packages/forge/src/fx/cli.ts library [--cache <dir>] [--tier N]
 *        unit 44: build the particle sprite library into <dir>/fx/ (default %TEMP%/r6-e2e/fx-library) and a
 *        top-down preview <dir>/fx/atlas.png with the sprite keys
 *   bun packages/forge/src/fx/cli.ts effect <effectUid…>         texture refs + colour tables of effects
 *   bun packages/forge/src/fx/cli.ts emitters <effectUid…> [--json]
 *        unit 50: decoded emitters (spawn, life, speed, size, colour, sheet, shape) of effects
 *
 * `uids.json` is an array of uid strings or of objects with an `asset` field (e.g. a device survey).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { FxCurve, FxEmitterInfo, FxRand } from '@r6/shared';
import { drawText } from '../catalog/pixelFont';
import { type CliContext, makeCliContext, takeOpt } from '../core/cliUtil';
import { writePng } from '../core/png';
import { archetypeParents, gadgetFxTable, resolveGadgetFx } from './index';
import { FX_ATLAS_FILE, forgeFxSource, readEffectInfo, writeFxLibraryDir } from './library';

function readUids(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (/^\d+$/.test(a)) out.push(a);
    else if (fs.existsSync(a)) {
      const j = JSON.parse(fs.readFileSync(a, 'utf8')) as unknown[];
      for (const x of j) {
        const v = typeof x === 'string' ? x : (x as { asset?: string })?.asset;
        if (v && /^\d+$/.test(v)) out.push(v);
      }
    }
  }
  return [...new Set(out)];
}

/** Unit 44: build the sprite library and a labelled, top-down preview of its atlas. */
async function library(args: string[], ctx: CliContext): Promise<number> {
  const cache = takeOpt(args, '--cache') ?? ctx.out('fx-library');
  const tier = Number(takeOpt(args, '--tier') ?? 2);
  const forge = await ctx.forge();
  const lib = await writeFxLibraryDir(forgeFxSource(forge), cache, {
    textureTier: tier,
    progress: (phase, done, total) => {
      if (done === total || done % 8 === 0) console.error(`${phase} ${done}/${total}`);
    },
  });
  const dir = path.join(cache, 'fx');
  const W = lib.atlas.width;
  const H = lib.atlas.height;
  const src = fs.readFileSync(path.join(dir, FX_ATLAS_FILE));
  const img = new Uint8Array(W * H * 4);
  for (let y = 0; y < H; y++) {
    // bottom-up → top-down, alpha over a dark checker
    for (let x = 0; x < W; x++) {
      const s = ((H - 1 - y) * W + x) * 4;
      const o = (y * W + x) * 4;
      const a = src[s + 3] / 255;
      const bg = ((x >> 4) + (y >> 4)) & 1 ? 48 : 24;
      for (let k = 0; k < 3; k++) img[o + k] = Math.round(src[s + k] * a + bg * (1 - a));
      img[o + 3] = 255;
    }
  }
  const C = lib.atlas.cell;
  const G = lib.atlas.grid;
  for (const sp of lib.sprites) {
    const k = sp.cell;
    const x = (k % G) * C;
    const y = H - (Math.floor(k / G) + 1) * C;
    drawText({ rgba: img, width: W, height: H }, x + 2, y + 2, `${sp.key} ${sp.count}`, [255, 255, 0]);
  }
  writePng(path.join(dir, 'atlas.png'), img, W, H);
  console.log(JSON.stringify(lib.stats));
  console.log(
    `atlas ${W}×${H} (${lib.atlas.rows ?? G} rows), ${((W * H * 4) / 2 ** 20).toFixed(1)} MiB RGBA8`,
  );
  for (const l of lib.lights ?? [])
    console.log(
      `light ${l.role.padEnd(11)} set ${l.set} entity ${l.entity} colour ${l.color.join(',')} radius ${l.radius} m ${l.lumens} lm params ${JSON.stringify(l.params)} curve ${l.curve ? `t [${l.curve.t.join(' ')}] v [${l.curve.v.join(' ')}]` : '-'}`,
    );
  for (const m of lib.meshes ?? [])
    console.log(
      `mesh  ${m.role.padEnd(11)} set ${m.set} material ${m.material} map ${m.map ?? '-'} emissive ${m.emissiveColor.join(',')} × ${m.emissiveStrength} → intensity ${m.intensity}, opacity ${m.opacity}`,
    );
  for (const sp of lib.sprites)
    console.log(
      `${sp.key.padEnd(22)} map ${sp.map.padEnd(13)} effect ${sp.effect.padEnd(13)} ${sp.verified ? 'ok ' : '?? '} ${sp.format} ${sp.width}x${sp.height} t${sp.tier} grid ${sp.grid.join('x')} (${sp.gridSource}) ${sp.mode} ${sp.count}/${sp.sheetFrames} cells ${sp.cell}.. ${sp.coverage} lum ${sp.lum}`,
    );
  console.log(`written ${dir}`);
  return 0;
}

async function effect(args: string[], ctx: CliContext): Promise<number> {
  const forge = await ctx.forge();
  const src = forgeFxSource(forge);
  for (const u of args) {
    const e = readEffectInfo(src, BigInt(u));
    if (!e) {
      console.log(`${u}: not an effect (kind 94329D73)`);
      continue;
    }
    console.log(`${u} ${e.size} B`);
    for (const t of e.textures) console.log(`  @${t.at} map ${t.map} role ${t.role}`);
    for (const l of e.luts) console.log(`  @${l.at} lut n${l.n} ${JSON.stringify(l.samples)}`);
  }
  return 0;
}

const rand = (r?: FxRand) => (r ? (r[1] ? `${r[0]}+${r[1]}` : `${r[0]}`) : '-');
function curveStr(c?: FxCurve, comp = 0): string {
  if (!c) return '-';
  const per = c.rand ? 2 : 1;
  const v = (i: number) => c.samples[i][comp * per];
  return `${v(0)}→${v(c.samples.length >> 1)}→${v(c.samples.length - 1)} [${c.t0}..${c.t1}]×${c.k}`;
}

/** One line per emitter: what the renderer's recipes take from it. */
export function emitterLine(e: FxEmitterInfo, i: number): string {
  const sp = e.spawn;
  const spawn = sp
    ? `${sp.burst ? 'burst' : 'rate'} n=${rand(sp.count)} rate=${rand(sp.rate)} dur=${sp.duration}`
    : 'child';
  const size = e.sizeCurve
    ? `size x ${curveStr(e.sizeCurve, 0)} y ${curveStr(e.sizeCurve, 1)}`
    : e.size
      ? `size ${e.size.base.join('×')}+${e.size.range.join('×')}`
      : 'size -';
  const col = e.color
    ? `col A ${curveStr(e.color, 0)} RGB ${e.color.samples[0].slice(1).join(',')}→${e.color.samples[e.color.samples.length - 1].slice(1).join(',')} f${e.colorFactor}`
    : '';
  const sheet = e.sheet
    ? `sheet ${e.sheet.grid.join('×')} ${e.sheet.animated ? (e.sheet.overLife ? 'over-life' : `${rand(e.sheet.rate)}/s`) : 'variant'}`
    : '';
  const shape = e.shape ? `shape t${e.shape.type} r${e.shape.radius} @${e.shape.offset.join(',')}` : '';
  const r = e.render;
  const render = r
    ? `blend ${r.blend}${r.additive ? ' add' : ''}${r.emissive ? ' emissive' : ' lit'}${r.distortion ? ' distortion' : ''}${r.soft ? ' soft' : ''}`
    : '';
  const events = (e.events ?? [])
    .map(
      (v) =>
        `${v.type === 1 ? 'on-death' : 'event'} ${v.count}× → ${v.child !== undefined ? `E${v.child}` : v.childUid}${v.param ? ` p ${rand(v.param)}` : ''}`,
    )
    .join(', ');
  return [
    `E${i} ${e.sprite ?? e.map ?? '-'}`,
    spawn,
    `life ${rand(e.life)}`,
    `speed ${rand(e.speed)} cone ${e.cone ?? '-'} m${e.velocityMode ?? '-'}`,
    e.accel ? `accel ${e.accel[0].join(',')}+${e.accel[1].join(',')}` : '',
    e.drag ? `drag ${rand(e.drag)}` : '',
    size,
    e.rotation ? `rot ${rand(e.rotation)}° spin ${rand(e.spin)}°/s` : '',
    sheet,
    col,
    shape,
    render,
    events,
  ]
    .filter(Boolean)
    .join(' | ');
}

async function emitters(args: string[], ctx: CliContext): Promise<number> {
  const json = args.includes('--json');
  const forge = await ctx.forge();
  const src = forgeFxSource(forge);
  for (const u of args.filter((a) => /^\d+$/.test(a))) {
    const e = readEffectInfo(src, BigInt(u));
    if (!e) {
      console.log(`${u}: not an effect (kind 94329D73)`);
      continue;
    }
    if (json) {
      console.log(JSON.stringify(e));
      continue;
    }
    console.log(
      `${u} ${e.size} B, ${e.emitters?.length ?? 0} emitters${e.emitters ? '' : ' (layout not parsed)'}`,
    );
    for (const [i, em] of (e.emitters ?? []).entries()) console.log(`  ${emitterLine(em, i)}`);
  }
  return 0;
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === 'library') return library(rest, ctx);
  if (cmd === 'effect') return effect(rest, ctx);
  if (cmd === 'emitters') return emitters(rest, ctx);
  if (cmd !== 'resolve' && cmd !== 'table') {
    console.error(
      'usage: fx resolve <assetUid…> | fx table <uids.json | uid…> | fx library [--cache <dir>] [--tier N] | fx effect <uid…> | fx emitters <uid…> [--json]',
    );
    return 2;
  }
  const uids = readUids(rest);
  if (!uids.length) {
    console.error('no asset uids');
    return 2;
  }
  const forge = await ctx.forge();
  if (cmd === 'resolve') {
    for (const u of uids) {
      const r = resolveGadgetFx(forge, u);
      const parents = archetypeParents(forge, u).join(',') || '-';
      console.log(`${u}\t${r?.fx ?? '?'}\t${r?.name ?? ''}\tparents ${parents}`);
    }
    return 0;
  }
  const table = gadgetFxTable(forge, uids);
  console.log('// generated by `bun packages/forge/src/fx/cli.ts table …` (unit 42)');
  console.log('export const KNOWN_GADGET_ASSETS: Record<string, FxKind> = {');
  for (const [k, v] of Object.entries(table)) console.log(`  '${k}': '${v}',`);
  console.log('};');
  console.error(`${Object.keys(table).length} / ${uids.length} resolved`);
  return 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  run(args, makeCliContext(args)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(e);
      process.exit(1);
    },
  );
}
