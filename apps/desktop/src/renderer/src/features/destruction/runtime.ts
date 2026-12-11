/**
 * Destruction runtime (unit 35): binds one loaded map's breakables (`MapBreakables`, mapLoader.ts) and one
 * round's events to the fold (fold.ts), and writes the folded state where the renderer reads it:
 *  - element modes / debris flights → state texture (shader.ts), and `visible[]` for the culler (instanced
 *    breakables) and the raycaster (broken objects are gone);
 *  - holes → the hole atlas (holes.ts); hit points inside a hole let rays through;
 *  - piece chunks / destruction chunks with nothing visible → `stateHidden` (not drawn at all).
 *
 * Subjects: map breakables first (BreakableIndex objects), then replay-entity barricades that are not part
 * of the map (rendered by barricades.ts). A misc `barricade` whose position lies inside a map breakable of
 * kind `barricade` is that object (its entity id aliases it); its `data.despawn` (unit 04: the time it was
 * broken) becomes a break when no decoded destruction event already breaks it then.
 */
import type { DestructionEvent, MeleeEvent, MiscObject, RoundData, Vec3 } from '@r6/shared';
import type * as THREE from 'three';
import type { BreakableObjectInfo } from '../engine/map/batchingBreakables';
import type { MapBreakables } from '../engine/mapLoader';
import { landingXY, type PieceMotion, pieceMotion, pieceSeed } from './debris';
import type { ShadowCaster } from './depthWarm';
import { blastDisc, holeScorch, surfaceClass } from './edges';
import {
  DestructionFold,
  type FoldSubject,
  type HoleRec,
  intactVisible,
  pieceBreakTime,
  type ResolvedEvent,
  type SubjectState,
} from './fold';
import { discCovers, HoleAtlas, type SurfaceFrame, surfaceFrame, type Tile } from './holes';
import { MotionLog, WindowBuilder } from './motion';
import type { RubbleSurface } from './rubble';
import { ELEM_MODE, type VariantMode } from './shader';

/** A replay-entity barricade (not part of the map scene). */
export interface BarricadeSubject {
  subject: number;
  entityId: string;
  assetUid?: string;
  pos: Vec3;
  /** Spawn time (misc `t`). */
  spawn: number;
  /** Raw misc data (despawn, optional orientation from the decoder). */
  data?: Record<string, number | string>;
}

/** Unit 134: the soot a hole event leaves (only set when there is some). */
function scorchOf(d: DestructionEvent): { scorch?: number } {
  const k = holeScorch(d.cause, d.damageUid);
  return k > 0 ? { scorch: k } : {};
}

/** Coverage at which a cut surface counts as gone. */
export const COVERED = 0.985;
/**
 * Smallest hit radius that opens a whole wall (unit 33's radii: bullets / pellets ≤ 0.025 m; the shotgun breach
 * blast 0.4, melee 0.433, charges 0.5, grenades 0.6+).
 */
export const BLAST_MIN = 0.1;
/** A wall layer hit within this time of a blast on the wall's core was crossed by the same shot. */
const SAME_SHOT_S = 0.1;

export interface SubjectSummary {
  subject: number;
  object?: number;
  id?: number;
  uid?: string;
  entityId?: string;
  kind: string;
  procedural: boolean;
  state: 'intact' | 'holes' | 'partial' | 'broken' | 'removed' | 'unspawned';
  holes: number;
  coverage?: number;
  tBreak?: number;
  piecesShown?: number;
  piecesFlying?: number;
  center: Vec3;
}

function boxCenter(b: { min: Vec3 | number[]; max: Vec3 | number[] }): Vec3 {
  return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
}

function inBox(b: { min: number[]; max: number[] }, p: Vec3, pad: number): boolean {
  for (let a = 0; a < 3; a++) if (p[a] < b.min[a] - pad || p[a] > b.max[a] + pad) return false;
  return true;
}

function volume(b: { min: number[]; max: number[] }): number {
  return Math.max(1e-6, (b.max[0] - b.min[0]) * (b.max[1] - b.min[1]) * (b.max[2] - b.min[2]));
}

type RuntimeStats = DestructionRuntime['stats'];

function freshStats(): RuntimeStats {
  return {
    events: 0,
    unresolved: 0,
    byPosition: 0,
    synthetic: 0,
    melee: 0,
    blastPieces: 0,
    blastHoles: 0,
    elsewhere: 0,
    instancedHoled: 0,
  };
}

/**
 * A round resolved against one map's breakables (`DestructionRuntime.planRound`): no renderer state, so the
 * next round can be planned during the current one (its variants compiled ahead, ./nextRoundWarm.ts).
 */
