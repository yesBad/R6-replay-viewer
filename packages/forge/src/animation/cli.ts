/**
 * `cli character anim …` — OWNER: unit 45, locomotion: unit 49 (dispatched from character/cli.ts).
 *   anim clip <uid…>                 header, tracks (bone names) and phase markers of clips
 *   anim graph <uid> [--all]         named clip states of an animation-graph record (--all: unnamed too)
 *   anim melee                       the melee clip selection (move × posture × outcome)
 *   anim render <uid…> [--hero <h>]  pose contact sheets anim_<uid>.png on a hero's rig (default Thermite)
 *   anim loco                        the locomotion / death clips of the library build, as measured
 *   anim library                     build the library into `<out>/anims/` (library.json + clips.bin)
 *   anim scan [--all]                decode every clip of datapc64*.forge (--all: on-demand forges too)
 */
import fs from 'node:fs';
import path from 'node:path';
import { boneName } from '../character/boneNames';
import { forEachSubOfForge, kindOf, readSub } from '../character/forgeRead';
import { collectModel, resolveOperator } from '../character/resolve';
import { buildRig } from '../character/rig';
import { hex, toUid } from '../core/bytes';
import { type CliContext, takeFlag, takeOpt } from '../core/cliUtil';
import { CLIP_TICK_RATE, clipLastTick, clipPhases, KIND_ANIM_CLIP, parseClip } from './clip';
import { namedClipRefs } from './graph';
import { buildAnimLibrary, forgeAnimSource, publishAnimLibrary } from './library';
import { poseRigFromNodes, renderPoseSheet } from './sheet';

const THERMITE = '423855929';

