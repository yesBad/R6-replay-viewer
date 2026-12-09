/**
 * Per-weapon first-person clips of a character (unit 54): `characters/<hero>/fpanim.json` + `fpanim.bin`
 * (format: @r6/shared `FpAnimAsset`). Each weapon item of the operator → its animation set (the game's
 * per-weapon substitutions for the FP machines' placeholder clips, animation/fp.ts) → the hip and aimed
 * base poses, the full and tactical reloads and the fire kicks, packed like the animation library.
 *
 * Unit 58: the `items` section (version 3): the operator's gadgets, drone and drone phone with their FP clips
 * and the gadget model to draw (character/fpitems.ts). Unit 61 (version 4): their third-person clips.
 * Unit 64 (version 5): each weapon's third-person aim clips (`weapons[].clips3p`) and the bone mirror
 * table of the 3P left lean (`mirror`). Unit 68 (version 6): the 3P holster, draw and one-handed (shield)
 * clips (`clips3p`: holster, holsterPistol, draw, drawShield, oneHand). Unit 71 (version 7): the melee
 * knife (`items[]` kind 'knife', operator slot 12, model only) and the drone phone's model (operator
 * slot 16 or the pawn's phone; unit 58 read the slot-10 rappel's carabiner).
 *
 * The file has its own version (`FP_ANIM_VERSION`): a character build that is otherwise cached only
 * rebuilds this file (~0.5 s), so adding it does not rebuild every character.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {
  AnimClipInfo,
  FpAnimAsset,
  FpItemAnims,
  FpItemRole,
  FpWeaponAnims,
  FpWeaponRole,
  TpItemRole,
  TpWeaponRole,
} from '@r6/shared';
import { FP_ANIM_FILE } from '@r6/shared';
import { CLIP_TICK_RATE, clipEvents, clipPhases, KIND_ANIM_CLIP, parseClip } from '../animation/clip';
import {
  MIRROR_SKELETON,
  parseMirrorTable,
  TP_SET_ONLY,
  TP_WEAPON_CLIPS,
  weaponAnimSet,
} from '../animation/fp';
import { packClip } from '../animation/library';
import type { Forge } from '../core/forge';
import { kindOf, readSub } from './forgeRead';
import { type FpItemSource, fpItemSources } from './fpitems';

/**
 * Bump when fpanim output changes for the same install. 1 (unit 54): hip / aimed base, reloads, fire.
 * 2: the weapon's own draw clip (the set's substitute for the generic FP draw 0x94A44DDB).
 * 3 (unit 58): the held items (`items`: gadgets, drone, drone phone).
 * 4 (unit 61): the held items' third-person clips (`items[].clips3p`).
 * 5 (unit 64): the weapons' third-person aim clips (`weapons[].clips3p`) and the mirror table (`mirror`).
 * 6 (unit 68): the 3P holster, draw and one-handed (shield) clips.
 * 7 (unit 71): the melee knife among the held items (`items[].kind` 'knife', its model only); the drone
 *   phone is the operator's phone object (slot 16, else the pawn's), not the slot-10 rappel.
 * 8 (unit 83): carried shields among the held items (`items[].kind` 'shield', `items[].shield`: the held
 *   model, its rest frame and Montagne's fold clips).
 * 9 (unit 83b): Clash's CCE, a pawn-rooted shield (`items[].shield.carry`: the CCE machine's carry clip,
 *   `.hold`: her FP hold with it); every other character's items are unchanged.
 */
export const FP_ANIM_VERSION = 9;
export const FP_ANIM_BIN = 'fpanim.bin';

export interface FpAnimBuild {
  asset: FpAnimAsset;
  bin: Uint8Array;
}

