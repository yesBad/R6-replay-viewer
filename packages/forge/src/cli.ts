/**
 * forge CLI (run with bun: `bun run --cwd packages/forge cli <cmd> …`). Writes only to `--out` or
 * `%TEMP%/r6-e2e/<name>` — never into the repo or the game folder.
 *   oodle                         list Oodle DLL candidates
 *   index [--rebuild]             build/refresh the persistent index (R6_FORGE_INDEX)
 *   read <uid> [--refs]           resource kind/size/forge + hexdump (+ referenced uids)
 *   texture <uid> [out.png]       decode a texture resource to PNG
 *   classids --old <dir> --old-index <f> [--new-index <f>] [--forges <regex>] [--candidates <file>]
 *                                 derive a class-id dialect (new build = --game) for core/classIds.ts
 *   ui | catalog | world | mesh | material | mapscene | character | gadget | attachment | sound-index | wem | wwise |
 *   soundmap | fx                 per-unit subcommands (units 07–17, 36, 42, 55)
 */
import path from 'node:path';
import { testEnv } from '@r6/shared/node';
import { run as animCli } from './animation/cli';
import { run as attachmentCli } from './attachment/cli';
import { run as catalogCli } from './catalog/cli';
import { run as characterCli } from './character/cli';
import { hex, hexdump, toUid } from './core/bytes';
import { run as classIdsCli } from './core/classIdsCli';
import { type CliContext, makeCliContext, takeFlag, takeOpt } from './core/cliUtil';
import { buildIndex, loadIndex, saveIndex } from './core/forgeIndex';
import { findOodleCandidates, loadOodle } from './core/oodle';
import { writePng } from './core/png';
import { run as uiCli } from './extract/cli';
import { run as fxCli } from './fx/cli';
import { run as gadgetCli } from './gadget/cli';
import { run as mapsceneCli } from './mapscene/cli';
import { run as materialCli } from './material/cli';
import { run as meshCli } from './mesh/cli';
import { run as wemCli } from './sound/codecs/cli';
import { run as soundIndexCli } from './sound/media/cli';
import { run as soundmapCli } from './sound/soundmap/cli';
import { run as wwiseCli } from './sound/wwise/cli';
import { run as worldCli } from './world/cli';

type Cmd = (args: string[], ctx: CliContext) => Promise<number>;

const UNIT_CMDS: Record<string, Cmd> = {
  ui: uiCli,
  catalog: catalogCli,
  world: worldCli,
  mesh: meshCli,
  material: materialCli,
  mapscene: mapsceneCli,
  character: characterCli,
  anim: animCli,
  gadget: gadgetCli,
  attachment: attachmentCli,
  'sound-index': soundIndexCli,
  wem: wemCli,
  wwise: wwiseCli,
  soundmap: soundmapCli,
  fx: fxCli,
  classids: classIdsCli,
};

async function main(argv: string[]): Promise<number> {
  const [cmd, ...args] = argv;
  const ctx = makeCliContext(args);
  switch (cmd) {
    case 'oodle': {
      for (const c of findOodleCandidates())
        console.log(`${c.source.padEnd(8)} v${c.version ?? '?'}  ${c.path}`);
      return 0;
    }
    case 'index': {
      const env = testEnv();
      const rebuild = takeFlag(args, '--rebuild');
      const oodle = await loadOodle(env.oodleDll);
      const prev = rebuild ? undefined : loadIndex(env.forgeIndex, ctx.gameDir);
      const t0 = performance.now();
      const idx = buildIndex(ctx.gameDir, {
        oodle,
        previous: prev,
        onProgress: (p) => process.stderr.write(`\r${p.done}/${p.total} ${p.forge.padEnd(60).slice(0, 60)}`),
      });
      saveIndex(idx, env.forgeIndex);
      console.log(
        `\nindex: ${idx.forges.length} forges, ${idx.assetCount} assets, ${idx.entryCount} entries in ${Math.round(performance.now() - t0)} ms → ${env.forgeIndex}`,
      );
      return 0;
    }
    case 'read': {
      const refs = takeFlag(args, '--refs');
      const len = Number(takeOpt(args, '--len') ?? 128);
      const forge = await ctx.forge();
      const uid = toUid(args[0]);
      const locs = forge.index.locations(uid);
      if (!locs.length) {
        console.error(`uid ${hex(uid)} not in index`);
        return 1;
      }
      const r = forge.read(uid);
      if (!r) return 1;
      console.log(`${hex(uid)} (${uid}) kind ${hex(r.kind)} size ${r.size} payload ${r.payload.length}`);
      for (const l of locs) console.log(`  @ ${l.forgeName} offset ${hex(l.offset)} sub ${l.sub}`);
      console.log(hexdump(r.payload, 0, len));
      if (refs)
        for (const x of forge.reader.scanRefs(r.payload, { exclude: uid }))
          console.log(`  ref @${x.at}: ${hex(x.uid)} kind ${hex(forge.kindOf(x.uid) ?? 0)}`);
      return 0;
    }
    case 'texture': {
      const forge = await ctx.forge();
      const uid = toUid(args[0]);
      const t = forge.texture(uid);
      if (!t) {
        console.error('not a texture payload');
        return 1;
      }
      const img = await forge.textureRgba(uid);
      if (!img) {
        console.error(`cannot decode format ${t.format} (${t.formatCode})`);
        return 1;
      }
      const out = args[1] ?? path.join(ctx.out('texture'), `${uid.toString(16)}.png`);
      writePng(out, img.rgba, img.width, img.height);
      console.log(`${t.format} ${img.width}x${img.height} mips ${t.mips.length} → ${out}`);
      return 0;
    }
    default: {
      const fn = cmd ? UNIT_CMDS[cmd] : undefined;
      if (fn) return fn(args, ctx);
      console.error(`commands: oodle | index | read | texture | ${Object.keys(UNIT_CMDS).join(' | ')}`);
      return 2;
    }
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
