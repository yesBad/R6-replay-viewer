/**
 * Unit 68: third-person holster and draw on the replay's weapon switches, from the game's holster / draw
 * machine 0x3465065304 (fpanim `clips3p`: holster, holsterPistol, draw, drawShield).
 *
 * Replay timing (from the data, `docs/units/68-tp-weapons.md`): the inventory's held slot (0xEB28D56F)
 * goes to 0 when a weapon → weapon switch starts and the switch event comes when the new slot appears.
 * The empty span is the holster: the machine enters "Holster" on `PawnWeapon_EquipState == 1` and every
 * Holster / Draw play node binds `PawnWeapon_Anim_Total_Time`, so the 0.833 s clip runs over the game's
 * switch time. The draw starts on the event; the earliest shot after a switch is 0.42 s later (Chalet R02),
 * so the gun is up by then.
 *
 *  - Holster: over [start, switch], start = the event's `holsterAt` (rec-parser: the start of the empty-hand
 *    span) when it is a holster's length (`HOLSTER_SPAN_MAX`), else the corpus median span (`HOLSTER_SPAN`).
 *  - Draw: from the switch, at the clip's own rate (judgement: the game's draw total time is not in the
 *    replay); it fades out over its last `DRAW_FADE` and yields to the first shot after the switch.
 *  - The holster's end blends into the draw over the machine's 0.1 s transition.
 * Seek-exact: a function of the switch list, the shots and t only.
 */
import type { U64 } from '@r6/shared';
import { smoothstep } from './math3';

/** A weapon switch as the timeline keeps it (WeaponSwitchEvent + rec-parser's slot fields). */
export interface SwitchKey {
  t: number;
  to: U64;
  /** Slot now in hand (2 primary, 3 secondary, 4 / 5 gadget, 1 drone), rec-parser's augmentation. */
  slot?: number;
  fromSlot?: number;
  initial?: boolean;
  /** Start of the empty-hand span before the switch (s), from rec-parser (`WeaponSwitchEvent.holsterAt`). */
  holsterAt?: number;
}

/**
 * Median empty-hand span (held slot 0) before a weapon → weapon switch, by the slot drawn (s). Outback R02 +
 * Chalet R02: primary → secondary 0.687 / 0.706 / 1.018 (min / median / max, n 12; 3 switches have no
 * empty span), secondary → primary 0.999 / 1.024 / 1.270 (n 11; two spans of 6.0 and 52.3 s left out). The
 * spans cluster per weapon (0.69–0.71 and 0.99–1.02 to the secondary), so the per-switch value the parser
 * could give is better (integration need). Gadget → weapon switches have 0.14–0.18 s, weapon → gadget none.
 */
export const HOLSTER_SPAN: Readonly<Record<2 | 3, number>> = { 2: 1.024, 3: 0.706 };
/**
 * Longest empty-hand span taken as a holster (s). Over 12 rounds of 6 matches (487 switches with a span),
 * weapon → weapon spans run 0.67–1.18 s (p90; unit 68's clean maximum 1.27 s); the longer ones (1.7–52 s)
 * are reinforcing, drones and gadgets in between, where the median holster is used instead (judgement).
 */
export const HOLSTER_SPAN_MAX = 1.3;
/** The machine's Holster → Draw transition blend (0x3465065304, f32 0.1). */
export const SWITCH_BLEND = 0.1;
/** Judgement: the draw fades into the aim over its last 0.2 s (the FP draw's fade, fpanim.ts). */
export const DRAW_FADE = 0.2;

/**
 * Unit 68 switches (e2e A/B): holster / draw clips, the damped mirror, the shield sweep and the mirrored
 * reload. Off: unit 64's behaviour (switch lowering, the lean-weighted mirror, the master sweep).
 */
export const tpWeaponFlags = { switch: true, mirrorDamp: true, shield: true, reloadMirror: true };

