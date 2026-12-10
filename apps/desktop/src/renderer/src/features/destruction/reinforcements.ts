/**
 * Reinforcement breaches (destruction parity): hard-breach cuts and breaks of deployed wall / hatch
 * reinforcements, drawn into the game's reinforcement models of the devices layer (unit 36).
 *
 * What the replay says (Y11S3, rec-parser unit 33): a deployed reinforcement is a replicated entity with a
 * destructible component, so every hit on it arrives as a `destruction` event with `entityId` = the
 * reinforcement, its impact point(s) on the panel, the surface normal and the damage resource. Over 35 Y11S3
 * matches the hits on reinforcements come from bullets, melee, frags, Ram, Ash … (no visible effect in the
 * game: reinforcements only yield to hard breachers) and from the hard breachers' damage categories:
 *
 *   category 5  (Exothermic Charge, 2.293 m walls / 2.005 m hatches)  Thermite
 *   category 15 (X-KAIROS pellets, 0.4 m)                              Hibana
 *   category 26 (S.E.L.M.A., 0.1 m per hit)                            Ace
 *   category 29 (blowtorch, 0.2 m per hit)                             Maverick
 *
 * Hatch reinforcements also get the destroyed mark (`break`) when a hard breach opens them; wall
 * reinforcements never do (the panel stays, with its hole).
 *
 * Where: the hit's impact points. A Hibana volley lists one point per pellet (2 columns 0.4 m apart, rows
 * 0.3 m apart, up to 8 points per hit); a S.E.L.M.A. pulse lists two points 0.22 m apart at one height, and
 * the charge's next pulse (1.6 s later) sits 0.53 m lower as it slides down; Thermite's charge one point at
 * its centre; Maverick's torch one or two points per tick. The hole SHAPE is not in the replay (the game cuts
 * it client-side), so the sizes are ESTIMATED from footage:
 *  - Hibana: a disc of HIBANA_R per pellet (the 0.4 m data radius is the soft-wall reach and would make a
 *    four-pellet volley a 1.2 m hole); the volley's discs merge into one opening;
 *  - Maverick: a disc of MAVERICK_R per point (the 0.2 m data radius would make every torch tick a 40 cm hole);
 *  - Ace: a rounded cut of ACE_HALF per pulse, centred between its two points (two pulses ≈ 1 × 1.3 m);
 *  - Thermite: a rounded rectangle of THERMITE_HALF centred on the charge (a standing-height opening most of a
 *    panel wide), aligned with the panel.
 * A hit only cuts when it lies on the panel: its normal along the panel's thin axis and its point within
 * PLANE_MAX of the panel plane (a hatch charge's 2 m sphere also "hits" nearby wall reinforcements, with the
 * normal along the panel; in the game those stay whole).
 *
 * Fresh thermal cuts glow (molten rim) and cool over HEAT_S (estimated). A hatch reinforcement is hidden from
 * its `break`. Everything is a function of the playhead, so seeking is exact both ways.
 */
import { damageByUid } from '@r6/game-data';
import type { DestructionEvent, RoundData, U64, Vec3 } from '@r6/shared';
import * as THREE from 'three';
import { gadgetInfo } from '../../data/gadgets';
import { countUpTo, holedClone, type PanelFrame, panelFrame } from './barricadeHoles';
import { localBounds } from './realBarricades';

export const REINFORCEMENT_HOLES_VERSION = 'r6rh-1';

export type BreachTool = 'thermite' | 'hibana' | 'ace' | 'maverick';

export interface BreachProfile {
  tool: BreachTool;
  /** `disc` at every impact point; `charge` = one cut per hit, centred on the mean of its points. */
  shape: 'disc' | 'charge';
  /** Disc radius override (m); else the hit's data radius. */
  radius?: number;
  /** Charge half width / half height (m, panel axes). */
  half?: [number, number];
  /** Superellipse exponent of a charge cut (2 = ellipse, larger = squarer). */
  exp?: number;
  /** Seconds the cut's rim glows (0 = never). */
  heat: number;
}

/** Thermite's opening, half width × half height (estimated). */
export const THERMITE_HALF: [number, number] = [0.72, 0.95];
/** Ace's cut per S.E.L.M.A. pulse, half width × half height (estimated). */
export const ACE_HALF: [number, number] = [0.48, 0.4];
/** Hibana's hole per pellet (estimated; the data radius is 0.4 m). */
export const HIBANA_R = 0.24;
/** Maverick's torch hole per point (estimated; the data radius is 0.2 m). */
export const MAVERICK_R = 0.07;
/** A hit cuts the panel only this close to its plane (m). */
export const PLANE_MAX = 0.75;
/** Minimum |normal · panel axis| for a hit to cut. */
export const NORMAL_MIN = 0.8;