export interface RoundPlan {
  round: RoundData | null;
  subjects: FoldSubject[];
  barricades: BarricadeSubject[];
  entitySubject: Map<string, number>;
  events: ResolvedEvent[];
  /** Melee swing times, ascending. */
  melee: Float64Array;
  meleeHits: number;
  stats: RuntimeStats;
  /** Per map object: 0 = intact all round, 1 = breaks / is repaired, 2 = gets holes (procedural). */
  active: Uint8Array;
  /** Material mode per destruction chunk (`chunkVariants(active)`), filled on first use. */
  variants?: ChunkVariant[];
}

/** Destruction variant of one breakable chunk for a round (`null` = the plain map material). */
export interface ChunkVariant {
  chunk: number;
  mode: VariantMode | null;
}

export class DestructionRuntime {
  readonly atlas = new HoleAtlas();
  fold: DestructionFold;
  barricades: BarricadeSubject[] = [];
  /** Unit 115: the subjects the last `update` wrote (./regions.ts: the minimap tiles they touch). */
  readonly written: number[] = [];
  /** Unit 149: per written object, where and until when its flying pieces move (./motion.ts). */
  readonly motion = new MotionLog();
  private windowBuilder = new WindowBuilder();
  /** Entity id → subject. */
  private entitySubject = new Map<string, number>();
  private frames = new Map<number, SurfaceFrame>();
  private tiles = new Map<number, { holes: HoleRec[]; count: number }>();
  private covered = new Set<number>();
  private floors = new Map<number, number>();
  private motions = new Map<number, { key: string; motion: PieceMotion }>();
  /** Element → destruction chunk indices. */
  private elemChunks: Int32Array[];
  private meleeTimes: Float64Array = new Float64Array(0);
  private meleeHits = 0;
  stats = {
    events: 0,
    unresolved: 0,
    byPosition: 0,
    synthetic: 0,
    melee: 0,
    blastPieces: 0,
    blastHoles: 0,
    /** Events of replay entities another layer draws (reinforcements). */
    elsewhere: 0,
    /** Procedural objects that get holes this round but have intact elements drawn instanced (no holes). */
    instancedHoled: 0,
  };
  /** Breakable chunks per material mode for the bound round. */
  chunkModes = { plain: 0, solid: 0, holes: 0 };
  /** Set when something visible changed since the last `takeVisibilityChange()`. */
  private visChanged = false;
  private atlasBound = false;
  /**
   * Map objects whose folded state changed but is not written to the renderer yet (an `update` with a
   * budget, unit 101): written by later updates, from the fold's state at that time.
   */
  private pending = new Set<number>();
  /** The last `planRound` result (reused by `bindRound` for the same round). */
  private planned: RoundPlan | null = null;
  /**
   * Unit 110: map objects written with a folded state since the last `bindRound` (the others are at the
   * intact state the bind resets to). A rebind resets only these, unless `leanRebind` is off.
   */
  private dirtyObjects = new Set<number>();
  /** A round was bound since the map loaded (the first bind resets every object). */
  private bound = false;
  /** Unit 134 switch (`holeEdges`, read at the bind): hole tiles get a band wide enough for big chunks. */
  wideBands = true;
  /** Unit 110 switch (`engine.experiment({ destructionRebind })`): rebind resets only what changed. */
  leanRebind = true;
  /** Element visibility right after the first bind's full reset: the intact map every bind starts from. */
  private intactVisible: Uint8Array | null = null;

  constructor(readonly map: MapBreakables) {
    this.fold = new DestructionFold([], []);
    const per: number[][] = Array.from({ length: map.index.elemCount }, () => []);
    map.chunks.forEach((c, ci) => {
      for (const e of c.elems) per[e]?.push(ci);
    });
    this.elemChunks = per.map((a) => Int32Array.from(a));
    map.raycaster.elementFilter = {
      hidden: (e) => map.visible[e] === 0,
      porous: (e) => this.tiles.has(map.index.elemObject[e]) && !map.instanced[e],
      open: (e, p) => {
        const o = map.index.elemObject[e];
        const t = this.atlas.tile(o);
        return !!t && this.atlas.open(t, p);
      },
    };
  }

  get objects(): BreakableObjectInfo[] {
    return this.map.index.objects;
  }

  frameOf(o: number): SurfaceFrame {
    let f = this.frames.get(o);
    if (!f) {
      const obj = this.objects[o];
      f = surfaceFrame(obj.bounds, obj.surface);
      this.frames.set(o, f);
    }
    return f;
  }

