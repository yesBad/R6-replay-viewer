/**
 * `cli catalog …` (unit 08). Writes only under `--out` (default `%TEMP%/r6-e2e/08`).
 *   catalog [sheets] [--forges a,b] [--thumb 96] [--per-sheet 100] [--min-size N] [--max-size N]
 *           [--class glyph,alpha,opaque,empty,failed] [--limit N] [--uids u1,u2]
 *                                                             contact sheets + catalog.json
 *   catalog extract [--cache <dir>]                          known icons + map art (default <out>/cache)
 *   catalog show <uid…> [--max-width N]                       decode GUI images to <out>/show/<uid>.png
 *   catalog info <uid…>                                       print the GUI image chain of uids
 *   catalog validate                                          check known-icons.json
 *   catalog help
 */
import path from 'node:path';
import { hex } from '../core/bytes';
import { type CliContext, takeOpt } from '../core/cliUtil';
import type { Forge } from '../core/forge';
import { writePng } from '../core/png';
import { decodeGuiImage } from './gui';
import { buildGuiCatalog, extractKnownIcons, KNOWN_ICONS, safeResolve } from './index';
import { ICON_KEYS, validateKnownIcons } from './known';
import type { ImageClass } from './sheet';

const USAGE = `catalog [sheets] [--forges a,b] [--thumb N] [--per-sheet N] [--min-size N] [--max-size N]
                 [--class glyph,alpha,opaque,empty,failed] [--limit N] [--uids u1,u2]
catalog extract [--cache <dir>]
catalog show <uid…> [--max-width N]
catalog info <uid…>
catalog validate`;

const CLASSES = new Set(['glyph', 'alpha', 'opaque', 'empty', 'failed']);
const UID_RE = /^(0x[0-9a-f]+|[0-9]+)$/i;

class UsageError extends Error {}

/** Integer option ≥ min (undefined when absent). */
function int(v: string | undefined, name: string, min: number): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min)
    throw new UsageError(`${name}: expected an integer ≥ ${min}, got "${v}"`);
  return n;
}

/** Reject leftover `--options` (typos would otherwise start a full catalog run). */
function noUnknownOptions(args: string[]): void {
  const bad = args.filter((a) => a.startsWith('--'));
  if (bad.length) throw new UsageError(`unknown option(s): ${bad.join(' ')}`);
}

function uidArgs(args: string[]): string[] {
  noUnknownOptions(args);
  const bad = args.filter((a) => !UID_RE.test(a));
  if (bad.length) throw new UsageError(`not a uid: ${bad.join(' ')}`);
  if (!args.length) throw new UsageError('expected at least one uid');
  return args;
}

function kindHex(forge: Forge, uid: string | bigint): string {
  try {
    const k = forge.kindOf(uid);
    return k === undefined ? '?' : hex(k);
  } catch {
    return '?';
  }
}

export async function run(args: string[], ctx: CliContext): Promise<number> {
  try {
    return await runSub(args, ctx);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    console.error(`catalog: ${err.message}\n\n${USAGE}`);
    return 2;
  }
}