export const BREACH_BY_CATEGORY: Readonly<Record<number, BreachProfile>> = {
  5: { tool: 'thermite', shape: 'charge', half: THERMITE_HALF, exp: 4, heat: 8 },
  15: { tool: 'hibana', shape: 'disc', radius: HIBANA_R, heat: 4 },
  26: { tool: 'ace', shape: 'charge', half: ACE_HALF, exp: 2.5, heat: 0 },
  29: { tool: 'maverick', shape: 'disc', radius: MAVERICK_R, heat: 2.5 },
};

export interface ReinforcementCut {
  t: number;
  pos: Vec3;
  normal?: Vec3;
  /** Disc radius (m). */
  radius: number;
  profile: BreachProfile;
  damageUid?: U64;
  player?: number;
}

export interface ReinforcementPlan {
  cuts: ReinforcementCut[];
  /** First `break` (hatch opened), if any. */
  breakAt?: number;
  /** Hits that are not hard breaches (bullets, melee, frags …): no visible effect. */
  ignored: number;
}

/** Hard-breach profile of a damage resource, if it is one. */
export function breachProfile(damageUid: U64 | undefined): BreachProfile | undefined {
  if (!damageUid) return undefined;
  const d = damageByUid(String(damageUid));
  return d ? BREACH_BY_CATEGORY[d.category] : undefined;
}

/** Reinforcement spawn resources (forge gadget names: wall variants 417911060317…065301, the hatch panel). */
export function isReinforcementUid(uid: U64 | undefined): boolean {
  if (!uid || uid === '0') return false;
  const info = gadgetInfo(uid);
  if (info) return info.category === 'reinforcement';
  try {
    const n = BigInt(uid);
    return (n >= 417911060317n && n <= 417911065301n) || n === 406076330074n;
  } catch {
    return false;
  }
}

/** Replay entities of the round's reinforcements. */
export function reinforcementIds(round: RoundData | null): Set<string> {
  const out = new Set<string>();
  for (const d of round?.devices ?? []) {
    const uid = (d as { assetUid?: U64 }).assetUid;
    if (isReinforcementUid(uid)) out.add(String(d.entityId));
  }
  return out;
}

/** Cuts and breaks per reinforcement entity, in time order (shotgun-style `points` are cuts too). */
export function reinforcementPlans(
  round: RoundData | null,
  ids: ReadonlySet<string>,
): Map<string, ReinforcementPlan> {
  const out = new Map<string, ReinforcementPlan>();
  const plan = (id: string) => {
    let p = out.get(id);
    if (!p) {
      p = { cuts: [], ignored: 0 };
      out.set(id, p);
    }
    return p;
  };
  for (const ev of round?.events ?? []) {
    if (ev.kind !== 'destruction') continue;
    const d = ev as DestructionEvent;
    const id = d.entityId !== undefined ? String(d.entityId) : '';
    if (!id || !ids.has(id)) continue;
    const p = plan(id);
    if (d.action === 'break') {
      if (p.breakAt === undefined || d.t < p.breakAt) p.breakAt = d.t;
      continue;
    }
    if (d.action !== 'hole') continue;
    const profile = breachProfile(d.damageUid);
    if (!profile || !d.pos) {
      p.ignored++;
      continue;
    }
    const radius = profile.radius ?? d.radius ?? 0.1;
    const base = { t: d.t, radius, profile, normal: d.normal, damageUid: d.damageUid, player: d.player };
    if (profile.shape === 'charge') {
      // one opening per hit, centred between its points (S.E.L.M.A.'s pair; Thermite has one)
      const all = [d.pos, ...(d.points ?? [])];
      const c: Vec3 = [0, 1, 2].map((a) => all.reduce((s, q) => s + q[a], 0) / all.length) as Vec3;
      p.cuts.push({ ...base, pos: c });
    } else {
      // pellets / torch points are cuts of their own
      p.cuts.push({ ...base, pos: d.pos });
      for (const q of d.points ?? []) p.cuts.push({ ...base, pos: q });
    }
  }
  for (const p of out.values()) p.cuts.sort((a, b) => a.t - b.t);
  return out;
}