  /**
   * (Re)build the timeline for a round. State restarts from scratch (next `update` folds to `now`).
   * `extra`: synthetic events for stress tests only (test hook `destruction.stress`), never replay data.
   */
  bindRound(
    round: RoundData | null,
    extra: DestructionEvent[] = [],
    elsewhere: ReadonlySet<string> = new Set(),
  ): void {
    // planned ahead (the next round's warm-up, ./nextRoundWarm.ts): the same round object, no stress extras
    const reuse = this.planned;
    const plan =
      reuse && round !== null && reuse.round === round && !extra.length
        ? reuse
        : this.planRound(round, extra, elsewhere);
    this.planned = null;
    const n = this.objects.length;
    this.barricades = plan.barricades;
    this.entitySubject = plan.entitySubject;
    this.stats = plan.stats;
    this.meleeTimes = plan.melee;
    this.meleeHits = plan.meleeHits;
    this.fold = new DestructionFold(plan.subjects, plan.events);
    const active = plan.active;
    this.assignChunkMaterials(plan);
    // holes are cut in the merged shader path only; procedural placements are always merged (batching.ts), so
    // this stays 0 unless a plan change routes one through the culler
    for (let o = 0; o < n; o++)
      if (active[o] === 2 && this.objects[o].intact.some((e) => this.map.instanced[e]))
        this.stats.instancedHoled++;
    // unit 110: after the first bind, only what an earlier round wrote is reset (the rest is intact already)
    const lean = this.leanRebind && this.bound;
    // every tile an earlier round stamped is zeroed (only tiles are ever stamped), so the whole atlas is zero
    // again without clearing and uploading all of it
    if (lean) {
      if (this.tiles.size) this.visChanged = true; // its holes close
      for (const o of this.tiles.keys()) {
        const t = this.atlas.tile(o);
        if (t) this.atlas.clear(t);
      }
    }
    this.tiles.clear();
    this.covered.clear();
    // every hole-bearing surface of the round gets its atlas tile now (seek-path independent sizes)
    const holed: { obj: number; frame: SurfaceFrame; maxRadius?: number }[] = [];
    // unit 134: big holes get a wider band (room for their jagged outline)
    const maxR = new Map<number, number>();
    if (this.wideBands)
      for (const e of this.fold.events)
        if (e.action === 'hole' && (e.radius ?? 0) > (maxR.get(e.subject) ?? 0))
          maxR.set(e.subject, e.radius as number);
    for (let o = 0; o < n; o++)
      if (active[o] === 2) holed.push({ obj: o, frame: this.frameOf(o), maxRadius: maxR.get(o) });
    this.atlas.plan(holed, lean);
    // reset the renderer to the intact state (gates piece chunks off); the next update folds to the playhead
    this.pending.clear();
    this.motions.clear();
    if (lean) {
      const touched = new Set<number>();
      for (const o of this.dirtyObjects) {
        this.applyObject(o, null);
        for (const e of this.objects[o].intact) touched.add(e);
        for (const e of this.objects[o].pieces) if (e >= 0) touched.add(e);
      }
      this.gateChunks(touched);
    } else {
      for (let o = 0; o < n; o++) this.applyObject(o, null);
      this.gateChunks(new Set(Array.from({ length: this.map.index.elemCount }, (_, e) => e)));
      this.visChanged = true;
    }
    this.dirtyObjects.clear();
    if (!this.bound) this.intactVisible = this.map.visible.slice();
    this.bound = true;
    this.map.gpu.flush();
  }

