/**
 * Rappel (unit 127; docs/research/rec-format.md §2.6). OWNER: unit 127.
 *
 * The replay has no rappel flag. A pawn on a rope is told by its body quaternion, which is yaw-only
 * everywhere else: on the rope the game turns the pawn frame so that its forward (+Y) runs along the wall (up
 * in the seated stance, down in the Aussie / head-down stance) and its up (+Z) points out of the wall. The
 * game's rappel clips are authored in that frame (feet on the wall at z ≈ 0, hips ≈ 0.85 m out). A stance
 * change turns the frame 180° about the wall normal, so the up vector stays horizontal throughout.
 *
 * The rope's hook is an entity of its own (spawn template `0x5A23121FFD`, one per attacker, pooled at
 * z = −100 from the prep phase): it is placed on the edge above the attach point and slides along the edge
 * with the player. Hooks are matched to spans by position (the pawn root hangs in the hook's vertical plane).
 */
import { lowerIndex, type RappelSpan, type RappelStance } from '@r6/shared';
import { ENTITY_CLASS_SPAWN, type EntityUpdate } from '../../core/rawTransforms';

/** Rappel constants (the same on Y10S4, Y11S3 and Y11S4). */
export const RAPPEL = Object.freeze({
  /** Spawn template uid of the rope's hook entity (`0x5A23121FFD`), as u32 halves for a byte search. */
  hookTemplateLo: 0x23121ffd,
  hookTemplateHi: 0x5a,
  /** The body is on the rope while its up vector's z is below this (upright: 1, on the rope: ≈ 0). */
  tiltUpZ: 0.5,
  /** A stance change is taken when the body forward's z passes this, either way (seated +1, Aussie −1). */
  stanceFwdZ: 0.3,
});

export type RappelConstants = { readonly [K in keyof typeof RAPPEL]: number };

/** Up (+Z) and forward (+Y) of a body quaternion at `o`. */
function axes(q: ArrayLike<number>, o: number, up: number[], fwd: number[]): void {
  const x = q[o];
  const y = q[o + 1];
  const z = q[o + 2];
  const w = q[o + 3];
  up[0] = 2 * (x * z + w * y);
  up[1] = 2 * (y * z - w * x);
  up[2] = 1 - 2 * (x * x + y * y);
  fwd[0] = 2 * (x * y - w * z);
  fwd[1] = 1 - 2 * (x * x + z * z);
  fwd[2] = 2 * (y * z + w * x);
}

/**
 * Rappel spans from a body quaternion track (`t` ascending, 4 values per sample; samples hold until the next).
 * A span runs from the first tilted sample to the next upright one; its stance follows the body forward's
 * z, and its wall normal is the mean horizontal up vector while on the rope.
 */
export function rappelSpans(
  t: ArrayLike<number>,
  q: ArrayLike<number>,
  c: RappelConstants = RAPPEL,
): RappelSpan[] {
  const out: RappelSpan[] = [];
  const up = [0, 0, 1];
  const fwd = [0, 1, 0];
  let cur: RappelSpan | null = null;
  let stance: RappelStance = 'seated';
  let nx = 0;
  let ny = 0;
  const n = Math.min(t.length, Math.floor(q.length / 4));
  const close = (end?: number) => {
    if (!cur) return;
    const l = Math.hypot(nx, ny);
    if (l > 1e-6) cur.normal = [nx / l, ny / l, 0];
    if (end !== undefined) cur.end = end;
    out.push(cur);
    cur = null;
  };
  for (let i = 0; i < n; i++) {
    axes(q, 4 * i, up, fwd);
    if (!Number.isFinite(up[2])) continue;
    const tilted = up[2] < c.tiltUpZ;
    if (!tilted) {
      if (cur) close(t[i]);
      continue;
    }
    if (!cur) {
      stance = fwd[2] < 0 ? 'aussie' : 'seated';
      const h = Math.hypot(up[0], up[1]) || 1;
      cur = { start: t[i], stances: [{ t: t[i], stance }], normal: [up[0] / h, up[1] / h, 0] };
      nx = 0;
      ny = 0;
    } else if (stance === 'seated' && fwd[2] < -c.stanceFwdZ) {
      stance = 'aussie';
      cur.stances.push({ t: t[i], stance });
    } else if (stance === 'aussie' && fwd[2] > c.stanceFwdZ) {
      stance = 'seated';
      cur.stances.push({ t: t[i], stance });
    }
    // the wall normal from the fully tilted samples (the ramps in and out lean towards the old facing)
    if (Math.abs(up[2]) < 0.2) {
      nx += up[0];
      ny += up[1];
    }
  }
  close();
  return out;
}