/** `characters.tpWeapons(flags?)`: set any of the switches; returns them. */
export function tpWeaponsHook(f?: Partial<typeof tpWeaponFlags>): typeof tpWeaponFlags {
  if (f && typeof f === 'object')
    for (const k of Object.keys(tpWeaponFlags) as (keyof typeof tpWeaponFlags)[])
      if (typeof f[k] === 'boolean') tpWeaponFlags[k] = f[k] as boolean;
  return { ...tpWeaponFlags };
}

const isGun = (slot?: number): slot is 2 | 3 => slot === 2 || slot === 3;

/** A weapon → weapon switch with a holster phase. */
export function holsters(s: SwitchKey): boolean {
  return !s.initial && isGun(s.fromSlot) && isGun(s.slot) && s.fromSlot !== s.slot;
}

/** Start of a switch's holster (s). */
export function holsterStart(s: SwitchKey): number {
  const span = isGun(s.slot) ? HOLSTER_SPAN[s.slot] : 0;
  const own = s.holsterAt !== undefined ? s.t - s.holsterAt : 0;
  return own > 0 && own <= HOLSTER_SPAN_MAX ? (s.holsterAt as number) : s.t - span;
}

export interface SwitchClipRef {
  /** Which clip: the outgoing weapon's holster (slot fromSlot) or the drawn weapon's draw. */
  role: 'holster' | 'draw';
  /** Slot of the weapon whose clip plays. */
  slot: 2 | 3;
  /** Clip progress: 0..1 of the clip (holster, stretched over its span) or seconds (draw). */
  u: number;
  /** Blend weight over what is under it. */
  w: number;
}

export interface SwitchPhase {
  /** Layers, applied in order: the first over the aim, each next one over the previous. */
  layers: SwitchClipRef[];
  /** The switch the phase belongs to. */
  at: number;
}

function firstAtOrAfter(a: Float64Array | undefined, t: number): number | undefined {
  if (!a?.length) return undefined;
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] < t) lo = m + 1;
    else hi = m;
  }
  return lo < a.length ? a[lo] : undefined;
}

/**
 * The holster / draw layers at t for a player's switches (ascending), or null. `drawDur(slot)` is the
 * drawn weapon's draw clip length (s; undefined: no draw clip). `shots`: the player's fired rounds.
 */
export function switchPhaseAt(
  switches: readonly SwitchKey[],
  t: number,
  drawDur: (slot: 2 | 3) => number | undefined,
  shots?: Float64Array,
): SwitchPhase | null {
  // the last switch at or before t, the first after
  let i = -1;
  for (let k = switches.length - 1; k >= 0; k--)
    if (switches[k].t <= t) {
      i = k;
      break;
    }
  const next = switches[i + 1];
  if (next && holsters(next)) {
    const start = holsterStart(next);
    if (t >= start && next.t > start) {
      const u = (t - start) / (next.t - start);
      return {
        at: next.t,
        layers: [
          { role: 'holster', slot: next.fromSlot as 2 | 3, u, w: smoothstep(0, SWITCH_BLEND, t - start) },
        ],
      };
    }
  }
  const s = switches[i];
  if (!s || s.initial || !isGun(s.slot)) return null;
  const dur = drawDur(s.slot);
  const tau = t - s.t;
  if (dur === undefined || tau >= dur) return null;
  let w = 1 - smoothstep(dur - DRAW_FADE, dur, tau);
  // a shot after the switch: the gun is up
  const shot = firstAtOrAfter(shots, s.t);
  if (shot !== undefined && shot <= t) w *= 1 - smoothstep(shot, shot + SWITCH_BLEND, t);
  if (w <= 0) return null;
  const draw: SwitchClipRef = { role: 'draw', slot: s.slot, u: tau, w };
  if (holsters(s) && tau < SWITCH_BLEND)
    return {
      at: s.t,
      layers: [
        { role: 'holster', slot: s.fromSlot as 2 | 3, u: 1, w },
        { ...draw, w: smoothstep(0, SWITCH_BLEND, tau) },
      ],
    };
  return { at: s.t, layers: [draw] };
}