  /**
   * Resolve a round's events against this map (subjects, blasts, despawns, which objects change), without
   * touching the renderer or the bound round. The result is kept: `bindRound` of the same round reuses it.
   */
  planRound(
    round: RoundData | null,
    extra: DestructionEvent[] = [],
    elsewhere: ReadonlySet<string> = new Set(),
  ): RoundPlan {
    const objs = this.objects;
    const n = objs.length;
    const subjects: FoldSubject[] = objs.map((o) => ({
      procedural: o.procedural,
      pieces: o.pieces.length,
      covers: o.procedural ? (pos, r) => discCovers(this.frameOf(o.index), pos, r) : undefined,
    }));
    const barricades: BarricadeSubject[] = [];
    const entitySubject = new Map<string, number>();
    const misc: MiscObject[] = round?.misc ?? [];
    for (const m of misc) {
      if (m.kind !== 'barricade' || !m.entityId || !m.pos) continue;
      const id = String(m.entityId);
      if (entitySubject.has(id)) continue;
      const host = this.mapBarricadeAt(m.pos);
      if (host >= 0) {
        entitySubject.set(id, host);
        continue;
      }
      const subject = n + barricades.length;
      subjects.push({ procedural: false, pieces: 0 });
      barricades.push({
        subject,
        entityId: id,
        assetUid: m.assetUid !== undefined ? String(m.assetUid) : undefined,
        pos: m.pos,
        spawn: m.t,
        data: m.data,
      });
      entitySubject.set(id, subject);
    }
    const events: ResolvedEvent[] = [];
    const melee: number[] = [];
    const stats = freshStats();
    let meleeHits = 0;
    for (const ev of [...(round?.events ?? []), ...extra]) {
      if (ev.kind === 'melee') {
        const me = ev as MeleeEvent;
        melee.push(me.t);
        if (me.hit) meleeHits++;
        continue;
      }
      if (ev.kind !== 'destruction') continue;
      const d = ev as DestructionEvent;
      stats.events++;
      if (d.entityId !== undefined && elsewhere.has(String(d.entityId))) {
        stats.elsewhere++;
        continue;
      }
      const s = this.resolve(d, entitySubject, stats);
      if (s < 0) {
        stats.unresolved++;
        continue;
      }
      // travel direction; the surface normal faces the shooter, so the hit travels against it
      const dir: Vec3 | undefined =
        d.dir ?? (d.normal ? [-d.normal[0], -d.normal[1], -d.normal[2]] : undefined);
      events.push({
        t: d.t,
        subject: s,
        action: d.action,
        pos: d.pos,
        dir,
        radius: d.radius,
        pieces: d.pieces,
        cause: d.cause,
        player: d.player,
        ...(d.action === 'hole' ? scorchOf(d) : {}),
      });
      // unit 33: further impact points of the same hit (shotgun pellets, the faces one shot crossed) are
      // holes of the same radius
      if (d.action === 'hole' && d.points?.length)
        for (const p of d.points)
          events.push({
            t: d.t,
            subject: s,
            action: 'hole',
            pos: p,
            dir,
            radius: d.radius,
            cause: d.cause,
            player: d.player,
            ...scorchOf(d),
          });
    }
    this.expandBlasts(events, stats);
    // barricade despawn = broken (unit 04), unless a decoded event broke it already
    for (const m of misc) {
      if (m.kind !== 'barricade' || !m.entityId) continue;
      const t = Number(m.data?.despawn);
      if (!Number.isFinite(t)) continue;
      const s = entitySubject.get(String(m.entityId));
      if (s === undefined) continue;
      // unit 33: a despawn is not itself a break signal; a decoded break before it (often seconds before)
      // already broke it, so only an unexplained despawn becomes one
      if (events.some((e) => e.subject === s && e.action === 'break' && e.t <= t + 1)) continue;
      events.push({ t, subject: s, action: 'break', cause: 'unknown', synthetic: true });
      stats.synthetic++;
    }
    melee.sort((a, b) => a - b);
    stats.melee = melee.length;
    const active = new Uint8Array(n); // 1 = changes this round, 2 = gets holes
    for (const e of events) {
      if (e.subject >= n) continue;
      if (e.action === 'hole' && this.objects[e.subject].procedural) active[e.subject] = 2;
      else active[e.subject] = Math.max(active[e.subject], 1);
    }
    const plan: RoundPlan = {
      round,
      subjects,
      barricades,
      entitySubject,
      events,
      melee: Float64Array.from(melee),
      meleeHits,
      stats,
      active,
    };
    // kept for `bindRound` of the same round (no synthetic extras)
    this.planned = extra.length ? null : plan;
    return plan;
  }

  /**
   * Unit 33: a `hole` with no piece on a pre-fractured object is a blast that touched it (`pos` / `radius` = the
   * sphere); the replay does not say how the game applies it per surface. In the game such hits (the shotgun
   * breach blast, melee, charges) open the wall: here the object's pieces inside the sphere break out, and the
   * procedural layers that the same shot crossed (a hit on them within `SAME_SHOT_S` and near the blast) get a
   * hole of the blast radius. Pellet-size hits (< `BLAST_MIN`) stay as they are.
   */
  private expandBlasts(events: ResolvedEvent[], stats: RuntimeStats): void {
    const objs = this.objects;
    const n = objs.length;
    const box = this.map.elemBox;
    const layerHits = events.filter(
      (e) => e.action === 'hole' && e.subject < n && objs[e.subject].procedural && e.pos,
    );
    const extra: ResolvedEvent[] = [];
    for (const e of events) {
      const r = e.radius ?? 0;
      if (e.action !== 'hole' || e.subject >= n || e.pieces?.length || !e.pos || r < BLAST_MIN) continue;
      const obj = objs[e.subject];
      if (obj.procedural || !obj.pieces.length) continue;
      const c = e.pos;
      const pieces: number[] = [];
      obj.pieces.forEach((el, i) => {
        if (el < 0) return;
        let d2 = 0;
        for (let k = 0; k < 3; k++) {
          const q = Math.max(Math.abs(c[k] - box[el * 6 + k]) - box[el * 6 + 3 + k], 0);
          d2 += q * q;
        }
        if (d2 <= r * r) pieces.push(i);
      });
      if (pieces.length) {
        extra.push({ ...e, action: 'break', pieces });
        stats.blastPieces += pieces.length;
      }
      const layers = new Set<number>();
      for (const h of layerHits) {
        if (layers.has(h.subject) || Math.abs(h.t - e.t) > SAME_SHOT_S) continue;
        const p = h.pos as Vec3;
        if (Math.hypot(p[0] - c[0], p[1] - c[1], p[2] - c[2]) > r + SAME_SHOT_S) continue;
        layers.add(h.subject);
        extra.push({ ...e, t: Math.max(e.t, h.t), subject: h.subject });
        stats.blastHoles++;
      }
    }
    events.push(...extra);
  }

