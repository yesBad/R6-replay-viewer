/**
 * Unit 58: the item a followed player holds in first person besides a weapon, from the replay's own
 * triggers, and the gadget model drawn in the hands.
 *
 *  - Gadget slots (switch to slot 4 / 5): the loadout entry of the slot names the item (its UI ids, which
 *    fpanim.json `items[].ui` lists). Equip from the switch, then the hold loop; a deploy event plays the
 *    deploy clip so that it ends at the event (the clip carries the model down to the floor: Ash's claymore
 *    socket is 1.47 m below the eye at its end, 0.37 m from the right hand); a hand throw plays the item's
 *    throw clip with the release `THROW_LEAD` into it (the replay switches to a thrown gadget at the release).
 *    After a throw or a deploy the hands hold no model until the next switch.
 *  - Drone (switch to slot 1 with a drone deploy at it): the drone throw, release at the deploy event; then
 *    the drone phone until the next switch, its unequip clip ending at that switch.
 *  - Before a drone owner's first switch (the preparation phase is spent on the drone): the phone, its
 *    unequip ending at the first switch (Ash, Outback R02: present from 45.5 s, first switch 46.02 s).
 *    Unit 71: the phone's model on the socket (`SOCKET_MODELS`).
 *
 * Where the replay has no trigger (no equip time for a hand throw, no detonation of a nitro cell, no use of
 * the phone besides holding it) nothing is invented: the clips above are the only ones played.
 */
import type { FpItemAnims, FpItemKind, GadgetEvent, RoundData, WeaponSwitchEvent } from '@r6/shared';
import * as THREE from 'three';
import { type GadgetModel, gadgetModel, loadGadgets, readyGadgetModel } from '../../data/gadgets';
import type { LoadedWeapon, RigidSource } from './assets';
import { type FpItemClips, fpAnims, THROW_LEAD } from './fpanim';
import { THROW_SWITCH_AFTER, THROW_SWITCH_BEFORE } from './timeline';

/**
 * Item kinds whose gadget model is drawn on the FP weapon socket (and the 3P socket, unit 61). Unit 71:
 * the drone phone too. Unit 58 left it out: its model then was the rappel's carabiner (slot 10), skinned
 * to b_22E53C03 and lying sideways on the socket. The phone (forge fpitems.ts `PAWN_PHONE`) is a
 * smartphone, screen normal along its model z, long axis along model y. In the FP DroneTablet hold
 * 0x254CE1A2 the socket sits between the hands' attach bones (SOCKET_ATT_LHand / RHand, 0.18 m apart),
 * 0.14 m ahead of the eye, its z axis on the view's −Y: the phone is landscape, its screen towards the
 * eye. In the 3P drone-use loop 0x254CCDE3 both hands' 3P attach bones (SOCKET_ATT_LHandGun / RHandGun)
 * meet on the socket, axis-aligned with the body: the phone lies screen up at the chest. That the phone's
 * frame is the socket's (no offset in the data) is the judgement every socket item makes. The knife is not
 * a socket model (heldModels.ts); the phone is switchable (heldModels.ts `socketModel`).
 */
export const SOCKET_MODELS: ReadonlySet<FpItemKind> = new Set<FpItemKind>([
  'throwable',
  'deployable',
  'gadget',
  'drone',
  'phone',
]);

/** Unit 58 switch (e2e A/B): false = unit 54's empty-handed gadgets (no item clips, no models). */
export const fpItemFlags = { items: true };

/** Replay slots of the loadout: 1 drone, 4 / 5 gadgets. */
const DRONE_SLOT = 1;
const GADGET_SLOTS: ReadonlySet<number> = new Set([4, 5]);
/** How long after a hand throw its clip may still play (s). */
const THROW_SPAN = 2;
/** The drone throw clip (0x254CD7A5, state High) is 0.6 s: the phone follows when it ends. */
const DRONE_THROW = 0.6;

interface PlayerItems {
  switches: { t: number; slot?: number }[];
  /** Gadget deploy events (drone: `gadget === 'drone'`). */
  deploys: { t: number; drone: boolean }[];
  /** Loadout ids per replay slot. */
  loadout: Map<number, string[]>;
}

const indexCache = new WeakMap<RoundData, PlayerItems[]>();

