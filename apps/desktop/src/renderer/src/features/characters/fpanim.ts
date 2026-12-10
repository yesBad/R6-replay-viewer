/**
 * First-person clips on the viewmodel (unit 54). The game's FP clips pose one combined skeleton
 * (`AnimLibrary.fp.skeleton`): the camera bone b_A9CEFD4A carries the FP weapon socket b_DF9A0D3A, the
 * arms hang off the body chain, and the right hand stays rigidly on the socket. Expressed relative to the
 * camera bone, a clip pose is the viewmodel pose: the view frame of unit 26 (origin at the eye, +Y
 * forward, +Z up) is the camera bone frame.
 *
 * Layers, every one a pure function of replay time (seek-exact):
 *   base       the weapon's hip pose (its set's Default_PlacementShoulder substitute) blended to the
 *              aimed pose (FP_Stand_Base substitute) by the replay ADS ramp (view zoom)
 *   additive   (relative to the clip's first key) the fire kick per shot (hip / ADS clip by the ADS
 *              ramp), the Normal_Nav sway cycle on the gait phase while moving, the idle breathing
 *              (unit 126, `fpRecoilFlags`: each round's kick cross-fades in from the one before; the sway
 *              and the idle fade out aimed)
 *   override   sprint (view speed ≥ the FP machine's Sprint_Start gate), reload (the weapon's full or
 *              tactical clip, its ammo-refill event key on the replay reload time), draw (weapon switch
 *              time), melee (knife clip, impact phase on the melee event), throw (gadget throw)
 * The aimed pose puts the sight line on the camera axis for the game's optic; a viewmodel whose sight
 * line sits elsewhere (procedural optic, iron sights) is shifted by the difference, scaled by the ramp.
 * Unit 56: with the weapon's aim point known, the shift puts that point on the axis sideways too (Blitz's
 * one-handed shield pistol aimed 4.6° left of centre with the vertical shift alone).
 */
import {
  ANIM_EVENT_AMMO,
  type AnimClipData,
  type AnimClipInfo,
  type AnimFpLibrary,
  type AnimMirrorTable,
  characterUrl,
  decodeAnimClip,
  FP_ANIM_FILE,
  type FpAnimAsset,
  type FpItemAnims,
  type FpItemRole,
  type FpWeaponAnims,
  type FpWeaponRole,
  type Quat,
  type RoundData,
  type TpItemRole,
  type TpWeaponRole,
  type Vec3,
} from '@r6/shared';
import { adsPolish } from './adsPolish';
import type { AnimLibraryStore, FetchBytes } from './anim';
import { clipCanonDeltas, clipSkeleton, qmulInto, qrotInto, sampleClipWorld } from './anim';
import {
  ADS_IDLE_KEEP,
  adsMotionScale,
  FIRE_XFADE,
  type FireLayer,
  fireLayers,
  fpRecoilFlags,
} from './fpRecoil';
import { clamp, type Delta, deltaApply, deltaBlend, qslerp, smoothstep, vlerp } from './math3';
import type { RigPose } from './rig';
import { B, type RigSkeleton } from './skeleton';
import type { ReloadSpan } from './timeline';

// ── per-hero weapon clips ──

const defaultFetch: FetchBytes = async (url) => {
  try {
    const r = await fetch(url);
    return r.ok ? await r.arrayBuffer() : null;
  } catch {
    return null;
  }
};

export interface FpClip {
  info: AnimClipInfo;
  data: AnimClipData;
}

export type FpWeaponClips = Partial<Record<FpWeaponRole, FpClip>> & {
  /** Unit 58: a held item's own throw clip (else the generic FP throw). */
  throw?: FpClip;
  /** Unit 58: a held item's deploy clip (played to its end at `FpFrame.deployFor` = 0). */
  deploy?: FpClip;
  /** Unit 58: a held item's unequip clip (played to its end at `FpFrame.unequipFor` = 0). */
  unequip?: FpClip;
  /** Unit 58: the base pose is a loop played at `FpFrame.baseT` (a held item's hold clip). */
  loopBase?: boolean;
  /** The set has no rifle bases (one-handed pistol): bases from its fire clips, no generic rifle sprint. */
  oneHanded?: boolean;
  /**
   * Unit 56: the hip base is the first frame of this clip instead of the set's own (its hip pair maps the
   * placeholder to itself, whose weapon socket sits behind the camera, yaw 180°).
   */
  hipFrom?: 'reload' | 'tactical';
};

/**
 * Unit 56: the FP machines' placeholder clip of each weapon role (forge `FP_WEAPON_ROLES`). A set pair
 * `placeholder → placeholder` substitutes nothing: the placeholder is a generic pose, not the weapon's.
 * One set of 340 does this for its hip (Noor's Commando 9, 0x6A128F4C → itself): the right hand sits at
 * the hip but the weapon socket is parked 0.22 m behind the eye, rotated 180°, so the weapon was drawn
 * behind the camera.
 */
export const FP_ROLE_PLACEHOLDER: Readonly<Record<FpWeaponRole, number>> = {
  hip: 0x6a128f4c,
  ads: 0x6c327547,
  reload: 0x5b946b93,
  tactical: 0x5b94678b,
  fireHip: 0x5b9464ce,
  fireAds: 0xbbe535ec,
  draw: 0x94a44ddb,
};

/** A role clip that is the role's own placeholder (no substitution). */
export function isPlaceholder(role: FpWeaponRole, info: Pick<AnimClipInfo, 'uid'>): boolean {
  return Number(info.uid) === FP_ROLE_PLACEHOLDER[role];
}

interface HeroEntry {
  state: 'loading' | 'ready' | 'missing';
  asset?: FpAnimAsset;
  bin?: Uint8Array;
  clips: Map<number, FpClip | null>;
  tried: number;
}

/** Unit 58: a held item of a hero (fpanim.json `items`) with its decoded clips. */
export interface FpItemClips {
  item: FpItemAnims;
  clips: Partial<Record<FpItemRole, FpClip>>;
  /** Unit 61: the item's third-person clips (fpanim version 4). */
  clips3p: Partial<Record<TpItemRole, FpClip>>;
}

/** `characters/<hero>/fpanim.json` per hero (missing files are retried every `retryMs`). */
export class FpAnimStore {
  private readonly heroes = new Map<string, HeroEntry>();

  constructor(
    private readonly fetchBytes: FetchBytes = defaultFetch,
    private readonly retryMs = 20_000,
  ) {}

