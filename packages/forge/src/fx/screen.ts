/**
 * Screen effects of the blinding gadgets and curves of light-less effect sets (unit 59, docs/research/fx.md
 * § Stun white-out).
 *
 * A blinding gadget's detonation (kind D62F1595: f32 @42 inner and @46 outer radius) names a status effect
 * (9A3EB4E8). The status effect places a screen effect set (5903F0D0, 297391108844, the same for the stun
 * and the flash pop) and carries a `<Name>FadeByTimeStrengthModifier` block whose value is 2.8 s for the
 * stun and 1.6 s for the flash pop. The screen set has seven keyed curves; the white-out is read as the only
 * one that starts at 1 and ends at 0 (1 until 0.6 s, 0 at 2.8 s).
 */
import type { FxEffectSetCurves, FxScreenEffect } from '@r6/shared';
import type { FxRefSource } from './effect';
import { KIND_EFFECT_SET, parseEffectSet, refsOfKind } from './effectSet';

export const KIND_DETONATION = 0xd62f1595;
export const KIND_STATUS_EFFECT = 0x9a3eb4e8;

/**
 * Detonations of the blinding gadgets (archetype → 7FE5F877 → E261EA92 → projectile 3ADFCF6C →
 * detonation): the stun grenade and the flash pop (Ying's Candela).
 */
export const FX_SCREEN_DETONATIONS: Readonly<Record<string, bigint>> = {
  stun: 104281054832n,
  flashPop: 104281054995n,
};

/** Detonation fields: inner / outer radius (m). */
export const DETONATION_FIELDS = { inner: 42, outer: 46 } as const;

const FADE_TAG = new TextEncoder().encode('FadeByTimeStrengthModifier');
/** The u32 before the fade value (8 B after the block's u64), 13 B before the f32. */
const FADE_VALUE_TAG = 0x808f658b;

const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
const hex = (v: number) => v.toString(16).padStart(8, '0');
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

function indexOf(b: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let o = from; o + needle.length <= b.length; o++) {
    for (let j = 0; j < needle.length; j++) if (b[o + j] !== needle[j]) continue outer;
    return o;
  }
  return -1;
}

/** The status effect's fade-by-time value (s), or undefined when its block is missing. */
export function statusFadeTime(b: Uint8Array): number | undefined {
  const at = indexOf(b, FADE_TAG);
  if (at < 0) return undefined;
  const dv = view(b);
  const end = at + FADE_TAG.length;
  for (let o = end; o + 17 <= b.length && o < end + 48; o++) {
    if (dv.getUint32(o, true) !== FADE_VALUE_TAG) continue;
    const v = dv.getFloat32(o + 13, true);
    return Number.isFinite(v) && v > 0 && v < 60 ? r4(v) : undefined;
  }
  return undefined;
}

/** A blinding gadget's screen effect from its detonation; undefined when a link is missing. */
export function readScreenEffect(
  src: FxRefSource,
  role: string,
  detonation: bigint,
): FxScreenEffect | undefined {
  const d = src.read(detonation, KIND_DETONATION);
  if (!d || d.kind !== KIND_DETONATION || d.payload.length < DETONATION_FIELDS.outer + 4) return undefined;
  const dv = view(d.payload);
  const inner = dv.getFloat32(DETONATION_FIELDS.inner, true);
  const outer = dv.getFloat32(DETONATION_FIELDS.outer, true);
  if (!(inner >= 0 && outer > inner && outer < 200)) return undefined;
  const status = refsOfKind(src, d.payload, KIND_STATUS_EFFECT, detonation, 1)[0];
  const s = status !== undefined ? src.read(status, KIND_STATUS_EFFECT) : undefined;
  if (status === undefined || !s) return undefined;
  const set = refsOfKind(src, s.payload, KIND_EFFECT_SET, status, 1)[0];
  const ss = set !== undefined ? src.read(set, KIND_EFFECT_SET) : undefined;
  if (set === undefined || !ss) return undefined;
  const info = parseEffectSet(ss.payload);
  const out: FxScreenEffect = {
    role,
    detonation: detonation.toString(),
    status: status.toString(),
    set: set.toString(),
    inner: r4(inner),
    outer: r4(outer),
    curves: info.curves.map((c) => ({ cls: hex(c.cls), t: c.t, v: c.v })),
  };
  const fade = statusFadeTime(s.payload);
  if (fade !== undefined) out.fadeTime = fade;
  const white = info.curves.find((c) => c.v.length >= 3 && c.v[0] >= 0.99 && c.v[c.v.length - 1] <= 0.01);
  if (white) out.curve = { t: white.t, v: white.v };
  return out;
}

/** Keyed curves of an effect set (for sets the renderer uses without a light); undefined when unreadable. */
export function readSetCurves(src: FxRefSource, role: string, set: bigint): FxEffectSetCurves | undefined {
  const r = src.read(set, KIND_EFFECT_SET);
  if (!r || r.kind !== KIND_EFFECT_SET) return undefined;
  const info = parseEffectSet(r.payload);
  if (!info.curves.length) return undefined;
  return { role, set: set.toString(), curves: info.curves.map((c) => ({ cls: hex(c.cls), t: c.t, v: c.v })) };
}