/**
 * Unit 114: the model uids of the round's reinforcements that get a hard-breach cut, sorted. Their holed
 * clones (`holedClone`, metal style) are new programs: the equipment warm-up (characters/equipment.ts)
 * compiles them before the reveal instead of in the frame of the first cut.
 */
export function cutReinforcementUids(round: RoundData | null): string[] {
  const uidOf = new Map<string, string>();
  for (const d of round?.devices ?? []) {
    const uid = (d as { assetUid?: U64 }).assetUid;
    if (isReinforcementUid(uid)) uidOf.set(String(d.entityId), String(uid));
  }
  if (!uidOf.size) return [];
  const out = new Set<string>();
  for (const [id, plan] of reinforcementPlans(round, new Set(uidOf.keys()))) {
    const uid = uidOf.get(id);
    if (uid && plan.cuts.length) out.add(uid);
  }
  return [...out].sort();
}

/** A cut in panel metres (u along the frame's first axis, v along the second). */
export interface PanelCut {
  u: number;
  v: number;
  shape: 'disc' | 'charge';
  r: number;
  hw: number;
  hh: number;
  /** Superellipse exponent (charges). */
  exp?: number;
  hot: boolean;
}

function hash(i: number, k: number): number {
  const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453;
  return x - Math.floor(x);
}

/** Rim widths (m): scorched band around every cut, wider for a charge. */
const RIM_DISC = 0.025;
const RIM_CHARGE = 0.09;

/**
 * Paint cuts into an RGBA8 mask (`w`×`h`, row 0 at min v): R = through, G = scorched rim, B = rim of a hot cut.
 * Discs get a slightly torn outline; a charge is a superellipse (exponent 4) with a gently wavy edge.
 */
export function paintCuts(
  data: Uint8Array,
  f: Pick<PanelFrame, 'w' | 'h' | 'size' | 'a' | 'b'>,
  cuts: readonly PanelCut[],
): void {
  data.fill(0);
  const su = f.size.getComponent(f.a) / f.w;
  const sv = f.size.getComponent(f.b) / f.h;
  cuts.forEach((c, i) => {
    const p1 = hash(i, 1) * 6.283;
    const p2 = hash(i, 2) * 6.283;
    const p3 = hash(i, 3) * 6.283;
    const charge = c.shape === 'charge';
    const rimW = charge ? RIM_CHARGE : RIM_DISC + c.r * 0.35;
    const ex = (charge ? c.hw : c.r) * 1.1 + rimW;
    const ey = (charge ? c.hh : c.r) * 1.1 + rimW;
    const x0 = Math.max(0, Math.floor((c.u - ex) / su));
    const x1 = Math.min(f.w - 1, Math.ceil((c.u + ex) / su));
    const y0 = Math.max(0, Math.floor((c.v - ey) / sv));
    const y1 = Math.min(f.h - 1, Math.ceil((c.v + ey) / sv));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const du = (x + 0.5) * su - c.u;
        const dv = (y + 0.5) * sv - c.v;
        const ang = Math.atan2(dv, du);
        let edge: number; // signed distance outside the cut's outline (m), < 0 inside
        if (charge) {
          const wav =
            1 +
            0.035 * Math.sin(5 * ang + p1) +
            0.02 * Math.sin(11 * ang + p2) +
            0.012 * Math.sin(23 * ang + p3);
          const e = c.exp ?? 4;
          const s = ((Math.abs(du) / c.hw) ** e + (Math.abs(dv) / c.hh) ** e) ** (1 / e);
          edge = (s - wav) * Math.min(c.hw, c.hh);
        } else {
          const jag =
            1 +
            0.12 * Math.sin(4 * ang + p1) +
            0.07 * Math.sin(9 * ang + p2) +
            0.04 * Math.sin(17 * ang + p3);
          edge = Math.hypot(du, dv) - c.r * jag;
        }
        const k = (y * f.w + x) * 4;
        if (edge < 0) {
          data[k] = 255;
          continue;
        }
        if (edge < rimW) {
          const g = Math.round(255 * (1 - edge / rimW));
          if (g > data[k + 1]) data[k + 1] = g;
          if (c.hot && g > data[k + 2]) data[k + 2] = g;
        }
      }
    }
  });
}

/** Heat of the newest hot cut at `now` (1 at the cut, 0 after its profile's `heat` seconds). */
export function heatAt(cuts: readonly ReinforcementCut[], applied: number, now: number): number {
  let h = 0;
  for (let i = 0; i < applied; i++) {
    const c = cuts[i];
    if (c.profile.heat <= 0) continue;
    const age = now - c.t;
    if (age < 0 || age >= c.profile.heat) continue;
    h = Math.max(h, 1 - age / c.profile.heat);
  }
  return h;
}