  /** Use an in-memory asset (tests). */
  static from(hero: string, asset: FpAnimAsset, bin: Uint8Array): FpAnimStore {
    const s = new FpAnimStore(async () => null);
    s.heroes.set(hero, { state: 'ready', asset, bin, clips: new Map(), tried: 0 });
    return s;
  }

  state(hero: string): HeroEntry['state'] | 'idle' {
    return this.heroes.get(hero)?.state ?? 'idle';
  }

  /** Start loading a hero's file (never throws). */
  poll(hero: string, now = Date.now()): void {
    const e = this.heroes.get(hero);
    if (e && (e.state !== 'missing' || now - e.tried < this.retryMs)) return;
    const entry: HeroEntry = { state: 'loading', clips: new Map(), tried: now };
    this.heroes.set(hero, entry);
    void this.load(hero, entry);
  }

  private async load(hero: string, e: HeroEntry): Promise<void> {
    try {
      const m = await this.fetchBytes(characterUrl(hero, FP_ANIM_FILE));
      const a = m ? (JSON.parse(new TextDecoder().decode(m)) as FpAnimAsset) : null;
      const ok = a?.format === 'r6-fpanim' && Array.isArray(a.clips) && Array.isArray(a.weapons);
      const bin = ok ? await this.fetchBytes(characterUrl(hero, a.bin)) : null;
      if (!ok || !bin) {
        e.state = 'missing';
        return;
      }
      e.asset = a;
      e.bin = new Uint8Array(bin);
      e.state = 'ready';
    } catch {
      e.state = 'missing';
    }
  }

  private clip(e: HeroEntry, index: number | undefined): FpClip | undefined {
    if (index === undefined || !e.asset || !e.bin) return undefined;
    let c = e.clips.get(index);
    if (c === undefined) {
      const info = e.asset.clips[index];
      const data =
        info && info.offset >= 0 && info.offset + info.length <= e.bin.length
          ? decodeAnimClip(e.bin.subarray(info.offset, info.offset + info.length))
          : undefined;
      c = info && data ? { info, data } : null;
      e.clips.set(index, c);
    }
    return c ?? undefined;
  }

  /** Unit 83: a clip of the hero's file by index (undefined until loaded or out of range). */
  clipAt(hero: string, index: number): FpClip | undefined {
    const e = this.heroes.get(hero);
    return e?.state === 'ready' ? this.clip(e, index) : undefined;
  }

  /** Unit 58: the first held item that `match` accepts, with its clips (undefined until loaded). */
  item(hero: string, match: (it: FpItemAnims) => boolean): FpItemClips | undefined {
    const e = this.heroes.get(hero);
    if (e?.state !== 'ready' || !e.asset) return undefined;
    const it = e.asset.items?.find(match);
    if (!it) return undefined;
    const clips: FpItemClips['clips'] = {};
    for (const [role, index] of Object.entries(it.clips) as [FpItemRole, number][]) {
      const c = this.clip(e, index);
      if (c) clips[role] = c;
    }
    const clips3p: FpItemClips['clips3p'] = {};
    for (const [role, index] of Object.entries(it.clips3p ?? {}) as [TpItemRole, number][]) {
      const c = this.clip(e, index);
      if (c) clips3p[role] = c;
    }
    return { item: it, clips, clips3p };
  }

  /** Unit 83b: every held item that `match` accepts (empty until loaded). */
  items(hero: string, match: (it: FpItemAnims) => boolean): FpItemAnims[] {
    const e = this.heroes.get(hero);
    return e?.state === 'ready' ? (e.asset?.items ?? []).filter(match) : [];
  }

  private weaponEntry(e: HeroEntry | undefined, itemUid?: string, slot?: number): FpWeaponAnims | undefined {
    if (e?.state !== 'ready' || !e.asset) return undefined;
    return (
      (itemUid ? e.asset.weapons.find((x) => x.itemUid === itemUid) : undefined) ??
      (slot !== undefined ? e.asset.weapons.find((x) => x.slot === slot) : undefined)
    );
  }

  /** Unit 64: the held weapon's third-person clips (fpanim version 5); undefined until loaded or absent. */
  weapon3p(hero: string, itemUid?: string, slot?: number): Partial<Record<TpWeaponRole, FpClip>> | undefined {
    const e = this.heroes.get(hero);
    const w = this.weaponEntry(e, itemUid, slot);
    if (!e || !w?.clips3p) return undefined;
    const out: Partial<Record<TpWeaponRole, FpClip>> = {};
    for (const [role, index] of Object.entries(w.clips3p) as [TpWeaponRole, number][]) {
      const c = this.clip(e, index);
      if (c) out[role] = c;
    }
    return out.ready ? out : undefined;
  }

  /** Unit 64: the hero file's bone mirror table (fpanim version 5). */
  mirror(hero: string): AnimMirrorTable | undefined {
    const e = this.heroes.get(hero);
    return e?.state === 'ready' ? e.asset?.mirror : undefined;
  }

  /** The held weapon's clips (by item uid, else slot); undefined until loaded or without a set. */
  weapon(hero: string, itemUid?: string, slot?: number): FpWeaponClips | undefined {
    const e = this.heroes.get(hero);
    const w = this.weaponEntry(e, itemUid, slot);
    if (!e || !w) return undefined;
    const out: FpWeaponClips = {};
    let selfHip = false;
    for (const [role, index] of Object.entries(w.clips) as [FpWeaponRole, number][]) {
      const c = this.clip(e, index);
      if (!c) continue;
      if (adsPolish.hipFallback && isPlaceholder(role, c.info)) {
        if (role === 'hip') selfHip = true;
        continue;
      }
      out[role] = c;
    }
    // Unit 56: a hip pair that substitutes nothing. Every set's full and tactical reloads start on its hip
    // base (R4-C 0 mm, 556xi 0 mm, MPX 9 mm, Commando 9's second set 0 mm), so their first frame is the hip.
    if (selfHip && out.ads) {
      const from = out.reload ? 'reload' : out.tactical ? 'tactical' : undefined;
      if (from) {
        out.hip = out[from];
        out.hipFrom = from;
      }
    }
    // One-handed (shield-capable) pistol sets replace other placeholders than the rifle bases; their own
    // fire clips start at the base pose (0x1F43F103 frame 0 = the 0x6D763671 replacement to 1 mm), and
    // solveFp samples the bases at t = 0 and the kicks relative to frame 0.
    if (!out.hip || !out.ads) {
      out.oneHanded = true;
      out.hip ??= out.fireHip;
      out.ads ??= out.fireAds;
    }
    return out.hip && out.ads ? out : undefined;
  }
}