function playerItems(round: RoundData): PlayerItems[] {
  let idx = indexCache.get(round);
  if (idx) return idx;
  const n = round.players.length;
  idx = Array.from({ length: n }, () => ({ switches: [], deploys: [], loadout: new Map() }));
  for (const e of round.events) {
    if (e.kind === 'weaponSwitch') {
      const s = e as WeaponSwitchEvent & { slot?: number };
      if (s.player >= 0 && s.player < n) idx[s.player].switches.push({ t: s.t, slot: s.slot });
    } else if (e.kind === 'gadget') {
      const g = e as GadgetEvent;
      if (g.action === 'deploy' && g.player !== undefined && g.player >= 0 && g.player < n)
        idx[g.player].deploys.push({ t: g.t, drone: g.gadget === 'drone' });
    }
  }
  for (const l of round.loadouts ?? []) {
    const p = l.playerIndex;
    if (p === undefined || p < 0 || p >= n) continue;
    for (const it of l.items) {
      if (it.slot === undefined) continue;
      const ids = [it.itemUid, it.weaponHash].filter((x): x is string => !!x && x !== '0');
      if (ids.length) idx[p].loadout.set(it.slot, ids);
    }
  }
  for (const p of idx) {
    p.switches.sort((a, b) => a.t - b.t);
    p.deploys.sort((a, b) => a.t - b.t);
  }
  indexCache.set(round, idx);
  return idx;
}

/** What the hands hold at t and where its clips are. */
export interface HeldItemState {
  /** Which item: a loadout slot's, the drone or the drone phone. */
  kind: 'slot' | 'drone' | 'phone';
  /** Loadout ids (kind 'slot'). */
  ids?: string[];
  /** Seconds since the switch to the item (equip clip; undefined: none). */
  since?: number;
  /** Seconds relative to the throw release. */
  throwFor?: number;
  /** Seconds relative to the deploy event (the deploy clip ends at 0). */
  deployFor?: number;
  /** Seconds relative to the switch away (the unequip clip ends at 0). */
  unequipFor?: number;
  /** The model is in the hands (not yet thrown / deployed). */
  model: boolean;
}

function lastAtOrBefore<T extends { t: number }>(list: readonly T[], t: number): number {
  let k = -1;
  for (let i = 0; i < list.length && list[i].t <= t; i++) k = i;
  return k;
}

/**
 * The held item of player `i` at t (undefined: a weapon or nothing; the current behaviour applies).
 * `throws` = the timeline's hand-throw releases of the player.
 */
export function heldItemAt(
  round: RoundData,
  i: number,
  t: number,
  throws: ArrayLike<number> | undefined,
): HeldItemState | undefined {
  const p = playerItems(round)[i];
  if (!p) return undefined;
  const sw = p.switches;
  const k = lastAtOrBefore(sw, t);
  const next = sw[k + 1];
  const hasDrone = p.loadout.has(DRONE_SLOT);

  // drone throw (release at the drone deploy), then the phone until the next switch
  for (let d = p.deploys.length - 1; d >= 0; d--) {
    const e = p.deploys[d];
    if (!e.drone || e.t - THROW_LEAD > t) continue;
    const at = sw.findIndex((s) => s.slot === DRONE_SLOT && Math.abs(s.t - e.t) <= 0.5);
    if (at < 0) break;
    if (t - e.t <= DRONE_THROW - THROW_LEAD && t < (sw[at + 1]?.t ?? Infinity))
      return { kind: 'drone', throwFor: t - e.t, model: t < e.t };
    const after = sw.find((s) => s.t > e.t);
    if (after && t < after.t && (k < 0 || sw[k].t <= e.t + 0.5))
      return { kind: 'phone', unequipFor: t - after.t, model: true };
    break;
  }
  // the phone before a drone owner's first switch
  if (k < 0 && hasDrone && sw.length) return { kind: 'phone', unequipFor: t - sw[0].t, model: true };

  // hand throws: the wind-up starts before the switch the replay logs at the release
  if (throws)
    for (let r = throws.length - 1; r >= 0; r--) {
      const rt = throws[r];
      if (rt - THROW_LEAD > t) continue;
      if (t - rt > THROW_SPAN) break;
      const s = sw.find((x) => x.t >= rt - THROW_SWITCH_BEFORE && x.t <= rt + THROW_SWITCH_AFTER);
      const ids = s?.slot !== undefined && GADGET_SLOTS.has(s.slot) ? p.loadout.get(s.slot) : undefined;
      if (ids) return { kind: 'slot', ids, throwFor: t - rt, model: t < rt };
      break;
    }

  // a gadget slot: equip, hold, deploy
  const cur = sw[k];
  if (!cur || cur.slot === undefined || !GADGET_SLOTS.has(cur.slot)) return undefined;
  const ids = p.loadout.get(cur.slot);
  if (!ids) return undefined;
  const end = next?.t ?? Infinity;
  const out: HeldItemState = { kind: 'slot', ids, since: t - cur.t, model: true };
  const dep = p.deploys.find((d) => !d.drone && d.t > cur.t && d.t < end && d.t >= t);
  const done = p.deploys.some((d) => !d.drone && d.t > cur.t && d.t < t);
  if (dep) out.deployFor = t - dep.t;
  if (done) out.model = false;
  if (throws)
    for (let r = 0; r < throws.length; r++)
      if (throws[r] > cur.t - THROW_SWITCH_BEFORE && throws[r] <= t) out.model = false;
  return out;
}