/** Build the per-weapon FP clips of a list of weapon items (unit 58: and of the held items). */
export function buildFpAnims(
  forge: Forge,
  items: readonly { slot?: number; itemUid: bigint }[],
  gadgets: readonly FpItemSource[] = [],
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
    // unit 64: the 3P aim clips (the set's substitutes, else the 3P machines' own)
    const clips3p: NonNullable<FpWeaponAnims['clips3p']> = {};
    for (const [role, uid] of Object.entries(set?.roles3p ?? TP_WEAPON_CLIPS) as [TpWeaponRole, bigint][]) {
      // unit 68: the one-handed sweep only where the set replaces it
      if (TP_SET_ONLY.has(role) && uid === TP_WEAPON_CLIPS[role]) continue;
      const ci = add(uid, `3p.${role}`);
      if (ci !== undefined) clips3p[role] = ci;
    }
    if (Object.keys(clips3p).length) w.clips3p = clips3p;
    weapons.push(w);
  }
  const held: FpItemAnims[] = [];
  for (const g of gadgets) {
    const it: FpItemAnims = {
      itemUid: g.itemUid.toString(),
      slot: g.slot,
      kind: g.kind,
      ui: g.ui.map(String),
      clips: {},
    };
    if (g.model !== undefined) it.model = g.model.toString();
    if (g.set !== undefined) it.set = g.set.toString();
    for (const [role, uid] of Object.entries(g.roles) as [FpItemRole, bigint][]) {
      const ci = add(uid, `${g.kind}.${role}`);
      if (ci !== undefined) it.clips[role] = ci;
    }
    const clips3p: NonNullable<FpItemAnims['clips3p']> = {};
    for (const [role, uid] of Object.entries(g.roles3p ?? {}) as [TpItemRole, bigint][]) {
      const ci = add(uid, `${g.kind}.3p.${role}`);
      if (ci !== undefined) clips3p[role] = ci;
    }
    if (Object.keys(clips3p).length) it.clips3p = clips3p;
    // unit 83: a carried shield's held model and fold clips
    if (g.shield) {
      const sh: NonNullable<FpItemAnims['shield']> = {};
      if (g.shield.held !== undefined) sh.held = g.shield.held.toString();
      if (g.shield.rest) sh.rest = g.shield.rest;
      const fold = g.shield.fold !== undefined ? add(g.shield.fold, 'shield.fold') : undefined;
      const unfold = g.shield.unfold !== undefined ? add(g.shield.unfold, 'shield.unfold') : undefined;
      if (fold !== undefined) sh.fold = fold;
      if (unfold !== undefined) sh.unfold = unfold;
      // unit 83b: a pawn-rooted shield's carry pose and the FP hold with it
      const carry = g.shield.carry !== undefined ? add(g.shield.carry, 'shield.carry') : undefined;
      const hold = g.shield.hold !== undefined ? add(g.shield.hold, 'shield.hold') : undefined;
      if (carry !== undefined) sh.carry = carry;
      if (hold !== undefined) sh.hold = hold;
      it.shield = sh;
    }
    held.push(it);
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
      items: held,
      ...mirrorOf(forge),
    },
    bin,
  };
}

/** Unit 64: the 3P mirror table (absent when the skeleton or its table is missing). */
function mirrorOf(forge: Forge): Pick<FpAnimAsset, 'mirror'> {
  const s = readSub(forge, MIRROR_SKELETON);
  const pairs = s ? parseMirrorTable(s.payload) : [];
  return pairs.length ? { mirror: { skeleton: MIRROR_SKELETON.toString(), pairs } } : {};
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

/**
 * Build and write the fpanim files of a character dir unless current ones exist; never throws. Unit 58:
 * `heroUid` (the hero name uid) adds the operator's held items.
 */
export function ensureFpAnims(
  forge: Forge,
  dir: string,
  items: readonly { slot?: number; itemUid: bigint }[],
  log?: (msg: string) => void,
  heroUid?: bigint,
): FpAnimAsset | undefined {
  const cur = readFpAnims(dir);
  if (cur) return cur;
  try {
    const t0 = performance.now();
    const gadgets = heroUid !== undefined ? fpItemSources(forge, heroUid, log) : [];
    const build = buildFpAnims(forge, items, gadgets);
    writeFpAnims(dir, build);
    log?.(
      `fpanim: ${build.asset.weapons.filter((w) => w.set).length}/${items.length} weapons with a set, ${gadgets.length} items, ${build.asset.clips.length} clips, ${build.bin.length} B in ${Math.round(performance.now() - t0)} ms`,
    );
    return build.asset;
  } catch (e) {
    log?.(`fpanim: ${(e as Error).message}`);
    return undefined;
  }
}