export const fpAnims = new FpAnimStore();

// ── FP skeleton ──

export interface FpRig {
  n: number;
  hash: Uint32Array;
  parent: Int16Array;
  /** Bind-local transforms (parent frame). */
  bindQ: Float64Array;
  bindT: Float64Array;
  index: Map<number, number>;
  camera: number;
  weapon: number;
  weapon3p: number;
  bindings: WeakMap<AnimClipData, { rot: Int16Array; pos: Int16Array }>;
}

const rigCache = new WeakMap<AnimFpLibrary, FpRig | null>();

/** The FP rig of a library (null when the skeleton lacks the camera / weapon bones or is malformed). */
export function fpRig(fp: AnimFpLibrary): FpRig | null {
  let r = rigCache.get(fp);
  if (r !== undefined) return r;
  r = null;
  const s = fp.skeleton;
  const n = s.hash.length;
  if (n && s.parent.length === n && s.t.length === 3 * n && s.q.length === 4 * n) {
    const index = new Map<number, number>();
    s.hash.forEach((h, i) => {
      if (!index.has(h >>> 0)) index.set(h >>> 0, i);
    });
    const parent = Int16Array.from(s.parent, (p, i) => (p >= 0 && p < i ? p : -1));
    const camera = index.get(fp.bones.camera >>> 0) ?? -1;
    const weapon = index.get(fp.bones.weapon >>> 0) ?? -1;
    const weapon3p = index.get(fp.bones.weapon3p >>> 0) ?? -1;
    if (camera >= 0 && weapon >= 0)
      r = {
        n,
        hash: Uint32Array.from(s.hash, (h) => h >>> 0),
        parent,
        bindQ: Float64Array.from(s.q),
        bindT: Float64Array.from(s.t),
        index,
        camera,
        weapon,
        weapon3p,
        bindings: new WeakMap(),
      };
  }
  rigCache.set(fp, r);
  return r;
}

function binding(rig: FpRig, clip: AnimClipData) {
  let b = rig.bindings.get(clip);
  if (!b) {
    const rot = new Int16Array(rig.n).fill(-1);
    const pos = new Int16Array(rig.n).fill(-1);
    clip.tracks.forEach((t, ti) => {
      const i = rig.index.get(t.bone >>> 0);
      if (i === undefined) return;
      if (t.kind === 'rot') rot[i] = ti;
      else if (t.kind === 'pos') pos[i] = ti;
    });
    b = { rot, pos };
    rig.bindings.set(clip, b);
  }
  return b;
}

// ── local pose ops ──

export interface FpLocal {
  q: Float64Array;
  t: Float64Array;
}

export const newLocal = (n: number): FpLocal => ({ q: new Float64Array(4 * n), t: new Float64Array(3 * n) });

function locate(times: Float32Array, t: number): [number, number, number] {
  const n = times.length;
  if (n === 1 || t <= times[0]) return [0, 0, 0];
  if (t >= times[n - 1]) return [n - 1, n - 1, 0];
  let lo = 0;
  let hi = n - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid;
  }
  const a = times[lo];
  const b = times[hi];
  return [lo, hi, b > a ? (t - a) / (b - a) : 0];
}