/**
 * Cuts of a plan placed on a panel (model-local frame `toLocal`: replay frame → model). Cuts whose normal is
 * not along the panel's thin axis or whose point is off the panel plane are dropped (`index` keeps the plan
 * order so the time count still applies).
 */
export function placeCuts(
  cuts: readonly ReinforcementCut[],
  f: PanelFrame,
  toLocal: THREE.Matrix4,
): { cut: PanelCut | null; index: number }[] {
  const thin = ([0, 1, 2] as const).find((k) => k !== f.a && k !== f.b) ?? 2;
  const centre = f.min.getComponent(thin) + f.size.getComponent(thin) / 2;
  const rot = new THREE.Matrix3().setFromMatrix4(toLocal);
  const p = new THREE.Vector3();
  const n = new THREE.Vector3();
  return cuts.map((c, index) => {
    p.set(c.pos[0], c.pos[1], c.pos[2]).applyMatrix4(toLocal);
    if (Math.abs(p.getComponent(thin) - centre) > PLANE_MAX) return { cut: null, index };
    if (c.normal) {
      n.set(c.normal[0], c.normal[1], c.normal[2]).applyMatrix3(rot).normalize();
      if (Math.abs(n.getComponent(thin)) < NORMAL_MIN) return { cut: null, index };
    }
    const charge = c.profile.shape === 'charge';
    const [hw, hh] = c.profile.half ?? [c.radius, c.radius];
    const u = p.getComponent(f.a) - f.min.getComponent(f.a);
    const v = p.getComponent(f.b) - f.min.getComponent(f.b);
    // nothing of it on the panel
    const ex = charge ? hw : c.radius;
    const ey = charge ? hh : c.radius;
    if (u + ex < 0 || v + ey < 0 || u - ex > f.size.getComponent(f.a) || v - ey > f.size.getComponent(f.b))
      return { cut: null, index };
    return {
      cut: { u, v, shape: c.profile.shape, r: c.radius, hw, hh, exp: c.profile.exp, hot: c.profile.heat > 0 },
      index,
    };
  });
}

interface Patched {
  mesh: THREE.Mesh;
  original: THREE.Material | THREE.Material[];
  clones: THREE.Material[];
}

interface Entry {
  entityId: string;
  plan: ReinforcementPlan;
  object: THREE.Object3D | null;
  model: THREE.Object3D | null;
  frame: PanelFrame | null;
  placed: { cut: PanelCut | null; index: number }[];
  data: Uint8Array | null;
  tex: THREE.DataTexture | null;
  heat: { value: number };
  patched: Patched[];
  /** Cuts painted (the first `applied` of the plan); -1 = never painted. */
  applied: number;
  hidden: boolean;
}

const _inv = new THREE.Matrix4();
const _m = new THREE.Matrix4();

/** Device groups by replay entity (the devices layer tags them `userData.entityId`). */
export type DeviceLookup = (entityId: string) => THREE.Object3D | null;

/** Finds device groups under a root (the `devices` group of the characters system). */
export function deviceLookup(root: THREE.Object3D): DeviceLookup {
  let group: THREE.Object3D | null = null;
  return (id) => {
    if (!group?.parent) group = root.getObjectByName('devices') ?? null;
    if (!group) return null;
    for (const c of group.children) if (c.userData.entityId === id) return c;
    return null;
  };
}

/** Per-round reinforcement cuts and breaks (see the file comment). */
export class ReinforcementHoles {
  private entries: Entry[] = [];

  constructor(
    private readonly world: THREE.Object3D,
    private readonly find: DeviceLookup,
  ) {}

  bind(plans: Map<string, ReinforcementPlan>): void {
    this.clear();
    for (const [entityId, plan] of plans) {
      if (!plan.cuts.length && plan.breakAt === undefined) continue;
      this.entries.push({
        entityId,
        plan,
        object: null,
        model: null,
        frame: null,
        placed: [],
        data: null,
        tex: null,
        heat: { value: 0 },
        patched: [],
        applied: -1,
        hidden: false,
      });
    }
  }