  /**
   * Only chunks holding objects this round changes pay for the destruction shader: `holes` where a
   * procedural object gets holes, `solid` where objects only break or get repaired, the plain map material
   * elsewhere (those objects stay intact the whole round). Fixed per round, so playback never swaps
   * programs. Piece chunks always use `solid` (they are only drawn once something breaks).
   */
  private assignChunkMaterials(plan: RoundPlan): void {
    const { gpu } = this.map;
    let solid = 0;
    let holes = 0;
    let changed = false;
    for (const { chunk, mode } of this.variantsOf(plan)) {
      const c = this.map.chunks[chunk];
      const mesh = c.rt.mesh;
      const material = mode === null ? c.base : gpu.variant(c.base, mode, c.procedural);
      const depth = mode === null ? undefined : gpu.depthMaterial(mode);
      if (mesh.material !== material || mesh.customDepthMaterial !== depth) changed = true;
      mesh.material = material;
      mesh.customDepthMaterial = depth;
      if (mode === 'holes') holes++;
      else if (mode === 'solid') solid++;
    }
    this.chunkModes = {
      solid,
      holes,
      plain: this.map.chunks.filter((c) => !c.pieces).length - solid - holes,
    };
    // shadow casters changed material (unit 110: only when one did, after the first bind)
    if (changed || !this.leanRebind || !this.bound) this.visChanged = true;
  }

  /** `chunkVariants` of a plan, kept on the plan (the warm-up lists them before the bind assigns them). */
  private variantsOf(plan: RoundPlan): ChunkVariant[] {
    plan.variants ??= this.chunkVariants(plan.active);
    return plan.variants;
  }

  /** Material mode of every destruction (non-piece) chunk for a round's `RoundPlan.active`. */
  chunkVariants(active: Uint8Array): ChunkVariant[] {
    const { index } = this.map;
    const out: ChunkVariant[] = [];
    this.map.chunks.forEach((c, chunk) => {
      if (c.pieces) return;
      let mode = 0;
      for (const e of c.elems) {
        mode = Math.max(mode, active[index.elemObject[e]] ?? 0);
        if (mode === 2) break;
      }
      out.push({ chunk, mode: mode === 0 ? null : mode === 2 ? 'holes' : 'solid' });
    });
    return out;
  }

  /**
   * The chunk meshes a planned round draws with a destruction variant, each with that variant (created now
   * if it is new; cached by base material and mode, so the round's `bindRound` assigns the same material).
   */
  plannedVariants(plan: RoundPlan): { mesh: THREE.Mesh; material: THREE.Material }[] {
    const out: { mesh: THREE.Mesh; material: THREE.Material }[] = [];
    for (const { chunk, mode } of this.variantsOf(plan)) {
      if (mode === null) continue;
      const c = this.map.chunks[chunk];
      out.push({ mesh: c.rt.mesh, material: this.map.gpu.variant(c.base, mode, c.procedural) });
    }
    return out;
  }

  /**
   * Unit 110: the shadow casters among a planned round's destruction chunks, each with the material and the
   * destruction depth mode its `bindRound` assigns (./depthWarm.ts compiles their shadow-pass programs).
   */
  plannedCasters(plan: RoundPlan): ShadowCaster[] {
    const out: ShadowCaster[] = [];
    for (const { chunk, mode } of this.variantsOf(plan)) {
      const c = this.map.chunks[chunk];
      if (!c.rt.mesh.castShadow) continue;
      out.push({
        mesh: c.rt.mesh,
        material: mode === null ? c.base : this.map.gpu.variant(c.base, mode, c.procedural),
        mode,
      });
    }
    return out;
  }

  /**
   * Unit 130: every shadow caster state the map's destruction chunks can take in any round: each chunk in
   * `solid` mode (an object of it breaks or is repaired), in `holes` mode when one of its objects is
   * procedural (gets holes), and plain. The variants are created (cached) as `bindRound` would create them.
   */
  mapCasters(): ShadowCaster[] {
    const { index, gpu } = this.map;
    const objs = this.objects;
    const out: ShadowCaster[] = [];
    for (const c of this.map.chunks) {
      const mesh = c.rt.mesh;
      if (c.pieces || !mesh.castShadow) continue;
      out.push({ mesh, material: c.base, mode: null });
      if (!c.elems.length) continue;
      out.push({ mesh, material: gpu.variant(c.base, 'solid', c.procedural), mode: 'solid' });
      if (c.elems.some((e) => objs[index.elemObject[e]]?.procedural))
        out.push({ mesh, material: gpu.variant(c.base, 'holes', c.procedural), mode: 'holes' });
    }
    return out;
  }