function rotAt(o: Float64Array, oi: number, v: Float32Array, times: Float32Array, t: number) {
  const [i, j, u] = locate(times, t);
  let bx = v[4 * j];
  let by = v[4 * j + 1];
  let bz = v[4 * j + 2];
  let bw = v[4 * j + 3];
  const ax = v[4 * i];
  const ay = v[4 * i + 1];
  const az = v[4 * i + 2];
  const aw = v[4 * i + 3];
  if (ax * bx + ay * by + az * bz + aw * bw < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  const x = ax + (bx - ax) * u;
  const y = ay + (by - ay) * u;
  const z = az + (bz - az) * u;
  const w = aw + (bw - aw) * u;
  const l = Math.hypot(x, y, z, w) || 1;
  o[oi] = x / l;
  o[oi + 1] = y / l;
  o[oi + 2] = z / l;
  o[oi + 3] = w / l;
}

function posAt(o: Float64Array, oi: number, v: Float32Array, times: Float32Array, t: number) {
  const [i, j, u] = locate(times, t);
  for (let c = 0; c < 3; c++) o[oi + c] = v[3 * i + c] + (v[3 * j + c] - v[3 * i + c]) * u;
}

export function bindLocal(rig: FpRig, out: FpLocal): FpLocal {
  out.q.set(rig.bindQ);
  out.t.set(rig.bindT);
  return out;
}

/** `out` = clip at time t where it has tracks, else `base` (out may alias base). */
export function sampleLocal(rig: FpRig, clip: AnimClipData, t: number, base: FpLocal, out: FpLocal): FpLocal {
  const b = binding(rig, clip);
  if (out !== base) {
    out.q.set(base.q);
    out.t.set(base.t);
  }
  for (let i = 0; i < rig.n; i++) {
    const rt = b.rot[i];
    if (rt >= 0) rotAt(out.q, 4 * i, clip.tracks[rt].values, clip.tracks[rt].times, t);
    const pt = b.pos[i];
    if (pt >= 0) posAt(out.t, 3 * i, clip.tracks[pt].values, clip.tracks[pt].times, t);
  }
  return out;
}

/** out = lerp(a, b, w) per bone (normalised quaternion lerp, shortest arc); out may alias a. */
export function blendLocal(a: FpLocal, b: FpLocal, w: number, out: FpLocal): FpLocal {
  const n = a.t.length / 3;
  if (w <= 0) {
    if (out !== a) {
      out.q.set(a.q);
      out.t.set(a.t);
    }
    return out;
  }
  for (let i = 0; i < n; i++) {
    const k = 4 * i;
    const s =
      a.q[k] * b.q[k] + a.q[k + 1] * b.q[k + 1] + a.q[k + 2] * b.q[k + 2] + a.q[k + 3] * b.q[k + 3] < 0
        ? -1
        : 1;
    let l = 0;
    for (let c = 0; c < 4; c++) {
      const v = a.q[k + c] + (s * b.q[k + c] - a.q[k + c]) * w;
      out.q[k + c] = v;
      l += v * v;
    }
    l = Math.sqrt(l) || 1;
    for (let c = 0; c < 4; c++) out.q[k + c] /= l;
    for (let c = 0; c < 3; c++) out.t[3 * i + c] = a.t[3 * i + c] + (b.t[3 * i + c] - a.t[3 * i + c]) * w;
  }
  return out;
}

const tq0 = new Float64Array(4);
const tq1 = new Float64Array(4);
const tp0 = new Float64Array(3);
const tp1 = new Float64Array(3);

/**
 * Additive layer: for every bone the clip animates, out.q = out.q · slerp(1, ref⁻¹ · q(t), w) and
 * out.t += w (t(t) − t(ref)), the reference being the clip at `ref` seconds (its first key).
 */
export function addLocal(rig: FpRig, clip: AnimClipData, t: number, ref: number, w: number, out: FpLocal) {
  if (w <= 0) return;
  const b = binding(rig, clip);
  for (let i = 0; i < rig.n; i++) {
    const rt = b.rot[i];
    if (rt >= 0) {
      const tr = clip.tracks[rt];
      rotAt(tq0, 0, tr.values, tr.times, ref);
      rotAt(tq1, 0, tr.values, tr.times, t);
      // d = ref⁻¹ · q
      const ax = -tq0[0];
      const ay = -tq0[1];
      const az = -tq0[2];
      const aw = tq0[3];
      const bx = tq1[0];
      const by = tq1[1];
      const bz = tq1[2];
      const bw = tq1[3];
      let dx = aw * bx + ax * bw + ay * bz - az * by;
      let dy = aw * by - ax * bz + ay * bw + az * bx;
      let dz = aw * bz + ax * by - ay * bx + az * bw;
      let dw = aw * bw - ax * bx - ay * by - az * bz;
      if (dw < 0) {
        dx = -dx;
        dy = -dy;
        dz = -dz;
        dw = -dw;
      }
      dx *= w;
      dy *= w;
      dz *= w;
      dw = 1 + (dw - 1) * w;
      const l = Math.hypot(dx, dy, dz, dw) || 1;
      dx /= l;
      dy /= l;
      dz /= l;
      dw /= l;
      const k = 4 * i;
      const qx = out.q[k];
      const qy = out.q[k + 1];
      const qz = out.q[k + 2];
      const qw = out.q[k + 3];
      out.q[k] = qw * dx + qx * dw + qy * dz - qz * dy;
      out.q[k + 1] = qw * dy - qx * dz + qy * dw + qz * dx;
      out.q[k + 2] = qw * dz + qx * dy - qy * dx + qz * dw;
      out.q[k + 3] = qw * dw - qx * dx - qy * dy - qz * dz;
    }
    const pt = b.pos[i];
    if (pt >= 0) {
      const tr = clip.tracks[pt];
      posAt(tp0, 0, tr.values, tr.times, ref);
      posAt(tp1, 0, tr.values, tr.times, t);
      for (let c = 0; c < 3; c++) out.t[3 * i + c] += w * (tp1[c] - tp0[c]);
    }
  }
}

export interface FpWorld {
  q: Float64Array;
  p: Float64Array;
}

const fkTmp = new Float64Array(3);

/** Forward kinematics of a local pose (root frame). */
export function fkLocal(rig: FpRig, l: FpLocal, out: FpWorld): FpWorld {
  for (let i = 0; i < rig.n; i++) {
    const p = rig.parent[i];
    const k = 4 * i;
    if (p < 0) {
      out.q.set(l.q.subarray(k, k + 4), k);
      out.p.set(l.t.subarray(3 * i, 3 * i + 3), 3 * i);
      continue;
    }
    const pk = 4 * p;
    const ax = out.q[pk];
    const ay = out.q[pk + 1];
    const az = out.q[pk + 2];
    const aw = out.q[pk + 3];
    const bx = l.q[k];
    const by = l.q[k + 1];
    const bz = l.q[k + 2];
    const bw = l.q[k + 3];
    out.q[k] = aw * bx + ax * bw + ay * bz - az * by;
    out.q[k + 1] = aw * by - ax * bz + ay * bw + az * bx;
    out.q[k + 2] = aw * bz + ax * by - ay * bx + az * bw;
    out.q[k + 3] = aw * bw - ax * bx - ay * by - az * bz;
    rotate(fkTmp, ax, ay, az, aw, l.t[3 * i], l.t[3 * i + 1], l.t[3 * i + 2]);
    for (let c = 0; c < 3; c++) out.p[3 * i + c] = out.p[3 * p + c] + fkTmp[c];
  }
  return out;
}

function rotate(
  o: Float64Array,
  x: number,
  y: number,
  z: number,
  w: number,
  vx: number,
  vy: number,
  vz: number,
) {
  const tx = 2 * (y * vz - z * vy);
  const ty = 2 * (z * vx - x * vz);
  const tz = 2 * (x * vy - y * vx);
  o[0] = vx + w * tx + (y * tz - z * ty);
  o[1] = vy + w * ty + (z * tx - x * tz);
  o[2] = vz + w * tz + (x * ty - y * tx);
}

/** In place: every bone relative to bone `c` (q ← qc⁻¹ q, p ← qc⁻¹ (p − pc)), then shifted by `shift`. */
export function relativeTo(w: FpWorld, c: number, shift: Readonly<Vec3> = [0, 0, 0]): FpWorld {
  const n = w.p.length / 3;
  const cx = -w.q[4 * c];
  const cy = -w.q[4 * c + 1];
  const cz = -w.q[4 * c + 2];
  const cw = w.q[4 * c + 3];
  const px = w.p[3 * c];
  const py = w.p[3 * c + 1];
  const pz = w.p[3 * c + 2];
  for (let i = 0; i < n; i++) {
    const k = 4 * i;
    const bx = w.q[k];
    const by = w.q[k + 1];
    const bz = w.q[k + 2];
    const bw = w.q[k + 3];
    w.q[k] = cw * bx + cx * bw + cy * bz - cz * by;
    w.q[k + 1] = cw * by - cx * bz + cy * bw + cz * bx;
    w.q[k + 2] = cw * bz + cx * by - cy * bx + cz * bw;
    w.q[k + 3] = cw * bw - cx * bx - cy * by - cz * bz;
    rotate(fkTmp, cx, cy, cz, cw, w.p[3 * i] - px, w.p[3 * i + 1] - py, w.p[3 * i + 2] - pz);
    w.p[3 * i] = fkTmp[0] + shift[0];
    w.p[3 * i + 1] = fkTmp[1] + shift[1];
    w.p[3 * i + 2] = fkTmp[2] + shift[2];
  }
  return w;
}

// ── replay → layers ──

/** Time (s) of a clip's last ammo-refill event key (reloads), else undefined. */
export function ammoEvent(info: AnimClipInfo): number | undefined {
  const ev = info.events?.filter((e) => e.id === ANIM_EVENT_AMMO);
  return ev?.length ? ev[ev.length - 1].t : undefined;
}

/**
 * Override weight at clip time u: short blends in / out. (Curve 0xFFFFFF0C, the melee clips' fade, is a
 * constant 1.0 or 0.571 in the reload clips, so it is not read as a fade here.)
 */
export function overrideWeight(c: AnimClipData, u: number, blendIn = 0.12, blendOut = 0.18): number {
  if (u < 0 || u > c.duration) return 0;
  return clamp((blendIn > 0 ? smoothstep(0, blendIn, u) : 1) * smoothstep(0, blendOut, c.duration - u), 0, 1);
}

/** Sprint state at t from the view speed: seconds since the sprint began (−1 = not sprinting) and weight. */
export function sprintAt(
  round: RoundData,
  player: number,
  t: number,
  gate: number,
): { time: number; weight: number } {
  const v = round.tracks[player]?.view;
  if (!v?.t.length || !(gate > 0)) return { time: -1, weight: 0 };
  // last sample ≤ t
  let lo = 0;
  let hi = v.t.length - 1;
  if (t < v.t[0]) return { time: -1, weight: 0 };
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (v.t[mid] <= t) lo = mid;
    else hi = mid;
  }
  const i0 = v.t[hi] <= t ? hi : lo;
  const fast = (i: number) => v.speed[i] >= gate;
  const GAP = 0.3;
  const LOOK = 12;
  // walk back over the current sprint (gaps under GAP s below the gate do not end it)
  const scan = (from: number): number => {
    let start = v.t[from];
    let lastFast = v.t[from];
    for (let i = from; i >= 0 && t - v.t[i] < LOOK; i--) {
      if (fast(i)) {
        start = v.t[i];
        lastFast = v.t[i];
      } else if (lastFast - v.t[i] > GAP) break;
    }
    return start;
  };
  const OUT = 0.3;
  // last fast sample ≤ t (at most GAP + OUT back)
  let j = i0;
  while (j >= 0 && !fast(j) && t - v.t[j] < GAP + OUT) j--;
  if (j < 0 || !fast(j)) return { time: -1, weight: 0 };
  const start = scan(j);
  const on = { time: t - start, weight: smoothstep(0, 0.25, t - start) };
  if (j === i0 || j + 1 >= v.t.length) return on;
  // a dip shorter than GAP (the replay is known ahead) does not end the sprint
  const gap = v.t[j + 1];
  let k = i0 + 1;
  while (k < v.t.length && !fast(k) && v.t[k] - gap <= GAP) k++;
  if (k < v.t.length && fast(k) && v.t[k] - gap <= GAP) return on;
  // blend out after the sprint ended
  const since = t - gap;
  return since < OUT ? { time: gap - start, weight: 1 - smoothstep(0, OUT, since) } : { time: -1, weight: 0 };
}