export async function run(args: string[], ctx: CliContext): Promise<number> {
  const all = takeFlag(args, '--all');
  const hero = takeOpt(args, '--hero') ?? THERMITE;
  const [sub, ...rest] = args;
  const forge = await ctx.forge();
  const clipOf = (uid: bigint) => {
    const s = readSub(forge, uid);
    return s && s.kind === KIND_ANIM_CLIP ? parseClip(s.payload) : undefined;
  };
  switch (sub) {
    case 'clip': {
      for (const u of rest) {
        const uid = toUid(u);
        const c = clipOf(uid);
        if (!c) {
          console.log(`${hex(uid)}: not a decodable clip`);
          continue;
        }
        console.log(
          `${hex(uid)} duration ${c.duration.toFixed(3)} s (${clipLastTick(c)} ticks @${CLIP_TICK_RATE} Hz) hash ${hex(c.hash)} rate ${c.rate} sets ${c.layout.sets} tracks ${c.tracks.length}`,
        );
        console.log(
          `  phases ${clipPhases(c)
            .map((p) => `${p.value}@${p.tick}`)
            .join(' ')}`,
        );
        for (const t of c.tracks)
          console.log(
            `  ${t.kind.padEnd(6)} code ${String(t.code).padStart(2)} ${boneName(t.bone).padEnd(24)} keys ${String(t.ticks.length).padStart(3)} stored ${String(t.stored).padStart(3)}`,
          );
      }
      return 0;
    }
    case 'graph': {
      const uid = toUid(rest[0] ?? '');
      const s = readSub(forge, uid);
      if (!s) {
        console.error(`${hex(uid)} not found`);
        return 1;
      }
      const refs = namedClipRefs(s.payload, (u) => kindOf(forge, u) === KIND_ANIM_CLIP);
      console.log(
        `${hex(uid)} kind ${hex(s.kind)}: ${refs.length} clip refs, ${refs.filter((r) => r.name).length} named`,
      );
      for (const r of refs) {
        if (!r.name && !all) continue;
        const c = clipOf(r.clip);
        console.log(
          `  @${String(r.at).padStart(6)} ${hex(r.clip).padStart(12)} ${c ? `${c.duration.toFixed(2)}s T${c.tracks.length}` : '?'}`.padEnd(
            40,
          ) + (r.name || '-'),
        );
      }
      return 0;
    }
    case 'melee': {
      const build = buildAnimLibrary(forgeAnimSource(forge));
      const sm = build.library.stats?.meleeMachine;
      console.log(`melee machine ${sm ? hex(sm) : 'not found'} ${JSON.stringify(build.library.stats)}`);
      for (const w of build.library.warnings ?? []) console.log(`  warning: ${w}`);
      for (const m of build.library.melee) {
        const c = build.library.clips[m.clip];
        console.log(
          `  ${m.kind.padEnd(17)} ${m.posture.padEnd(10)} ${m.outcome.padEnd(5)} ${hex(BigInt(c.uid)).padStart(12)} ${c.name.padEnd(28)} ${c.duration.toFixed(2)} s phases ${c.phases.map((p) => p.toFixed(3)).join(' ')}`,
        );
      }
      return sm ? 0 : 1;
    }
    case 'render': {
      const op = resolveOperator(forge, hero);
      const body = op?.items.find((i) => i.slot === 0);
      if (!body?.groups[0]) {
        console.error(`hero ${hero}: no body model`);
        return 1;
      }
      const m = collectModel(forge, body.groups[0]);
      const rig = poseRigFromNodes(buildRig(m.bindings, m.skeletons).nodes);
      const out = ctx.out('45');
      for (const u of rest) {
        const uid = toUid(u);
        const c = clipOf(uid);
        if (!c) {
          console.log(`${hex(uid)}: not a decodable clip`);
          continue;
        }
        const file = path.join(out, `anim_${uid.toString(16)}.png`);
        fs.writeFileSync(file, renderPoseSheet(rig, c));
        console.log(`${hex(uid)} ${c.duration.toFixed(2)} s → ${file}`);
      }
      return 0;
    }
    case 'loco': {
      const build = buildAnimLibrary(forgeAnimSource(forge));
      const lib = build.library;
      console.log(`reference ${JSON.stringify(lib.reference)} ${JSON.stringify(lib.stats)}`);
      for (const w of lib.warnings ?? []) console.log(`  warning: ${w}`);
      for (const l of lib.locomotion ?? []) {
        const c = lib.clips[l.clip];
        console.log(
          `  ${l.set.padEnd(6)} ${l.gait.padEnd(6)} ${String(l.dir).padStart(4)}° ${hex(BigInt(c.uid)).padStart(12)} ${c.duration.toFixed(2)} s speed ${l.speed.toFixed(2)} lead ${l.lead.toFixed(2)} lift ${l.lift.toFixed(3)}`,
        );
      }
      for (const a of lib.actions ?? []) {
        const c = lib.clips[a.clip];
        console.log(
          `  ${a.action.padEnd(15)} ${hex(BigInt(c.uid)).padStart(12)} ${c.name} ${c.duration.toFixed(2)} s`,
        );
      }
      return 0;
    }
    case 'library': {
      const dir = path.join(ctx.out('45'), 'anims');
      const t0 = performance.now();
      const build = buildAnimLibrary(forgeAnimSource(forge));
      publishAnimLibrary(dir, build);
      console.log(
        `anim library: ${build.library.clips.length} clips, ${build.library.melee.length} melee entries, ${build.library.locomotion?.length ?? 0} locomotion cycles, ${build.bin.length} bytes in ${Math.round(performance.now() - t0)} ms → ${dir}`,
      );
      return 0;
    }
    case 'scan': {
      const names = forge.index.forges
        .map((f) => f.name)
        .filter((n) => /^datapc64/i.test(n) && (all || !/ondemand/i.test(n)));
      let total = 0;
      let ok = 0;
      const t0 = performance.now();
      for (const n of names) {
        let ft = 0;
        let fo = 0;
        forEachSubOfForge(forge, n, (s) => {
          if (s.kind !== KIND_ANIM_CLIP) return;
          ft++;
          if (parseClip(s.payload)) fo++;
        });
        if (ft) console.log(`  ${n.padEnd(48)} ${fo}/${ft}`);
        total += ft;
        ok += fo;
      }
      console.log(`clips decoded: ${ok}/${total} in ${Math.round(performance.now() - t0)} ms`);
      return ok === total ? 0 : 1;
    }
    default:
      console.error('usage: character anim clip|graph|melee|render|loco|library|scan …');
      return 2;
  }
}