/** Hook entity tracks collected from the entity channel (see `RappelHookScan.visit`). */
export interface HookTrack {
  entityId: string;
  t: number[];
  pos: number[];
}

/** Bytes of a spawn payload searched for the hook template (it sits near +58). */
const SPAWN_SEARCH = 160;
/** Pooled devices wait below this height (z = −100). */
const POOLED_Z = -50;

/** Collects the rope hooks' positions while the pawn decoder walks the entity channel. */
export class RappelHookScan {
  readonly hooks = new Map<string, HookTrack>();
  constructor(private readonly c: RappelConstants = RAPPEL) {}

  /** One entity update: a spawn holding the hook template starts a hook; a hook's position updates are kept. */
  visit(u: EntityUpdate): void {
    const b = u.payload;
    if (u.cls === ENTITY_CLASS_SPAWN) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const end = Math.min(b.length, SPAWN_SEARCH) - 8;
      for (let o = 6; o <= end; o++)
        if (
          dv.getUint32(o, true) === this.c.hookTemplateLo &&
          dv.getUint32(o + 4, true) === this.c.hookTemplateHi
        ) {
          if (!this.hooks.has(u.entityId))
            this.hooks.set(u.entityId, { entityId: u.entityId, t: [], pos: [] });
          return;
        }
      return;
    }
    const h = this.hooks.get(u.entityId);
    if (!h || (u.mask & 0x180) !== 0x180 || b.length < 22) return;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const x = dv.getFloat32(6, true);
    const y = dv.getFloat32(10, true);
    const z = dv.getFloat32(14, true);
    if (
      !(z > POOLED_Z) ||
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > 2000 ||
      Math.abs(y) > 2000
    )
      return;
    if (h.t.length && h.t[h.t.length - 1] === u.t) {
      h.pos.splice(h.pos.length - 3, 3, x, y, z);
      return;
    }
    h.t.push(u.t);
    h.pos.push(x, y, z);
  }
}

/** Horizontal distance (m) within which a hook belongs to a span: the pawn hangs in the hook's plane. */
export const HOOK_MATCH_M = 1.5;
/** Seconds around a span's start in which its hook is placed (or held from an earlier placement). */
const HOOK_WINDOW_S = 2;

function heldPos(t: ArrayLike<number>, pos: ArrayLike<number>, at: number): [number, number, number] | null {
  if (!t.length) return null;
  const i = Math.max(0, lowerIndex(t, at));
  return [pos[3 * i], pos[3 * i + 1], pos[3 * i + 2]];
}

/**
 * Give each span the hook placed for it: the hook with a sample within `HOOK_WINDOW_S` of the span's start
 * closest (horizontally) to the pawn on the rope, within `HOOK_MATCH_M`. The span keeps the hook's samples
 * from the one held at its start window to its end (+1 s).
 */
export function matchHooks(
  spans: RappelSpan[],
  t: ArrayLike<number>,
  pos: ArrayLike<number>,
  hooks: Iterable<HookTrack>,
): void {
  const list = [...hooks];
  for (const s of spans) {
    const from = s.start - HOOK_WINDOW_S;
    const to = s.start + HOOK_WINDOW_S;
    const p = heldPos(t, pos, s.start + 0.3);
    if (!p) continue;
    let best: HookTrack | undefined;
    let bestD = HOOK_MATCH_M;
    for (const h of list) {
      // from the sample held at `from` (the hook may have been placed earlier and not moved since)
      for (let k = Math.max(0, lowerIndex(h.t, from)); k < h.t.length; k++) {
        if (h.t[k] > to) break;
        const d = Math.hypot(h.pos[3 * k] - p[0], h.pos[3 * k + 1] - p[1]);
        if (d < bestD) {
          bestD = d;
          best = h;
        }
      }
    }
    if (!best) continue;
    const end = (s.end ?? Number.POSITIVE_INFINITY) + 1;
    const ht: number[] = [];
    const hp: number[] = [];
    for (let k = Math.max(0, lowerIndex(best.t, from)); k < best.t.length; k++) {
      if (best.t[k] > end) break;
      ht.push(best.t[k]);
      hp.push(best.pos[3 * k], best.pos[3 * k + 1], best.pos[3 * k + 2]);
    }
    if (ht.length) s.hook = { entityId: best.entityId, t: Float32Array.from(ht), pos: Float32Array.from(hp) };
  }
}