/**
 * Sprint clip time for a sprint `time` seconds old: once through, then from its last phase start (marker
 * 0xFFFFFFD0; at least 0.5 s before the end) to the end, looped. Generic sprint 0x59213952D5: phases at
 * 0, 7.63 and 9.8 s of 9.8 s → 7.63–9.8 s loops. Whether the game loops that segment is a guess.
 */
export function sprintClipTime(info: AnimClipInfo, duration: number, time: number): number {
  if (time <= duration) return Math.max(0, time);
  let loop = 0;
  for (const p of info.phases) if (p > 0 && p < duration - 0.5) loop = p;
  return loop + ((time - duration) % (duration - loop));
}

/** Most recent span whose clip window (ammo event on span.t) contains t. */
export function reloadClipAt(
  spans: readonly (ReloadSpan & { tactical?: boolean })[],
  t: number,
  clipFor: (tactical: boolean) => FpClip | undefined,
): { clip: FpClip; u: number } | null {
  for (let i = spans.length - 1; i >= 0; i--) {
    const s = spans[i];
    if (s.t + 4 < t) break;
    const c = clipFor(!!s.tactical);
    if (!c) continue;
    const ev = ammoEvent(c.info) ?? c.data.duration - 0.4;
    const u = t - (s.t - ev);
    if (u >= 0 && u <= c.data.duration) return { clip: c, u };
  }
  return null;
}

export interface FpFrame {
  t: number;
  /** Replay ADS ramp 0..1. */
  ads: number;
  speed: number;
  /** Procedural gait phase (rad; one stride = 2π, two steps). */
  gait: number;
  sprint: { time: number; weight: number };
  shots?: ArrayLike<number>;
  reloads?: readonly (ReloadSpan & { tactical?: boolean })[];
  /** Seconds since the last weapon switch (undefined: none recent). */
  drawFor?: number;
  melee?: { clip: AnimClipData; t: number } | null;
  /** Seconds relative to the last gadget throw release (u ≥ −lead). */
  throwFor?: number;
  /** Unit 58: seconds relative to a gadget deploy event (the deploy clip ends at 0). */
  deployFor?: number;
  /** Unit 58: seconds relative to the switch away from a held item (the unequip clip ends at 0). */
  unequipFor?: number;
  /** Unit 58: time into a looping base clip (`FpWeaponClips.loopBase`). */
  baseT?: number;
  /** Sight-line height above the weapon origin of the viewmodel's weapon. */
  sightHeight: number;
  /** Unit 56: the draw yields to the ADS ramp (default true; false = unit 54's full-weight draw). */
  drawYield?: boolean;
  /**
   * Unit 56: the held weapon's aim point (holder frame: the sight's aim node or the pistol's iron sight).
   * Aimed, it is put on the view axis sideways and vertically; without it only `sightHeight` is used.
   */
  aim?: Vec3;
  /** Unit 56: holder-frame Y of the sight's rear lens (aimed, kept at least `EYE_RELIEF_MIN` ahead). */
  eyepiece?: number;
  /**
   * Unit 56: the least eye distance the renderer draws (the camera near plane over the viewmodel's depth
   * compression, `Viewmodel.nearClear`). Aimed, the rear lens is kept at least this far ahead as well.
   */
  nearClear?: number;
  /** Unit 126: fire cross-fade, aimed nav / idle fade, reload yield (undefined: `fpRecoilFlags.on`). */
  recoil?: boolean;
}