async function runSub(args: string[], ctx: CliContext): Promise<number> {
  const sub = args[0] && !args[0].startsWith('--') ? args.shift() : 'sheets';
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return 0;
  }
  switch (sub) {
    case 'sheets': {
      const forges = takeOpt(args, '--forges')?.split(',').filter(Boolean);
      const classes = takeOpt(args, '--class')?.split(',').filter(Boolean);
      const badClass = classes?.filter((c) => !CLASSES.has(c));
      if (badClass?.length) throw new UsageError(`--class: unknown class ${badClass.join(',')}`);
      const uids = takeOpt(args, '--uids')?.split(',').filter(Boolean);
      if (uids) uidArgs(uids);
      const opts = {
        outDir: ctx.out('08'),
        forges,
        classes: classes as ImageClass[] | undefined,
        uids,
        thumb: int(takeOpt(args, '--thumb'), '--thumb', 8),
        perSheet: int(takeOpt(args, '--per-sheet'), '--per-sheet', 1),
        minSize: int(takeOpt(args, '--min-size'), '--min-size', 0),
        maxSize: int(takeOpt(args, '--max-size'), '--max-size', 0),
        limit: int(takeOpt(args, '--limit'), '--limit', 1),
      };
      noUnknownOptions(args);
      if (args.length) throw new UsageError(`unexpected argument(s): ${args.join(' ')}`);
      const forge = await ctx.forge();
      const t0 = performance.now();
      let last = 0;
      const res = await buildGuiCatalog(forge, {
        ...opts,
        onProgress: (d, n) => {
          if (d === n || performance.now() - last > 500) {
            last = performance.now();
            process.stderr.write(`\rdecoding ${d}/${n}`);
          }
        },
      }).catch((err: unknown) => {
        // unknown --forges name
        if (err instanceof Error && err.message.startsWith('unknown forge'))
          throw new UsageError(err.message);
        throw err;
      });
      process.stderr.write('\n');
      console.log(
        `catalog: ${res.textures} textures, ${res.sheets.length} sheets in ${Math.round(performance.now() - t0)} ms → ${opts.outDir}`,
      );
      for (const s of res.sheets) console.log(`  ${s}`);
      return 0;
    }
    case 'extract': {
      const cacheDir = takeOpt(args, '--cache') ?? path.join(ctx.out('08'), 'cache');
      noUnknownOptions(args);
      const forge = await ctx.forge();
      const res = await extractKnownIcons(forge, cacheDir);
      for (const k of ICON_KEYS) {
        const e = res.icons[k];
        console.log(
          `  ${k.padEnd(22)} ${e ? `${e.w}x${e.h}  ${path.join(cacheDir, 'ui', 'icons', `${k}.png`)}` : '-'}`,
        );
      }
      for (const [w, e] of Object.entries(res.mapArt))
        console.log(`  map ${w.padEnd(14)} ${KNOWN_ICONS.mapArt[w]?.map ?? ''} ${e.w}x${e.h}`);
      console.log(
        `icons ${Object.keys(res.icons).length}/${ICON_KEYS.length}, map art ${Object.keys(res.mapArt).length}, missing ${res.missing?.length ? res.missing.join(' ') : 'none'} → ${cacheDir}`,
      );
      return res.missing?.length ? 1 : 0;
    }
    case 'show': {
      const maxWidth = int(takeOpt(args, '--max-width'), '--max-width', 1);
      const uids = uidArgs(args);
      const dir = path.join(ctx.out('08'), 'show');
      const forge = await ctx.forge();
      let bad = 0;
      for (const u of uids) {
        const res = safeResolve(forge, u);
        const img = res
          ? await decodeGuiImage(forge, res, maxWidth ?? 'largest').catch(() => undefined)
          : undefined;
        if (!img) {
          console.log(`${u}: not a decodable GUI image`);
          bad++;
          continue;
        }
        const file = path.join(dir, `${u}.png`);
        writePng(file, img.rgba, img.width, img.height);
        console.log(`${u}: ${img.format} ${img.width}x${img.height} (tier ${img.tierUid}) → ${file}`);
      }
      return bad ? 1 : 0;
    }
    case 'info': {
      const uids = uidArgs(args);
      const forge = await ctx.forge();
      let bad = 0;
      for (const u of uids) {
        const res = safeResolve(forge, u);
        if (!res) {
          console.log(`${u}: not a GUI image (kind ${kindHex(forge, u)})`);
          bad++;
          continue;
        }
        console.log(
          `${u}: kind ${hex(res.kind)} ${res.width}x${res.height} object ${res.objectUid ?? '-'} descriptor ${res.descriptor?.uid ?? '-'}`,
        );
        for (const t of res.tiers) {
          let tex: ReturnType<typeof forge.texture>;
          try {
            tex = forge.texture(t);
          } catch {
            tex = undefined;
          }
          const loc = forge.index.locate(t);
          console.log(
            `   tier ${t} ${kindHex(forge, t)} ${tex ? `${tex.format} ${tex.width}x${tex.height}` : '?'} @ ${loc?.forgeName ?? '?'}`,
          );
        }
      }
      return bad ? 1 : 0;
    }
    case 'validate': {
      noUnknownOptions(args);
      const errors = validateKnownIcons(KNOWN_ICONS);
      for (const e of errors) console.log(e);
      const mapped = Object.keys(KNOWN_ICONS.icons).length;
      console.log(
        `known-icons.json: ${errors.length} errors, ${mapped}/${ICON_KEYS.length} icons, ${Object.keys(KNOWN_ICONS.mapArt).length} map art`,
      );
      return errors.length ? 1 : 0;
    }
    case 'help':
      console.log(USAGE);
      return 0;
    default:
      throw new UsageError(`unknown subcommand "${sub}"`);
  }
}