/** The fpanim item a held state names (undefined until the hero's fpanim.json has loaded). */
export function itemClips(hero: string, s: HeldItemState): FpItemClips | undefined {
  if (s.kind === 'phone') return fpAnims.item(hero, (it) => it.kind === 'phone' && !!it.clips.hold);
  if (s.kind === 'drone') return fpAnims.item(hero, (it) => it.kind === 'drone' && !!it.clips.throw);
  const ids = s.ids ?? [];
  return fpAnims.item(hero, (it: FpItemAnims) => !!it.clips.hold && it.ui.some((u) => ids.includes(u)));
}

/**
 * Unit 61: the fpanim item with third-person clips that a held state names (the drone throw has none:
 * undefined, as before fpanim version 4).
 */
export function itemClips3p(hero: string, s: HeldItemState): FpItemClips | undefined {
  if (s.kind === 'phone')
    return fpAnims.item(hero, (it) => it.kind === 'phone' && it.clips3p?.hold !== undefined);
  if (s.kind === 'drone') return undefined;
  const ids = s.ids ?? [];
  return fpAnims.item(hero, (it: FpItemAnims) => !!it.clips3p && it.ui.some((u) => ids.includes(u)));
}

/**
 * Largest model drawn in the hands (m, bounding-box edge). Held models measured on Outback R02: claymore,
 * drone, Grzmot, jammer ≤ 0.53 m. Unit 71: measured on the model as the holder draws it (`drawnSize`: every
 * mesh rigid, its stored vertices = the bind pose the gadget build bakes), not on the skinned template.
 * Unit 58 measured the template (`Box3.setFromObject`, which skins with the bones' current matrices) before
 * any `updateMatrixWorld` and took Gridlock's Trax 238373641084 for its deployed mat (1.21 × 1.39 m); its
 * bind pose is the folded canister, 0.174 × 0.174 × 0.19 m (`heldSizes`; the template measures the same
 * once `gadgetWeapon` has updated its matrices), so it is drawn like the other throwables.
 */
export const HELD_MAX = 1;

/** Unit 71: per gadget uid, the model as drawn and the skinned template (bounding-box edges, m). */
export const heldSizes = new Map<string, { drawn: number[]; template: number[]; held: boolean }>();

/** Unit 71: bounding-box size of a holder source as drawn (every part rigid, in the model frame). */
export function drawnSize(w: LoadedWeapon): THREE.Vector3 {
  const box = new THREE.Box3();
  const part = new THREE.Box3();
  for (const r of w.part.rigid) {
    if (!r.geometry.boundingBox) r.geometry.computeBoundingBox();
    if (r.geometry.boundingBox) box.union(part.copy(r.geometry.boundingBox).applyMatrix4(r.matrix));
  }
  return box.isEmpty() ? new THREE.Vector3() : box.getSize(new THREE.Vector3());
}

const weapons = new Map<string, LoadedWeapon | null>();
const requested = new Set<string>();

/**
 * The gadget model of an item as a holder weapon (model frame = the FP weapon socket, like a weapon GLB);
 * undefined while loading or without a model. The first call requests the build (`assets:ensureGadgets`).
 */
export function itemWeapon(uid: string | undefined): LoadedWeapon | undefined {
  if (!uid) return undefined;
  const have = weapons.get(uid);
  if (have !== undefined) return have ?? undefined;
  if (!requested.has(uid)) {
    requested.add(uid);
    void loadGadgets([uid]).then(() => gadgetModel(uid));
  }
  const m = readyGadgetModel(uid);
  if (!m) return undefined;
  const g = gadgetWeapon(uid, m);
  const size = drawnSize(g);
  const tpl = new THREE.Box3().setFromObject(m.template).getSize(new THREE.Vector3());
  const held = Math.max(size.x, size.y, size.z) <= HELD_MAX;
  const r3 = (v: THREE.Vector3) => [v.x, v.y, v.z].map((x) => Math.round(x * 1000) / 1000);
  heldSizes.set(uid, { drawn: r3(size), template: r3(tpl), held });
  const w = held ? g : null;
  weapons.set(uid, w);
  return w ?? undefined;
}

/** A loaded gadget model → a `WeaponHolder` source (every mesh rigid, in the model frame). */
export function gadgetWeapon(uid: string, model: GadgetModel): LoadedWeapon {
  const root = model.template;
  root.updateMatrixWorld(true);
  const inv = root.matrixWorld.clone().invert();
  const rigid: RigidSource[] = [];
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh) return;
    rigid.push({ geometry: m.geometry, material: m.material, matrix: inv.clone().multiply(m.matrixWorld) });
  });
  return {
    slot: 0,
    itemUid: uid,
    key: `item:${uid}`,
    part: { rigid, skinned: [] },
    offset: [0, 0, 0],
    muzzle: [0, 0, 0],
    sightHeight: 0,
  };
}