/** Unit 126: scratch fire layers of `solveFp`. */
const fireTmp: FireLayer[] = [];

export interface FpPose {
  /** Every FP bone relative to the camera bone (view frame), 4 / 3 floats per bone. */
  world: FpWorld;
  weapon: { q: Quat; p: Vec3 };
  /** Layer weights (stats / tests). */
  layers: Record<string, number>;
  /** Unit 56: the view-frame shift applied (`aimShift`; diagnostics). */
  shift?: Vec3;
}

/** Unit 58: `t` wrapped into [0, duration). */
export function loopTime(t: number, duration: number): number {
  return duration > 0 ? ((t % duration) + duration) % duration : 0;
}

/** Throw clip lead: seconds from the clip start to the release (no release key in the clip: a guess). */
export const THROW_LEAD = 0.35;

interface Scratch {
  n: number;
  a: FpLocal;
  b: FpLocal;
  c: FpLocal;
  w: FpWorld;
}
let scratch: Scratch | null = null;
const scratchFor = (n: number): Scratch => {
  if (!scratch || scratch.n !== n)
    scratch = {
      n,
      a: newLocal(n),
      b: newLocal(n),
      c: newLocal(n),
      w: { q: new Float64Array(4 * n), p: new Float64Array(3 * n) },
    };
  return scratch;
};

type AimedPose = { p: Vec3; q: Quat; drop: number };
/** Cache key for unit 54's measurement over the bind pose. */
const BIND_BASE = {} as AnimClipData;
const sightCache = new WeakMap<AnimClipData, WeakMap<AnimClipData, AimedPose>>();

/**
 * Aimed-pose weapon bone in the camera frame for the weapon's ADS clip (cached): `drop` = −p.z. Unit 56:
 * measured over the hip base, as `solveFp` blends it (bones the ADS clip has no track for keep the hip's
 * values). Unit 54 measured it over the bind pose (`hip` undefined, the A/B "before"): where an ADS clip
 * leaves bones of the camera → weapon chain to its base, the aimed weapon then sat off the measured
 * place (Denari's secondary, Villa R06: the aim point 157 px right of centre with the shift said 0).
 */
function aimedPose(rig: FpRig, ads: AnimClipData, hip?: AnimClipData): AimedPose {
  let byBase = sightCache.get(ads);
  if (!byBase) {
    byBase = new WeakMap();
    sightCache.set(ads, byBase);
  }
  let d = byBase.get(hip ?? BIND_BASE);
  if (d === undefined) {
    const s = scratchFor(rig.n);
    bindLocal(rig, s.a);
    if (hip) sampleLocal(rig, hip, 0, s.a, s.a);
    sampleLocal(rig, ads, 0, s.a, s.a);
    relativeTo(fkLocal(rig, s.a, s.w), rig.camera);
    const k = rig.weapon;
    const p: Vec3 = [s.w.p[3 * k], s.w.p[3 * k + 1], s.w.p[3 * k + 2]];
    const q: Quat = [s.w.q[4 * k], s.w.q[4 * k + 1], s.w.q[4 * k + 2], s.w.q[4 * k + 3]];
    d = { p, q, drop: -p[2] };
    byBase.set(hip ?? BIND_BASE, d);
  }
  return d;
}

const aimTmp = new Float64Array(3);

/**
 * Unit 56: the least distance (m) from the eye to an aimed sight's rear lens. With the game's ADS clips
 * the Outback R02 / Villa R06 sights sit 0.10–0.31 m ahead (Ela's holo 0.10, Thatcher's 2.5x 0.31); a
 * rail optic mounted far back (Maestro's ALDA, Outback R02) came to 0.02 m, the eye inside the sight. The
 * game's per-sight eye relief is not in the data, so only such cases are moved. The renderer's near plane
 * sets a larger floor aimed (`FpFrame.nearClear`, 0.129 m at 1x).
 */
export const EYE_RELIEF_MIN = 0.06;

/**
 * Unit 56: the view-frame shift that puts the aim point on the view axis in the aimed pose (x and z) and
 * keeps the rear lens at least `reliefMin` ahead (y), scaled by the ADS ramp. Without an aim point:
 * the vertical sight-height difference only (unit 54).
 */
export function aimShift(
  aimed: { p: Readonly<Vec3>; q: Readonly<Quat>; drop: number },
  ads: number,
  sightHeight: number,
  aim?: Readonly<Vec3>,
  eyepiece?: number,
  reliefMin = EYE_RELIEF_MIN,
): Vec3 {
  if (!aim || !adsPolish.aimCentre) return [0, 0, ads * (aimed.drop - sightHeight)];
  qrotInto(aimTmp, 0, aimed.q, 0, aim[0], aim[1], aim[2]);
  const x = -ads * (aimed.p[0] + aimTmp[0]);
  const z = -ads * (aimed.p[2] + aimTmp[2]);
  let y = 0;
  if (eyepiece !== undefined) {
    qrotInto(aimTmp, 0, aimed.q, 0, aim[0], eyepiece, aim[2]);
    y = ads * Math.max(0, reliefMin - (aimed.p[1] + aimTmp[1]));
  }
  return [x, y, z];
}

/**
 * The viewmodel pose from the game's FP clips. `w` holds the held weapon's clips (hip and aimed base
 * poses are required); `lib` the generic FP clips. The returned pose aliases module scratch (valid until
 * the next call).
 */
