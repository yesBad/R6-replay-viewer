/**
 * Per-weapon first-person clips of a character (unit 54): `characters/<hero>/fpanim.json` + `fpanim.bin`
 * (format: @r6/shared `FpAnimAsset`). Each weapon item of the operator → its animation set (the game's
 * per-weapon substitutions for the FP machines' placeholder clips, animation/fp.ts) → the hip and aimed
 * base poses, the full and tactical reloads and the fire kicks, packed like the animation library.
 *
 * The file has its own version (`FP_ANIM_VERSION`): a character build that is otherwise cached only
 * rebuilds this file (~0.5 s), so adding it does not rebuild every character.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { AnimClipInfo, FpAnimAsset, FpWeaponAnims, FpWeaponRole } from '@r6/shared';
import { FP_ANIM_FILE } from '@r6/shared';
import { CLIP_TICK_RATE, clipEvents, clipPhases, KIND_ANIM_CLIP, parseClip } from '../animation/clip';
import { weaponAnimSet } from '../animation/fp';
import { packClip } from '../animation/library';
import type { Forge } from '../core/forge';
import { kindOf, readSub } from './forgeRead';

/**
 * Bump when fpanim output changes for the same install. 1 (unit 54): hip / aimed base, reloads, fire.
 * 2: the weapon's own draw clip (the set's substitute for the generic FP draw 0x94A44DDB).
 */
export const FP_ANIM_VERSION = 2;
export const FP_ANIM_BIN = 'fpanim.bin';

export interface FpAnimBuild {
  asset: FpAnimAsset;
  bin: Uint8Array;
}

/** Build the per-weapon FP clips of a list of weapon items. */
export function buildFpAnims(
  forge: Forge,
  items: readonly { slot?: number; itemUid: bigint }[],
): FpAnimBuild {
  const clips: AnimClipInfo[] = [];
  const parts: Uint8Array[] = [];
  const index = new Map<bigint, number>();
  let offset = 0;
  const add = (uid: bigint, name: string): number | undefined => {
    const known = index.get(uid);
    if (known !== undefined) return known;
    if (kindOf(forge, uid) !== KIND_ANIM_CLIP) return undefined;
    const s = readSub(forge, uid);
    const c = s ? parseClip(s.payload) : undefined;
    if (!c) return undefined;
    const bytes = packClip(c);
    const ci = clips.length;
    index.set(uid, ci);
    const info: AnimClipInfo = {
      uid: uid.toString(),
      name,
      duration: c.duration,
      offset,
      length: bytes.length,
      tracks: c.tracks.length,
      phases: clipPhases(c).map((x) => x.tick / CLIP_TICK_RATE),
    };
    const ev = clipEvents(c);
    if (ev.length) info.events = ev.map((e) => ({ t: e.tick / CLIP_TICK_RATE, id: e.id }));
    clips.push(info);
    parts.push(bytes);
    offset += bytes.length;
    return ci;
  };
  const weapons: FpWeaponAnims[] = [];
  for (const it of items) {
    const w: FpWeaponAnims = { itemUid: it.itemUid.toString(), clips: {} };
    if (it.slot !== undefined) w.slot = it.slot;
    const set = weaponAnimSet(forge, it.itemUid);
    if (set) {
      w.set = set.set.toString();
      for (const [role, uid] of Object.entries(set.roles) as [FpWeaponRole, bigint][]) {
        const ci = add(uid, role);
        if (ci !== undefined) w.clips[role] = ci;
      }
    }
    weapons.push(w);
  }
  const bin = new Uint8Array(offset);
  let o = 0;
  for (const p of parts) {
    bin.set(p, o);
    o += p.length;
  }
  return {
    asset: {
      format: 'r6-fpanim',
      version: FP_ANIM_VERSION,
      builtAt: new Date().toISOString(),
      bin: FP_ANIM_BIN,
      clips,
      weapons,
    },
    bin,
  };
}

/** The published fpanim manifest of a character dir (undefined when missing / unreadable / stale). */
export function readFpAnims(dir: string): FpAnimAsset | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, FP_ANIM_FILE), 'utf8')) as FpAnimAsset;
    return j?.format === 'r6-fpanim' && j.version === FP_ANIM_VERSION && Array.isArray(j.weapons)
      ? j
      : undefined;
  } catch {
    return undefined;
  }
}

/** Write fpanim.bin then fpanim.json (manifest last). */
export function writeFpAnims(dir: string, build: FpAnimBuild): void {
  fs.writeFileSync(path.join(dir, build.asset.bin), build.bin);
  fs.writeFileSync(path.join(dir, FP_ANIM_FILE), JSON.stringify(build.asset));
}

/** Build and write the fpanim files of a character dir unless current ones exist; never throws. */
export function ensureFpAnims(
  forge: Forge,
  dir: string,
  items: readonly { slot?: number; itemUid: bigint }[],
  log?: (msg: string) => void,
): FpAnimAsset | undefined {
  const cur = readFpAnims(dir);
  if (cur) return cur;
  try {
    const t0 = performance.now();
    const build = buildFpAnims(forge, items);
    writeFpAnims(dir, build);
    log?.(
      `fpanim: ${build.asset.weapons.filter((w) => w.set).length}/${items.length} weapons with a set, ${build.asset.clips.length} clips, ${build.bin.length} B in ${Math.round(performance.now() - t0)} ms`,
    );
    return build.asset;
  } catch (e) {
    log?.(`fpanim: ${(e as Error).message}`);
    return undefined;
  }
}