  /** The shadow casters among the bound round's destruction chunks, as drawn now. */
  casters(): ShadowCaster[] {
    const out: ShadowCaster[] = [];
    for (const c of this.map.chunks) {
      const mesh = c.rt.mesh;
      if (c.pieces || !mesh.castShadow || Array.isArray(mesh.material)) continue;
      const mode = (mesh.material.userData.destruction as VariantMode | undefined) ?? null;
      out.push({ mesh, material: mesh.material, mode: mesh.customDepthMaterial ? mode : null });
    }
    return out;
  }

  /** Chunk meshes drawn with a destruction variant this round (to pre-compile after `bindRound`). */
  variantMeshes(): THREE.Mesh[] {
    return this.map.chunks.filter((c) => !c.pieces && c.rt.mesh.material !== c.base).map((c) => c.rt.mesh);
  }

  /** Map breakable of kind `barricade` containing a position (smallest wins), or -1. */
  private mapBarricadeAt(pos: Vec3): number {
    let best = -1;
    let bestV = Number.POSITIVE_INFINITY;
    for (const o of this.objects) {
      if (o.kind !== 'barricade' || !inBox(o.bounds, pos, 0.3)) continue;
      const v = volume(o.bounds);
      if (v < bestV) {
        bestV = v;
        best = o.index;
      }
    }
    return best;
  }

  /** Subject of an event: map uid, else replay entity, else the breakable containing its position. */
  private resolve(d: DestructionEvent, entitySubject: Map<string, number>, stats: RuntimeStats): number {
    if (d.target !== undefined) {
      const o = this.map.index.byUid.get(String(d.target));
      if (o !== undefined) return o;
      const s = entitySubject.get(String(d.target));
      if (s !== undefined) return s;
    }
    if (d.entityId !== undefined) {
      const s = entitySubject.get(String(d.entityId));
      if (s !== undefined) return s;
      const o = this.map.index.byUid.get(String(d.entityId));
      if (o !== undefined) return o;
    }
    // no id at all, or an id the map does not list (real Outback: 24 runtime wall uids 4418420… that the
    // forge does not hold; the map has the same wall under its authored uid): the breakable at the hit point.
    // Not for replicated entities (deployed barricades, gadgets): those are not map geometry.
    if (d.pos && d.entityId === undefined) {
      let best = -1;
      let bestV = Number.POSITIVE_INFINITY;
      for (const o of this.objects) {
        if (!inBox(o.bounds, d.pos, 0.05)) continue;
        if (d.action === 'hole' && !o.procedural) continue;
        const v = volume(o.bounds);
        if (v < bestV) {
          bestV = v;
          best = o.index;
        }
      }
      if (best >= 0) stats.byPosition++;
      return best;
    }
    return -1;
  }

  /** Map objects whose new state is folded but not written to the renderer yet (see `update`'s budget). */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * Fold to `now` and push the changes to the GPU / culler / raycaster. Returns the subjects written now.
   *
   * `budgetMs` (unit 101, timeline drags): stop writing map objects once this much main-thread time is
   * spent (at least one per call). The rest stay pending and are written by the next calls from the fold's
   * state at that time, so the renderer always converges on the exact folded state; an update without a
   * budget writes everything pending.
   */
  update(now: number, renderer?: THREE.WebGLRenderer, budgetMs = Number.POSITIVE_INFINITY): number {
    this.written.length = 0;
    const changed = this.fold.seek(now);
    if (!changed.size && !this.pending.size) return 0;
    const n = this.objects.length;
    let written = 0;
    for (const s of changed) {
      if (s < n) this.pending.add(s);
      else {
        this.visChanged = true; // barricade layer reads the fold directly
        this.written.push(s);
        written++;
      }
    }
    const touched = new Set<number>();
    const limited = Number.isFinite(budgetMs);
    const t0 = limited ? performance.now() : 0;
    for (const s of this.pending) {
      this.pending.delete(s);
      this.applyObject(s, this.fold.states[s]);
      for (const e of this.objects[s].intact) touched.add(e);
      for (const e of this.objects[s].pieces) if (e >= 0) touched.add(e);
      this.written.push(s);
      written++;
      if (limited && performance.now() - t0 >= budgetMs) break;
    }
    this.gateChunks(touched);
    this.map.gpu.flush();
    if (this.atlas.data) {
      if (!this.atlasBound) {
        this.map.gpu.bindAtlas(this.atlas.data, this.atlas.size);
        this.atlasBound = true;
        this.atlas.takeDirty();
      } else this.map.gpu.updateAtlas(this.atlas.takeDirty(), renderer);
    }
    if (this.visChanged) this.map.culler.invalidate();
    return written;
  }