export function solveFp(
  rig: FpRig,
  lib: AnimFpLibrary,
  store: AnimLibraryStore,
  w: FpWeaponClips,
  f: FpFrame,
): FpPose {
  // aimed pose first: its one-off measurement uses the scratch buffers
  const aimed = aimedPose(rig, w.ads!.data, adsPolish.aimCentre ? w.hip!.data : undefined);
  const s = scratchFor(rig.n);
  const L = s.a;
  const tmp = s.b;
  const layers: Record<string, number> = {};
  const generic = (k: keyof AnimFpLibrary['clips']) => {
    const i = lib.clips[k];
    return i !== undefined ? store.clip(i) : undefined;
  };
  // base: hip ↔ aimed
  bindLocal(rig, L);
  const bu = w.loopBase && f.baseT !== undefined ? loopTime(f.baseT, w.hip!.data.duration) : 0;
  sampleLocal(rig, w.hip!.data, bu, L, L);
  const ads = clamp(f.ads, 0, 1);
  if (ads > 0) {
    sampleLocal(rig, w.ads!.data, 0, L, tmp);
    blendLocal(L, tmp, ads, L);
  }
  layers.ads = ads;

  // unit 126: the aimed hold (fire cross-fade, nav / idle fade aimed, reload yielding to the aimed pose)
  const recoil = f.recoil ?? fpRecoilFlags.on;
  // overrides
  let over = 0;
  const override = (name: string, clip: AnimClipData | undefined, u: number, weight: number) => {
    if (!clip || weight <= 0) return;
    sampleLocal(rig, clip, u, L, tmp);
    blendLocal(L, tmp, weight, L);
    layers[name] = weight;
    over = Math.max(over, weight);
  };
  // the generic sprint is a two-handed rifle carry; one-handed sets substitute other machines' clips
  const sprintClip = w.oneHanded ? undefined : generic('sprint');
  if (sprintClip && f.sprint.time >= 0 && f.sprint.weight > 0) {
    const info = store.lib?.clips[lib.clips.sprint!];
    const u = info
      ? sprintClipTime(info, sprintClip.duration, f.sprint.time)
      : f.sprint.time % sprintClip.duration;
    override('sprint', sprintClip, u, f.sprint.weight * (1 - ads));
  }
  if (f.reloads?.length) {
    const r = reloadClipAt(f.reloads, f.t, (tac) => {
      const own = tac ? (w.tactical ?? w.reload) : (w.reload ?? w.tactical);
      if (own) return own;
      const gi = tac ? (lib.clips.tactical ?? lib.clips.reload) : (lib.clips.reload ?? lib.clips.tactical);
      const data = gi !== undefined ? store.clip(gi) : undefined;
      const info = gi !== undefined ? store.lib?.clips[gi] : undefined;
      return data && info ? { info, data } : undefined;
    });
    // unit 126: the replay still zooms while a reload clip would have started (Chalet R04, player 7: the
    // F2's tactical clip from 165.70 s, zoom 0.42 until 166.39 s), and the game does not reload aimed, so
    // the reload yields to the aimed pose by the ADS ramp, like the draw (unit 54: the sight left the
    // crosshair by 16°)
    if (r)
      override(
        'reload',
        r.clip.data,
        r.u,
        overrideWeight(r.clip.data, r.u, 0.15, 0.2) * (recoil ? 1 - ads : 1),
      );
  }
  // unit 56: the draw yields to the aimed pose. The replay zooms in while a draw clip would still run
  // (Ash, Outback R02: switch 46.02 s, zoom 0.98 → 0.42 over 46.23–46.75 s, while the generic fp_draw the
  // R4-C set falls back to runs 1.13 s, to 47.15 s), and the game zooms only once it aims, so the aimed
  // base wins by the ADS ramp, like the sprint.
  const draw = w.draw?.data ?? generic('draw');
  if (draw && f.drawFor !== undefined && f.drawFor >= 0 && f.drawFor <= draw.duration)
    override(
      'draw',
      draw,
      f.drawFor,
      overrideWeight(draw, f.drawFor, 0, 0.2) * (f.drawYield === false ? 1 : 1 - ads),
    );
  const thr = w.throw?.data ?? generic('throw');
  if (thr && f.throwFor !== undefined) {
    const u = f.throwFor + THROW_LEAD;
    override('throw', thr, u, overrideWeight(thr, u, 0.1, 0.15));
  }
  // unit 58: a held item's deploy and unequip clips end at their replay events
  for (const [name, clip, rel] of [
    ['deploy', w.deploy?.data, f.deployFor],
    ['unequip', w.unequip?.data, f.unequipFor],
  ] as const)
    if (clip && rel !== undefined && rel <= 0 && rel >= -clip.duration) {
      const u = clip.duration + rel;
      override(name, clip, u, overrideWeight(clip, u, 0.15, 0.15));
    }
  if (f.melee)
    override('melee', f.melee.clip, f.melee.t, overrideWeight(f.melee.clip, f.melee.t, 0.08, 0.15));

  // additives (fade under the overrides)
  const free = 1 - over;
  // unit 126: a shot's kick cross-fades in from the one before; the nav sway and idle fade out aimed
  if (f.shots?.length && free > 0) {
    const last = lastAtOrBefore(f.shots, f.t);
    if (last !== undefined) {
      const u = f.t - last;
      const hip = w.fireHip?.data ?? generic('fireHip');
      const aim = w.fireAds?.data ?? generic('fireAds');
      const kick = (clip: AnimClipData | undefined, weight: number) => {
        if (!clip || weight <= 0) return;
        if (!recoil) {
          if (u <= clip.duration) addLocal(rig, clip, u, 0, weight, L);
          return;
        }
        const n = fireLayers(f.shots!, f.t, clip.duration, FIRE_XFADE, fireTmp);
        for (let k = 0; k < n; k++) addLocal(rig, clip, fireTmp[k].u, 0, weight * fireTmp[k].w, L);
      };
      if (ads < 1) kick(hip, free * (1 - ads));
      if (ads > 0) kick(aim, free * ads);
      if (u <= 1.5) layers.fire = free;
    }
  }
  const nav = generic('nav');
  const moving = smoothstep(0.3, 2, f.speed);
  const bob = moving * (recoil ? adsMotionScale(ads) : 1 - 0.7 * ads) * (1 - f.sprint.weight) * free;
  if (nav && bob > 0) {
    const cyc = (((f.gait / (2 * Math.PI)) % 1) + 1) % 1;
    addLocal(rig, nav, cyc * nav.duration, 0, bob, L);
    layers.nav = bob;
  }
  const idle = generic('idle');
  const still = (1 - moving) * free * (recoil ? 1 - (1 - ADS_IDLE_KEEP) * ads : 1);
  if (idle && still > 0) {
    addLocal(rig, idle, ((f.t % idle.duration) + idle.duration) % idle.duration, 0, still, L);
    layers.idle = still;
  }

  // view frame: relative to the camera bone, aimed sight line onto the view axis
  const relief = Math.max(EYE_RELIEF_MIN, f.nearClear ?? 0);
  const shift = aimShift(aimed, ads, f.sightHeight, f.aim, f.eyepiece, relief);
  fkLocal(rig, L, s.w);
  relativeTo(s.w, rig.camera, shift);
  const k = rig.weapon;
  return {
    world: s.w,
    weapon: {
      q: [s.w.q[4 * k], s.w.q[4 * k + 1], s.w.q[4 * k + 2], s.w.q[4 * k + 3]],
      p: [s.w.p[3 * k], s.w.p[3 * k + 1], s.w.p[3 * k + 2]],
    },
    layers,
    shift,
  };
}

