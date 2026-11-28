/**
 * Animation graph records: which clip a named state plays.
 *
 * The animation graphs are state-machine records (kinds 0x49B72A1D / 0x7A73EE31 / 0x7C32F565). A clip
 * state node stores the clip as `0A <u64 clip uid>` and, a few dozen bytes later (51 in the melee
 * machine), its state name as `FF FF FF FF <u8 length> 01 <ASCII name>`. Blend-tree nodes (locomotion)
 * reference clips without an adjacent name. See docs/research/animation.md.
 */

/** State-machine record kinds that hold named clip states. */
export const KIND_STATE_MACHINE = 0x49b72a1d;
export const KIND_WEAPON_STATE_MACHINE = 0x7a73ee31;
export const KIND_GRAPH_ROOT = 0x7c32f565;

/** Bytes after the clip uid searched for the state name. */
const NAME_WINDOW = 120;

export interface NamedClipRef {
  /** Offset of the u64 clip uid in the record. */
  at: number;
  clip: bigint;
  /** State name ('' when no name follows the reference). */
  name: string;
}

function nameAfter(p: Uint8Array, from: number): string {
  const end = Math.min(p.length - 6, from + NAME_WINDOW);
  for (let q = from; q < end; q++) {
    if (p[q] !== 0xff || p[q + 1] !== 0xff || p[q + 2] !== 0xff || p[q + 3] !== 0xff || p[q + 5] !== 1)
      continue;
    const n = p[q + 4];
    if (n === 0 || q + 6 + n > p.length) continue;
    let s = '';
    let ok = true;
    for (let i = 0; i < n; i++) {
      const c = p[q + 6 + i];
      if (c < 0x20 || c > 0x7e) {
        ok = false;
        break;
      }
      s += String.fromCharCode(c);
    }
    if (ok) return s;
  }
  return '';
}

/**
 * Every `0A <u64>` clip reference in a graph record, in record order, with the state name that follows
 * it. `isClip(uid)` decides which u64 values are clips (forge kind 0x47B2697D).
 */
export function namedClipRefs(p: Uint8Array, isClip: (uid: bigint) => boolean): NamedClipRef[] {
  const d = new DataView(p.buffer, p.byteOffset, p.byteLength);
  const out: NamedClipRef[] = [];
  for (let o = 1; o + 8 <= p.length; o++) {
    if (p[o - 1] !== 0x0a) continue;
    const hi = d.getUint32(o + 4, true);
    if (hi > 0x00ffffff) continue;
    const v = d.getBigUint64(o, true);
    if (v === 0n || !isClip(v)) continue;
    out.push({ at: o, clip: v, name: nameAfter(p, o + 8) });
  }
  return out;
}

/** True when the record contains every one of `names` as an ASCII state name. */
export function hasStateNames(p: Uint8Array, names: readonly string[]): boolean {
  const text = Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString('latin1');
  return names.every((n) => text.includes(n));
}