  /**
   * Unit 110: a map raycast as a bind leaves the map (every object intact, no holes), whatever the folded state
   * now (the next round's barricade fits, ./barricades.ts `prefit`). Null before the first bind.
   */
  rayIntact(o: Vec3, d: Vec3, far: number): { distance: number; point: Vec3 } | null {
    const vis = this.intactVisible;
    if (!vis) return null;
    const rc = this.map.raycaster;
    const prev = rc.elementFilter;
    rc.elementFilter = { hidden: (e) => vis[e] === 0, porous: () => false, open: () => false };
    try {
      const h = rc.raycast(o, d, far);
      return h ? { distance: h.distance, point: h.point } : null;
    } finally {
      rc.elementFilter = prev;
    }
  }

  /** Whether `rayIntact` can answer (a round was bound on this map). */
  get intactKnown(): boolean {
    return this.intactVisible !== null;
  }

  /**
   * Unit 134: the bound round's holed runtime-cut surfaces with their holes of at least `minRadius` (the rubble
   * they leave, ./rubble.ts), in event order.
   */
  holedSurfaces(minRadius: number): RubbleSurface[] {
    const by = new Map<number, HoleRec[]>();
    const objs = this.objects;
    for (const e of this.fold.events) {
      if (e.action !== 'hole' || e.subject >= objs.length || !e.pos || !((e.radius ?? 0) >= minRadius))
        continue;
      if (!objs[e.subject].procedural) continue;
      const l = by.get(e.subject) ?? [];
      const h: HoleRec = { t: e.t, pos: e.pos, radius: e.radius as number, dir: e.dir, cause: e.cause };
      if (e.scorch) h.scorch = e.scorch;
      l.push(h);
      by.set(e.subject, l);
    }
    return [...by].map(([o, holes]) => {
      const frame = this.frameOf(o);
      return { frame, cls: surfaceClass(objs[o].kind, frame), holes, seed: o };
    });
  }

  takeVisibilityChange(): boolean {
    const v = this.visChanged;
    this.visChanged = false;
    return v;
  }

  /** Write one map object's state (null = intact). */
  private applyObject(o: number, st: SubjectState | null): void {
    const obj = this.objects[o];
    const gpu = this.map.gpu;
    const vis = this.map.visible;
    if (st) this.dirtyObjects.add(o);
    else this.dirtyObjects.delete(o);
    // holes first: full coverage hides the surface
    let tile: Tile | null = null;
    if (st && obj.procedural && st.holes.length) tile = this.syncHoles(o, st);
    else if (this.tiles.has(o)) {
      const t = this.atlas.tile(o);
      if (t) this.atlas.clear(t);
      this.tiles.delete(o);
      this.covered.delete(o);
    }
    gpu.setObjTile(
      o,
      tile,
      tile && st
        ? { blast: blastDisc(st.holes, tile.frame), cls: surfaceClass(obj.kind, tile.frame) }
        : undefined,
    );
    const intact = !st || (intactVisible(st) && !this.covered.has(o));
    for (const e of obj.intact) {
      const v = intact ? 1 : 0;
      if (vis[e] !== v) this.visChanged = true;
      vis[e] = v;
      gpu.setElem(e, intact ? ELEM_MODE.rest : ELEM_MODE.hidden, o);
    }
    const wb = this.windowBuilder;
    wb.reset();
    obj.pieces.forEach((e, i) => {
      if (e < 0) return;
      const bt = st ? pieceBreakTime(st, i) : null;
      const shown = bt !== null;
      if (vis[e] !== (shown ? 1 : 0)) this.visChanged = true;
      vis[e] = shown ? 1 : 0;
      if (bt === null) gpu.setElem(e, ELEM_MODE.hidden, o);
      else if (Number.isNaN(bt)) gpu.setElem(e, ELEM_MODE.rest, o);
      else {
        const motion = this.motionOf(o, e, i, bt, st as SubjectState);
        const b = this.map.elemBox;
        const pivot: Vec3 = [b[e * 6], b[e * 6 + 1], b[e * 6 + 2]];
        gpu.setElem(e, ELEM_MODE.flying, o, { tBreak: bt, pivot, motion });
        wb.add(pivot, [b[e * 6 + 3], b[e * 6 + 4], b[e * 6 + 5]], bt, motion);
      }
    });
    this.motion.set(o, wb.take());
  }

  private syncHoles(o: number, st: SubjectState): Tile | null {
    const tile = this.atlas.ensure(o, this.frameOf(o));
    if (!tile) return null;
    const rec = this.tiles.get(o);
    let from = 0;
    if (!rec || rec.holes !== st.holes || rec.count > st.holes.length) {
      this.atlas.clear(tile);
      this.visChanged = true;
    } else from = rec.count;
    for (let k = from; k < st.holes.length; k++) this.atlas.stamp(tile, st.holes[k].pos, st.holes[k].radius);
    if (st.holes.length > from) this.visChanged = true;
    this.tiles.set(o, { holes: st.holes, count: st.holes.length });
    if (this.atlas.coverage(tile) >= COVERED) this.covered.add(o);
    else this.covered.delete(o);
    return tile;
  }