  /** State per entity (test summary). */
  summary(now: number): {
    entityId: string;
    cuts: number;
    placed: number;
    shown: number;
    broken: boolean;
    model: boolean;
    heat: number;
    tools: string[];
    breakAt?: number;
    /** First cut that lands on the panel (replay frame), for cameras. */
    first?: { t: number; pos: Vec3; normal?: Vec3; tool: BreachTool };
  }[] {
    return this.entries.map((e) => {
      const fp = e.placed.find((p) => p.cut);
      const fc = fp ? e.plan.cuts[fp.index] : undefined;
      return {
        entityId: e.entityId,
        cuts: e.plan.cuts.length,
        placed: e.placed.filter((p) => p.cut).length,
        shown: Math.max(0, e.applied),
        broken: e.plan.breakAt !== undefined && now >= e.plan.breakAt,
        model: !!e.model,
        heat: Math.round(e.heat.value * 1000) / 1000,
        tools: [...new Set(e.plan.cuts.map((c) => c.profile.tool))],
        breakAt: e.plan.breakAt,
        first: fc ? { t: fc.t, pos: fc.pos, normal: fc.normal, tool: fc.profile.tool } : undefined,
      };
    });
  }

  update(now: number): void {
    for (const e of this.entries) {
      const obj = this.find(e.entityId);
      const model = obj?.getObjectByName('model') ?? null;
      if (obj !== e.object || model !== e.model) {
        this.unpatch(e);
        e.object = obj;
        e.model = model;
      }
      if (!obj || !model) continue;
      const broken = e.plan.breakAt !== undefined && now >= e.plan.breakAt;
      if (model.visible === broken) model.visible = !broken;
      e.hidden = broken;
      if (broken) continue;
      const n = countUpTo(e.plan.cuts, now);
      if (!e.patched.length) {
        if (n === 0) continue;
        if (!this.patch(e, obj, model)) continue;
      }
      if (n !== e.applied && e.frame && e.data && e.tex) {
        const cuts: PanelCut[] = [];
        for (const p of e.placed) if (p.index < n && p.cut) cuts.push(p.cut);
        paintCuts(e.data, e.frame, cuts);
        e.tex.needsUpdate = true;
        e.applied = n;
      }
      e.heat.value = heatAt(e.plan.cuts, n, now);
    }
  }

  private patch(e: Entry, obj: THREE.Object3D, model: THREE.Object3D): boolean {
    const { box } = localBounds(model, obj);
    if (box.isEmpty()) return false;
    const f = panelFrame(box);
    e.frame = f;
    obj.updateWorldMatrix(true, true);
    this.world.updateWorldMatrix(true, false);
    _inv.copy(obj.matrixWorld).invert();
    _m.multiplyMatrices(_inv, this.world.matrixWorld); // replay frame → device-local
    e.placed = placeCuts(e.plan.cuts, f, _m);
    if (!e.placed.some((p) => p.cut)) return false; // nothing lands on this panel: keep shared materials
    e.data = new Uint8Array(f.w * f.h * 4);
    const tex = new THREE.DataTexture(e.data, f.w, f.h, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.magFilter = THREE.LinearFilter;
    tex.minFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    e.tex = tex;
    const axis = (k: number, len: number, min: number) => {
      const a = new THREE.Vector4(0, 0, 0, -min / len);
      a.setComponent(k, 1 / len);
      return a;
    };
    const U = axis(f.a, f.size.getComponent(f.a), f.min.getComponent(f.a));
    const V = axis(f.b, f.size.getComponent(f.b), f.min.getComponent(f.b));
    model.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh || o.name === 'team-light') return;
      const toLocal = new THREE.Matrix4().multiplyMatrices(_inv, mesh.matrixWorld);
      const original = mesh.material;
      const clones = (Array.isArray(original) ? original : [original]).map((m) =>
        holedClone(m, tex, toLocal, U, V, 'metal', e.heat),
      );
      mesh.material = Array.isArray(original) ? clones : clones[0];
      e.patched.push({ mesh, original, clones });
    });
    e.applied = -1;
    return e.patched.length > 0;
  }

  private unpatch(e: Entry): void {
    for (const p of e.patched) {
      p.mesh.material = p.original;
      for (const c of p.clones) c.dispose();
    }
    e.patched = [];
    e.tex?.dispose();
    e.tex = null;
    e.data = null;
    e.frame = null;
    e.placed = [];
    e.applied = -1;
    if (e.model && e.hidden) e.model.visible = true;
    e.hidden = false;
  }

  private clear(): void {
    for (const e of this.entries) this.unpatch(e);
    this.entries = [];
  }

  dispose(): void {
    this.clear();
  }
}