function lastAtOrBefore(times: ArrayLike<number>, t: number): number | undefined {
  let lo = 0;
  let hi = times.length - 1;
  if (hi < 0 || times[0] > t) return undefined;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (times[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return times[lo];
}

// ── A/B hook ──

export interface FpStats {
  /** Game FP clips on (`characters.animFp(false)`: the procedural viewmodel of unit 26). */
  enabled: boolean;
  /** Viewmodel frames posed from clips / procedurally since the last read. */
  frames: number;
  procedural: number;
  /** Arm joints matched on the fparms GLB (last clip frame). */
  joints: number;
  /** solveFp + joint upload time (ms, summed since the last read). */
  ms: number;
  /** The solveFp part of `ms`. */
  solveMs: number;
  /** Layer weights of the last clip frame. */
  layers: Record<string, number>;
  /** Why the last procedural frame was procedural. */
  reason?: string;
  /** Weapon item uid of the last clip frame. */
  weapon?: string;
  /** Third-person character frames with the reload clip on the arms. */
  reload3p: number;
  /** Time in the third-person reload layer (ms, summed since the last read). */
  reload3pMs: number;
}

export const fpStats: FpStats = {
  enabled: true,
  frames: 0,
  procedural: 0,
  joints: 0,
  ms: 0,
  solveMs: 0,
  layers: {},
  reload3p: 0,
  reload3pMs: 0,
};

/** `characters.animFp(on?)`: toggle the FP clips and read (then reset) the counters. */
export function animFpHook(on?: boolean): FpStats {
  if (typeof on === 'boolean') fpStats.enabled = on;
  const r = { ...fpStats, layers: { ...fpStats.layers } };
  fpStats.frames = 0;
  fpStats.procedural = 0;
  fpStats.ms = 0;
  fpStats.solveMs = 0;
  fpStats.reload3p = 0;
  fpStats.reload3pMs = 0;
  return r;
}

// ── third-person reload ──

/** Canonical arm bones the third-person reload replaces (shoulders to hands). */
export const ARMS: readonly number[] = [
  B.LeftShoulder,
  B.LeftArm,
  B.LeftForeArm,
  B.LeftHand,
  B.RightShoulder,
  B.RightArm,
  B.RightForeArm,
  B.RightHand,
];

/**
 * Unit 54: lay a weapon's reload clip over a third-person pose. The clip is the FP reload (the game plays
 * the same clips on its third-person reload machine, 0x19F396F5B3): its arms, re-rooted from the clip's
 * Spine2 onto the posed Spine2, replace the procedural arms; torso, head and legs stay procedural. The
 * weapon follows the right hand, which the clip keeps on the weapon socket. Unchanged without clip FK.
 *
 * Unit 68: `mirror` (the 3P aim layer's damped left-side weight and its canonical mirror pairs): the clip
 * is mirrored by that weight (pairs swap, every delta reflects across the body's x = 0 plane, as the aim
 * layer's left lean), and the weapon follows the left hand by the same share.
 */
export function reloadLayer(
  sk: RigSkeleton,
  pose: RigPose,
  clip: AnimClipData,
  u: number,
  weight: number,
  mirror?: { m: number; pair: Int16Array },
): RigPose {
  const cs = clipSkeleton(sk);
  if (!cs || weight <= 0) return pose;
  let C = clipCanonDeltas(sk, cs, sampleClipWorld(cs, clip, u));
  const mw = mirror ? clamp(mirror.m, 0, 1) : 0;
  if (mirror && mw > 0.001) {
    const src = C;
    C = src.map((d, c) => {
      const o = src[mirror.pair[c]];
      const r: Delta = {
        q: [o.q[0], -o.q[1], -o.q[2], o.q[3]],
        p: [-o.p[0], o.p[1], o.p[2]],
        b: [-o.b[0], o.b[1], o.b[2]],
      };
      return deltaBlend(d, r, mw);
    });
  }
  const base = pose.deltas;
  const from = C[B.Spine2];
  const to = base[B.Spine2];
  // R = to.q · from.q⁻¹ (clip chest frame → posed chest frame)
  const R = new Float64Array(4);
  qmulInto(R, 0, to.q, 0, [-from.q[0], -from.q[1], -from.q[2], from.q[3]], 0);
  const v = new Float64Array(3);
  const D = base.slice();
  for (const c of ARMS) {
    const d = C[c];
    const q = new Float64Array(4);
    qmulInto(q, 0, R, 0, d.q, 0);
    qrotInto(v, 0, R, 0, d.p[0] - from.p[0], d.p[1] - from.p[1], d.p[2] - from.p[2]);
    const r: Delta = {
      q: [q[0], q[1], q[2], q[3]],
      p: [v[0] + to.p[0], v[1] + to.p[1], v[2] + to.p[2]],
      b: d.b,
    };
    D[c] = deltaBlend(base[c], r, weight);
  }
  let weapon = pose.weapon;
  if (weapon) {
    const w0 = weapon;
    // the weapon rides on a hand: its motion from the base pose to the reload pose
    const follow = (hand: number): { q: Quat; p: Vec3 } => {
      const h0 = base[hand];
      const h1 = D[hand];
      const rel = new Float64Array(4);
      qmulInto(rel, 0, h1.q, 0, [-h0.q[0], -h0.q[1], -h0.q[2], h0.q[3]], 0);
      const wq = new Float64Array(4);
      qmulInto(wq, 0, rel, 0, w0.q, 0);
      qrotInto(v, 0, rel, 0, w0.p[0] - h0.p[0], w0.p[1] - h0.p[1], w0.p[2] - h0.p[2]);
      return { q: [wq[0], wq[1], wq[2], wq[3]], p: [v[0] + h1.p[0], v[1] + h1.p[1], v[2] + h1.p[2]] };
    };
    weapon = follow(B.RightHand);
    if (mw > 0.001) {
      const l = follow(B.LeftHand);
      weapon = { q: qslerp(weapon.q, l.q, mw), p: vlerp(weapon.p, l.p, mw) };
    }
  }
  return { ...pose, deltas: D, weapon, chest: deltaApply(D[B.Spine2], sk.canon[B.Spine2]) };
}