  /** Floor height under a point (static map only), else `fallback`. */
  private floorUnder(x: number, y: number, top: number, fallback: number): number {
    const h = this.map.raycaster.raycast([x, y, top], [0, 0, -1], 40, { skipElements: true });
    return h ? h.point[2] : fallback;
  }

  private motionOf(o: number, e: number, piece: number, tBreak: number, st: SubjectState): PieceMotion {
    const key = `${tBreak}|${st.cause ?? ''}|${st.pos?.join(',') ?? ''}|${st.dir?.join(',') ?? ''}`;
    const have = this.motions.get(e);
    if (have && have.key === key) return have.motion;
    const obj = this.objects[o];
    const b = this.map.elemBox;
    const pivot: Vec3 = [b[e * 6], b[e * 6 + 1], b[e * 6 + 2]];
    const half: Vec3 = [b[e * 6 + 3], b[e * 6 + 4], b[e * 6 + 5]];
    let floor = this.floors.get(o);
    if (floor === undefined) {
      const c = boxCenter(obj.bounds);
      floor = this.floorUnder(c[0], c[1], obj.bounds.min[2] + 0.3, obj.bounds.min[2]);
      this.floors.set(o, floor);
    }
    const f = this.frameOf(o);
    const input = {
      pivot,
      half,
      floorZ: floor,
      kind: obj.kind,
      cause: st.cause,
      dir: st.dir,
      pos: st.pos,
      radius: st.radius,
      normal: f.n,
      seed: pieceSeed(o, piece),
    };
    let motion = pieceMotion(input);
    // refine with the floor where the piece actually lands (it may fly off a ledge or out of a window)
    const [lx, ly] = landingXY(pivot, motion);
    const landFloor = this.floorUnder(lx, ly, Math.max(pivot[2], floor + 0.3), floor);
    if (Math.abs(landFloor - floor) > 0.05) motion = pieceMotion({ ...input, floorZ: landFloor });
    this.motions.set(e, { key, motion });
    return motion;
  }

  /** Destruction chunks whose elements are all hidden are not drawn. */
  private gateChunks(touched: Set<number>): void {
    const chunks = new Set<number>();
    for (const e of touched) for (const c of this.elemChunks[e] ?? []) chunks.add(c);
    const vis = this.map.visible;
    for (const ci of chunks) {
      const c = this.map.chunks[ci];
      const hidden = !c.elems.some((e) => vis[e] === 1);
      if (c.rt.stateHidden !== hidden) {
        c.rt.stateHidden = hidden;
        this.visChanged = true;
      }
    }
  }

  /** Melee swings so far (and how many connected, over the whole round). */
  meleeAt(now: number): { upToNow: number; total: number; hits: number } {
    let lo = 0;
    let hi = this.meleeTimes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.meleeTimes[mid] <= now) lo = mid + 1;
      else hi = mid;
    }
    return { upToNow: lo, total: this.meleeTimes.length, hits: this.meleeHits };
  }

  /** State of one subject at the folded time. */
  subjectSummary(s: number, now: number): SubjectSummary {
    const st = this.fold.states[s];
    const n = this.objects.length;
    if (s >= n) {
      const b = this.barricades[s - n];
      const state = now < b.spawn ? 'unspawned' : st.broken ? 'broken' : 'intact';
      return {
        subject: s,
        entityId: b.entityId,
        kind: 'barricade',
        procedural: false,
        state,
        holes: 0,
        tBreak: Number.isFinite(st.tBreak) ? st.tBreak : undefined,
        center: b.pos,
      };
    }
    const o = this.objects[s];
    const tile = this.atlas.tile(s);
    let shown = 0;
    let flying = 0;
    o.pieces.forEach((e, i) => {
      if (e < 0) return;
      const bt = pieceBreakTime(st, i);
      if (bt === null) return;
      shown++;
      if (!Number.isNaN(bt)) flying++;
    });
    const covered = this.covered.has(s);
    const state = st.broken
      ? 'broken'
      : st.removed || covered
        ? 'removed'
        : st.pieceT
          ? 'partial'
          : st.holes.length
            ? 'holes'
            : 'intact';
    return {
      subject: s,
      object: s,
      id: o.id,
      uid: o.uid || undefined,
      kind: o.kind,
      procedural: o.procedural,
      state,
      holes: st.holes.length,
      coverage: tile && this.tiles.has(s) ? Math.round(this.atlas.coverage(tile) * 1000) / 1000 : undefined,
      tBreak: Number.isFinite(st.tBreak) ? st.tBreak : undefined,
      piecesShown: o.pieces.length ? shown : undefined,
      piecesFlying: o.pieces.length ? flying : undefined,
      center: boxCenter(o.bounds),
    };
  }

  dispose(): void {
    this.map.raycaster.elementFilter = {
      hidden: (e) => this.map.visible[e] === 0,
      porous: () => false,
      open: () => false,
    };
  }
}
