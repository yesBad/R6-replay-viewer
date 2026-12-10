/**
 * World layer records and the game's per-round layer selection (unit 135, map3d.md "World layers").
 *
 * The World payload lists its layers in 24-byte records `u16 index, u16 0xFBF8, u32 0, u32 class, u64 layer`
 * and, for one class, a u64 tag right after the layer uid:
 *   - `0xC5B68CCF`: main layers. Always loaded.
 *   - `0x25CEE2BE`: optional layers, `… u64 layer, u64 tag` (tag kind 0x841B1EBA, an empty resource). The game
 *     loads one only when its tag is switched on for the round: by the game mode, a game-mode setting or the
 *     playlist (each lists tags among its references), or by the replay header's `additionaltags`.
 * Optional layers hold what one mode needs (bomb sites, hostage, secure-area objective props) and set dressing the
 * game never loads in PvP, such as the closed panels over Chalet's breakable windows.
 *
 * A layer's members may be layers, entities or group entities; an entity reached from a main layer is always
 * drawn, one reached only from optional layers is drawn when any of them is on.
 */
import { GAME_MODES, LAYER_PLAYLISTS } from '@r6/game-data';
import { KIND } from './kinds';
import { scanUids } from './scan';
import type { WorldResource, WorldSource } from './source';

/** Layer record classes in the World payload (u32 right before the layer uid). */
export const LAYER_RECORD = {
  MAIN: 0xc5b68ccf,
  OPTIONAL: 0x25cee2be,
} as const;

/** Tag resource kind (empty payload; referenced by optional layer records, modes, settings and playlists). */
export const TAG_KIND = 0x841b1eba;
/** Game mode (`header.gamemodeid`). */
export const GAME_MODE_KIND = 0xde321fa3;
/** Game-mode setting (`header.gmsetting`). */
export const GM_SETTING_KIND = 0x6afaebbf;
/** Playlist category (`header.playlistcategory`): lists worlds, the modes, their settings and tags. */
export const PLAYLIST_KIND = 0x3db8f610;

export interface WorldLayerRef {
  uid: bigint;
  /**
   * Record class `0x25CEE2BE` with a tag resource after the layer uid; a main layer otherwise (unknown classes,
   * and tags this install does not index, are treated as main).
   */
  optional: boolean;
  tag?: bigint;
}

/** The World's layer records, in payload order (indexed layers only). */
export function worldLayerRefs(src: WorldSource, world: WorldResource, worldUid: bigint): WorldLayerRef[] {
  const p = world.payload;
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out: WorldLayerRef[] = [];
  for (const r of scanUids(src, p, { from: 4, exclude: worldUid })) {
    if (src.kindOf(r.uid) !== KIND.LAYER) continue;
    const cls = r.at >= 4 ? d.getUint32(r.at - 4, true) : 0;
    const tag = cls === LAYER_RECORD.OPTIONAL && r.at + 16 <= p.length ? d.getBigUint64(r.at + 8, true) : 0n;
    // a record whose tag is not a tag resource in this install stays a main layer (drawn, as before)
    if (tag && src.has(tag) && src.kindOf(tag) === TAG_KIND) out.push({ uid: r.uid, optional: true, tag });
    else out.push({ uid: r.uid, optional: false });
  }
  return out;
}

/**
 * Which optional layers (indices into `refs`) reach each entity. Entities reached from a main layer, and entities
 * no layer reaches, are absent (always drawn). `layerChildren`: a layer's members; `groupChildren`: a group
 * entity's child entities.
 */
export function entityLayers(
  refs: readonly WorldLayerRef[],
  layerChildren: ReadonlyMap<bigint, readonly bigint[]>,
  groupChildren: ReadonlyMap<bigint, readonly bigint[]>,
): Map<bigint, number[]> {
  const reach = (root: bigint): Set<bigint> => {
    const seen = new Set<bigint>([root]);
    const work = [root];
    const out = new Set<bigint>();
    while (work.length) {
      const u = work.pop() as bigint;
      const layer = layerChildren.has(u);
      if (!layer) out.add(u);
      for (const c of (layer ? layerChildren.get(u) : groupChildren.get(u)) ?? []) {
        if (seen.has(c)) continue;
        seen.add(c);
        work.push(c);
      }
    }
    return out;
  };
  const always = new Set<bigint>();
  for (const r of refs) if (!r.optional) for (const e of reach(r.uid)) always.add(e);
  const out = new Map<bigint, number[]>();
  refs.forEach((r, i) => {
    if (!r.optional) return;
    for (const e of reach(r.uid)) {
      if (always.has(e)) continue;
      const l = out.get(e);
      if (l) l.push(i);
      else out.set(e, [i]);
    }
  });
  return out;
}

/** Tags among a resource's references, and (depth > 0) among its references' references. */
export function referencedTags(src: WorldSource, uid: bigint, depth: number): Set<bigint> {
  const out = new Set<bigint>();
  const seen = new Set<bigint>();
  const visit = (u: bigint, left: number) => {
    if (seen.has(u)) return;
    seen.add(u);
    const r = src.has(u) ? src.read(u) : undefined;
    if (!r) return;
    for (const x of scanUids(src, r.payload, { from: 4, exclude: u })) {
      const k = src.kindOf(x.uid);
      if (k === TAG_KIND) out.add(x.uid);
      // never into worlds (a playlist lists its maps) or the mode's other catalogues
      else if (left > 0 && k !== KIND.WORLD && k !== 0x87ce3d94) visit(x.uid, left - 1);
    }
  };
  visit(uid, depth);
  return out;
}

/**
 * The known activators: the game modes and playlists in @r6/game-data, and the modes and game-mode settings
 * those playlists list. Uids that are not in this install are left out.
 */
export function layerActivators(src: WorldSource): { uid: bigint; kind: number }[] {
  const out = new Map<bigint, number>();
  const put = (u: bigint, want: number) => {
    if (out.has(u) || !src.has(u)) return;
    const k = src.kindOf(u);
    if (k === want) out.set(u, k);
  };
  for (const m of Object.keys(GAME_MODES)) put(BigInt(m), GAME_MODE_KIND);
  for (const p of LAYER_PLAYLISTS) {
    const pu = BigInt(p);
    put(pu, PLAYLIST_KIND);
    const r = out.has(pu) ? src.read(pu) : undefined;
    if (!r) continue;
    for (const x of scanUids(src, r.payload, { from: 4, exclude: pu })) {
      const k = src.kindOf(x.uid);
      if (k === GAME_MODE_KIND || k === GM_SETTING_KIND) put(x.uid, k);
    }
  }
  return [...out].map(([uid, kind]) => ({ uid, kind }));
}

/**
 * Activator uid (decimal) → the optional layers (indices into `layers`) it switches on, for every known
 * activator (an empty list still marks the activator as known). Modes and settings bring the tags they reference
 * and the tags of what they reference; a playlist only its own (it also lists every mode and map).
 */
export function layerSources(
  src: WorldSource,
  layers: readonly { tag: bigint }[],
  activators: readonly { uid: bigint; kind: number }[] = layerActivators(src),
): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const a of activators) {
    const tags = referencedTags(src, a.uid, a.kind === PLAYLIST_KIND ? 0 : 1);
    out[a.uid.toString()] = layers.flatMap((l, i) => (tags.has(l.tag) ? [i] : []));
  }
  return out;
}
