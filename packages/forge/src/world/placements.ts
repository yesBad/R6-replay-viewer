/**
 * World walker: World (0xB4F9751B) → layers (0xFAEB9AB4) → entities (0x3ADFCF6C) / group entities
 * (0x745FDD6D, children already in world space) → visuals:
 *   - wrapper 0x7DFEB735 referenced by the entity                     → static | prop | backdrop
 *   - visual list 0x49191185 → wrappers (intact visual of breakables) → breakable
 *   - breakable group 0xADBF7FFE → inline wrappers (pre-fractured)    → breakable, `fragment: true`
 *     (opt-in: `fragments: true`)
 *   - scatter lists 0xEE3E2373 (144-byte items with world matrices)   → prop, `scatter: true`
 * Materials: wrapper slots, with the entity's material swaps (0x73F86CAC) applied per instance.
 * Matrices: entity payload+4, row-vector 4×4 == three.js column-major elements, replay frame (metres,
 * Z up). Breakable pieces and visual-list wrappers use the owning entity's matrix.
 */
import type { MapPlacements, PlacementInstance } from '../contracts';
import { parseMaterialTints, type TintSet } from '../material/tints';
import { type BreakableGroupEvidence, type BreakableSurfaceInfo, parseBreakableGroup } from './breakables';
import { COMPONENT, ENTITY_COMPONENTS_AT, KIND } from './kinds';
import { entityLayers, layerSources, type WorldLayerRef, worldLayerRefs } from './layers';
import { WorldNotFoundError } from './missing';
import {
  type Box,
  inlineWrappers,
  isPlacementMatrix,
  linearDet,
  parseLayer,
  parseLodSelector,
  parseMaterialSwaps,
  parseScatterLists,
  parseVisualList,
  parseWrapper,
  readMatrix,
  scanUids,
  transformBox,
  type WrapperInfo,
} from './scan';
import type { WorldResource, WorldSource } from './source';

/** One breakable object instance (an entity with a breakable group). */
export interface BreakableInfo {
  /** Entity uid (matches bullet-mark `surface` / level-object ids in replays). */
  entityUid: bigint;
  /** Breakable group resource uids (0xADBF7FFE). */
  groupUids: bigint[];
  /** Intact visual placements (indices into `instances`). */
  intact: number[];
  /** Fragment placements (indices into `instances`). */
  fragments: number[];
  /**
   * Runtime-cut surfaces authored in the groups (entity-local frame; see `world/breakables.ts`). Absent
   * for objects that only swap to pieces.
   */
  surfaces?: BreakableSurfaceInfo[];
  /** Impact profiles (0x2FDE1A62) referenced by the groups. */
  surfaceTypes?: bigint[];
  /** Sum of the groups' body counts (u32 at group payload+4; = pieces + 1 per group). */
  bodies?: number;
}

export interface MapPlacementDetail {
  layers: number;
  /** Entity + group-entity resources visited. */
  entities: number;
  groupEntities: number;
  /** Entities rejected for a non-affine / non-finite matrix. */
  badMatrix: number;
  /** Breakable groups without pre-fractured pieces (runtime destruction; the intact visual is all). */
  piecelessBreakableGroups: number;
  /** Visual references (wrappers, lists) that could not be resolved to a mesh. */
  unresolvedVisuals: number;
  /** Scatter lists with an unknown item layout. */
  skippedScatterLists: number;
  /** Instance counts by kind (fragments counted separately). */
  byKind: Record<PlacementInstance['kind'], number>;
  fragments: number;
  scatter: number;
  mirrored: number;
  /** Instances whose materials were changed by entity material swaps. */
  materialSwapped: number;
  uniqueMeshes: number;
  uniqueMaterials: number;
  /** Instances per forge of the owning entity (`MapPlacements.forges` lists every forge used). */
  forgeInstances: Record<string, number>;
  /** Core (non-backdrop) horizontal centre and radius used for the backdrop split. */
  core: { center: [number, number]; radius: number };
  ms: number;
}

declare module '../contracts' {
  interface PlacementInstance {
    /** Mesh-local AABB (wrapper component 0x6B2336E6), when present. */
    localBounds?: { min: [number, number, number]; max: [number, number, number] };
    /** World AABB (localBounds under `matrix`, or the translation point). */
    worldBounds?: { min: [number, number, number]; max: [number, number, number] };
    /** Wrapper resource uid (absent for inline breakable pieces). */
    wrapperUid?: bigint;
    /**
     * Pre-fractured debris of a breakable object; occupies the same space as the intact visual.
     * Hidden until the object breaks; only emitted with `ReadPlacementsOptions.fragments: true`.
     */
    fragment?: boolean;
    /** Instance from a scatter list (ground clutter patches), not an entity visual. */
    scatter?: boolean;
    /** det(matrix) < 0: mirrored instance (flip front face when rendering). */
    mirrored?: boolean;
    /**
     * The wrapper's own material slots, set only when entity material swaps (0x73F86CAC) changed
     * `materialUids` (which always holds the materials this instance actually uses).
     */
    wrapperMaterialUids?: bigint[];
    /**
     * The wrapper's LOD selector (KIND.LOD_SELECTOR): the game's switch distance per authored LOD, in units
     * of the mesh's bounding radius (`parseLodSelector`). Absent when the wrapper has none.
     */
    lodDistances?: number[];
    /**
     * Unit 135: the optional World layers (indices into `MapPlacements.worldLayers`) that hold this instance's
     * entity, when no main layer does. The game draws it only in rounds that switch one of them on.
     */
    layers?: number[];
  }
  interface MapPlacements {
    /** Unit 135: the World's optional layers that hold instances (`PlacementInstance.layers` indexes this). */
    worldLayers?: { uid: bigint; tag: bigint }[];
    /**
     * Unit 135: known activator uid (game mode, game-mode setting, playlist; decimal) → the `worldLayers` it
     * switches on (`world/layers.ts`). An empty list marks a known activator that switches none on.
     */
    layerSources?: Record<string, number[]>;
    /** Breakable object instances; `PlacementInstance.breakableGroup` indexes this array. */
    breakables?: BreakableInfo[];
    /** Bounds of every instance including backdrop (`bounds` excludes backdrop and fragments). */
    boundsAll?: { min: [number, number, number]; max: [number, number, number] };
    detail?: MapPlacementDetail;
  }
}

/**
 * Version of the placement walker's output. Bump it whenever the same forge data would yield different
 * placements, so caches keyed on it (unit 12's MapScene) are rebuilt.
 */
export const MAP_PLACEMENTS_VERSION = 5; // 3: BreakableInfo surfaces / surfaceTypes / bodies (unit 34); 4: lodDistances; 5: optional layers (unit 135)

export interface ReadPlacementsOptions {
  /**
   * Include pre-fractured breakable pieces as `fragment: true` instances (default false). Every breakable
   * has an intact visual and its pieces fill the same space (median IoU 1.0), so a renderer that draws
   * all `instances` must not get them unasked.
   */
  fragments?: boolean;
  /** Include scatter-list instances (default true). */
  scatter?: boolean;
  /** Package name to report. */
  packageName?: string;
  /** Prop threshold: max local AABB extent in metres (default 1.5). */
  propMaxExtent?: number;
}

const ENTITYISH = new Set<number>([KIND.ENTITY, KIND.GROUP_ENTITY]);

function emptyBox(): Box {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

function growBox(b: Box, o: Box): void {
  for (let k = 0; k < 3; k++) {
    if (o.min[k] < b.min[k]) b.min[k] = o.min[k];
    if (o.max[k] > b.max[k]) b.max[k] = o.max[k];
  }
}

function finiteBox(b: Box): Box {
  return Number.isFinite(b.min[0]) ? b : { min: [0, 0, 0], max: [0, 0, 0] };
}

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[i];
}

export interface CollectedEntities {
  /** Entity and group-entity uids in visit order. */
  entities: bigint[];
  /** The entity resources (read once, reused by `buildPlacements`). */
  resources: Map<bigint, WorldResource>;
  layers: number;
  layerUids: bigint[];
  groupEntities: number;
  /** Unit 135: the World's layer records (`world/layers.ts`). */
  layerRefs: WorldLayerRef[];
  /** Every layer's members, and every group entity's child entities (layer membership, unit 135). */
  layerChildren: Map<bigint, bigint[]>;
  groupChildren: Map<bigint, bigint[]>;
}

/**
 * The World resource of a map, or a `WorldNotFoundError` that says why there is none: not in the index, not a
 * World (an unknown class-id dialect), or unreadable.
 */
export function readWorld(src: WorldSource, worldUid: bigint): WorldResource {
  const id = worldUid.toString();
  if (!src.has(worldUid)) throw new WorldNotFoundError(id, 'not-indexed');
  let world: WorldResource | undefined;
  try {
    world = src.read(worldUid);
  } catch (e) {
    throw new WorldNotFoundError(id, 'unreadable', {
      forge: src.forgeOf(worldUid),
      cause: e instanceof Error ? e.message.split('\n')[0] : String(e),
    });
  }
  if (!world) throw new WorldNotFoundError(id, 'unreadable', { forge: src.forgeOf(worldUid) });
  if (world.kind !== KIND.WORLD)
    throw new WorldNotFoundError(id, 'wrong-kind', { kind: world.kind, forge: world.forge });
  return world;
}

/** Entities reachable from the World's layers (deduplicated, children of group entities included). */
export function collectEntities(src: WorldSource, worldUid: bigint): CollectedEntities {
  const world = readWorld(src, worldUid);
  const layerRefs = worldLayerRefs(src, world, worldUid);
  const work = layerRefs.map((r) => r.uid);
  const layerChildren = new Map<bigint, bigint[]>();
  const groupChildren = new Map<bigint, bigint[]>();
  const seen = new Set<bigint>([worldUid]);
  const entities: bigint[] = [];
  const resources = new Map<bigint, WorldResource>();
  const layerUids: bigint[] = [];
  let groupEntities = 0;
  // one pass, one read per resource: layer members may be layers, entities or group entities
  for (let head = 0; head < work.length; head++) {
    const u = work[head];
    if (seen.has(u)) continue;
    seen.add(u);
    const r = src.read(u);
    if (!r) continue;
    if (r.kind === KIND.LAYER) {
      layerUids.push(u);
      const members = parseLayer(r.payload);
      layerChildren.set(u, members);
      for (const c of members) if (!seen.has(c)) work.push(c);
      continue;
    }
    if (!ENTITYISH.has(r.kind)) continue;
    entities.push(u);
    resources.set(u, r);
    if (r.kind !== KIND.GROUP_ENTITY) continue;
    groupEntities++;
    const kids: bigint[] = [];
    for (const x of scanUids(src, r.payload, { from: ENTITY_COMPONENTS_AT, exclude: u })) {
      const k = src.kindOf(x.uid);
      if (k === undefined || !ENTITYISH.has(k)) continue;
      kids.push(x.uid);
      if (!seen.has(x.uid)) work.push(x.uid);
    }
    groupChildren.set(u, kids);
  }
  return {
    entities,
    resources,
    layers: layerUids.length,
    layerUids,
    groupEntities,
    layerRefs,
    layerChildren,
    groupChildren,
  };
}

/** Build placements for a World uid from any `WorldSource`. */
export function buildPlacements(
  src: WorldSource,
  worldId: string,
  opts: ReadPlacementsOptions = {},
): MapPlacements {
  const t0 = performance.now();
  const worldUid = BigInt(worldId);
  const withFragments = opts.fragments ?? false;
  const withScatter = opts.scatter ?? true;
  const propMax = opts.propMaxExtent ?? 1.5;
  const { entities, resources, layers, layerUids, groupEntities, layerRefs, layerChildren, groupChildren } =
    collectEntities(src, worldUid);
  // unit 135: optional layers by entity; `worldLayers` keeps the ones that end up holding instances
  const byEntity = entityLayers(layerRefs, layerChildren, groupChildren);
  const layerSlot = new Map<number, number>();
  const worldLayers: { uid: bigint; tag: bigint }[] = [];
  let entityLayerSlots: number[] | undefined;

  const wrapperCache = new Map<bigint, WrapperInfo | null>();
  const wrapperOf = (uid: bigint): WrapperInfo | undefined => {
    let w = wrapperCache.get(uid);
    if (w === undefined) {
      const r = src.read(uid);
      w = (r && r.kind === KIND.WRAPPER && parseWrapper(src, r.payload)) || null;
      wrapperCache.set(uid, w);
    }
    return w ?? undefined;
  };
  const selectorCache = new Map<bigint, number[] | null>();
  const lodDistancesOf = (uid: bigint): number[] | undefined => {
    let v = selectorCache.get(uid);
    if (v === undefined) {
      const r = src.read(uid);
      v = (r && parseLodSelector(r.payload)?.map((x) => x.distance)) || null;
      selectorCache.set(uid, v);
    }
    return v ?? undefined;
  };
  const listCache = new Map<bigint, bigint[]>();
  const groupCache = new Map<bigint, (WrapperInfo & { at: number })[]>();
  const evidenceCache = new Map<bigint, BreakableGroupEvidence>();

  const instances: PlacementInstance[] = [];
  const breakables: BreakableInfo[] = [];
  const forgeInstances: Record<string, number> = {};
  /** Forge → resources read or referenced from it (world, layers, entities, visuals, meshes, materials). */
  const forgeUse = new Map<string, number>();
  const used = (f: string | undefined, n = 1) => {
    if (f) forgeUse.set(f, (forgeUse.get(f) ?? 0) + n);
  };
  let badMatrix = 0;
  let unresolved = 0;
  let skippedScatter = 0;
  const groupUids = new Set<bigint>();
  let piecelessGroups = 0;
  let materialSwapped = 0;
  let swaps = new Map<bigint, bigint>();
  // per-entity material tint records (unit 37): instance tint sets by material uid
  let tints = new Map<bigint, TintSet>();

  const add = (
    entityUid: bigint,
    matrix: Float32Array,
    w: WrapperInfo,
    kind: PlacementInstance['kind'],
    extra: Partial<PlacementInstance>,
    forge: string,
  ): number => {
    // own copies: consumers may convert matrices / resolve materials in place
    const inst: PlacementInstance = {
      entityUid,
      matrix: matrix.slice(),
      meshUid: w.mesh,
      materialUids: [...w.materials],
      kind,
      ...extra,
    };
    if (swaps.size && w.materials.some((mu) => swaps.has(mu))) {
      inst.materialUids = w.materials.map((mu) => swaps.get(mu) ?? mu);
      inst.wrapperMaterialUids = [...w.materials];
      materialSwapped++;
    }
    if (tints.size) {
      const t = new Map<bigint, TintSet>();
      for (const mu of [...inst.materialUids, ...(inst.wrapperMaterialUids ?? [])]) {
        const ts = tints.get(mu);
        if (ts) t.set(mu, ts);
      }
      if (t.size) inst.tints = t;
    }
    if (w.localBounds) inst.localBounds = { min: [...w.localBounds.min], max: [...w.localBounds.max] };
    const lodDistances = w.lodSelector !== undefined ? lodDistancesOf(w.lodSelector) : undefined;
    if (lodDistances) inst.lodDistances = lodDistances;
    if (linearDet(matrix) < 0) inst.mirrored = true;
    if (entityLayerSlots) inst.layers = [...entityLayerSlots];
    instances.push(inst);
    forgeInstances[forge] = (forgeInstances[forge] ?? 0) + 1;
    return instances.length - 1;
  };

  for (const eu of entities) {
    const r = resources.get(eu);
    if (!r) continue;
    used(r.forge);
    const m = readMatrix(r.payload);
    if (!m || !isPlacementMatrix(m)) {
      badMatrix++;
      continue;
    }
    // per-instance material swaps apply to every visual of this entity (wrappers, lists, pieces, scatter)
    swaps = parseMaterialSwaps(src, r.payload, ENTITY_COMPONENTS_AT);
    entityLayerSlots = byEntity.get(eu)?.map((li) => {
      let s = layerSlot.get(li);
      if (s === undefined) {
        s = worldLayers.length;
        layerSlot.set(li, s);
        worldLayers.push({ uid: layerRefs[li].uid, tag: layerRefs[li].tag as bigint });
      }
      return s;
    });
    tints = parseMaterialTints(r.payload, ENTITY_COMPONENTS_AT);
    const refs = scanUids(src, r.payload, { from: ENTITY_COMPONENTS_AT, exclude: eu });
    const pd = new DataView(r.payload.buffer, r.payload.byteOffset, r.payload.byteLength);
    const wrappers: bigint[] = [];
    const lists: bigint[] = [];
    const groups: bigint[] = [];
    for (const x of refs) {
      // a scatter list's wrapper is placed by its item matrices, not by the entity
      if (x.at >= 4 && pd.getUint32(x.at - 4, true) === COMPONENT.SCATTER) continue;
      const k = src.kindOf(x.uid);
      if (k === KIND.WRAPPER) wrappers.push(x.uid);
      else if (k === KIND.VISUAL_LIST) lists.push(x.uid);
      else if (k === KIND.BREAKABLE) groups.push(x.uid);
    }
    const breakable = groups.length > 0;
    const bIndex = breakable ? breakables.length : undefined;
    const info: BreakableInfo | undefined = breakable
      ? { entityUid: eu, groupUids: groups, intact: [], fragments: [] }
      : undefined;
    if (info) breakables.push(info);

    for (const wu of wrappers) {
      const w = wrapperOf(wu);
      if (!w) {
        unresolved++;
        continue;
      }
      const i = add(
        eu,
        m,
        w,
        breakable ? 'breakable' : 'static',
        { wrapperUid: wu, breakableGroup: bIndex },
        r.forge,
      );
      info?.intact.push(i);
    }
    for (const lu of lists) {
      let items = listCache.get(lu);
      if (!items) {
        const lr = src.read(lu);
        items = lr ? parseVisualList(src, lr.payload) : [];
        listCache.set(lu, items);
      }
      if (!items.length) unresolved++;
      for (const wu of items) {
        const w = wrapperOf(wu);
        if (!w) {
          unresolved++;
          continue;
        }
        const i = add(
          eu,
          m,
          w,
          breakable ? 'breakable' : 'static',
          { wrapperUid: wu, breakableGroup: bIndex },
          r.forge,
        );
        info?.intact.push(i);
      }
    }
    for (const gu of groups) {
      let pieces = groupCache.get(gu);
      if (!pieces) {
        const gr = src.read(gu);
        pieces = gr ? inlineWrappers(src, gr.payload) : [];
        groupCache.set(gu, pieces);
        if (gr) {
          const refs = scanUids(src, gr.payload, { from: 4, exclude: gu }).map((x) => x.uid);
          evidenceCache.set(gu, parseBreakableGroup(src, gu, gr.payload, refs));
        }
      }
      const ev = evidenceCache.get(gu);
      if (info && ev) {
        if (ev.surfaces.length) info.surfaces = [...(info.surfaces ?? []), ...ev.surfaces];
        if (ev.surfaceTypes.length) {
          const types = info.surfaceTypes ?? [];
          for (const t of ev.surfaceTypes) if (!types.includes(t)) types.push(t);
          info.surfaceTypes = types;
        }
        if (ev.bodies !== undefined) info.bodies = (info.bodies ?? 0) + ev.bodies;
      }
      if (!groupUids.has(gu)) {
        groupUids.add(gu);
        // ~⅓ of groups hold no pre-fractured pieces (refs to materials + 0x8C335D91 / 0x4A27C837 /
        // 0x2FDE1A62 / 0x4E057822 only, no wrapper or mesh at any depth): runtime (procedural) destruction
        if (!pieces.length) piecelessGroups++;
      }
      if (!withFragments) continue;
      for (const p of pieces) {
        const i = add(eu, m, p, 'breakable', { fragment: true, breakableGroup: bIndex }, r.forge);
        info?.fragments.push(i);
      }
    }
    if (withScatter) {
      const sc = parseScatterLists(src, r.payload, ENTITY_COMPONENTS_AT);
      skippedScatter += sc.skipped;
      for (const l of sc.lists) {
        const w = wrapperOf(l.wrapper);
        if (!w) {
          unresolved++;
          continue;
        }
        for (const sm of l.matrices)
          add(eu, sm, w, 'prop', { wrapperUid: l.wrapper, scatter: true }, r.forge);
      }
    }
  }

  // world bounds per instance
  for (const inst of instances) {
    const t = inst.matrix;
    inst.worldBounds = inst.localBounds
      ? transformBox(t, inst.localBounds)
      : { min: [t[12], t[13], t[14]], max: [t[12], t[13], t[14]] };
  }

  // backdrop split: horizontal distance of instance centres from the robust core centre
  const solid = instances.filter((i) => !i.fragment && !i.scatter);
  const cx = solid.map((i) => ((i.worldBounds as Box).min[0] + (i.worldBounds as Box).max[0]) / 2);
  const cy = solid.map((i) => ((i.worldBounds as Box).min[1] + (i.worldBounds as Box).max[1]) / 2);
  const center: [number, number] = [
    quantile(
      [...cx].sort((a, b) => a - b),
      0.5,
    ),
    quantile(
      [...cy].sort((a, b) => a - b),
      0.5,
    ),
  ];
  const cz = quantile(
    solid
      .map((i) => ((i.worldBounds as Box).min[2] + (i.worldBounds as Box).max[2]) / 2)
      .sort((a, b) => a - b),
    0.5,
  );
  const dist = solid.map((_, k) => Math.hypot(cx[k] - center[0], cy[k] - center[1])).sort((a, b) => a - b);
  // playable areas reach ~90 m from the centre (Villa garden corners 84 m); surroundings lie beyond
  const radius = Math.min(400, Math.max(150, quantile(dist, 0.9) * 2));
  for (const inst of instances) {
    if (inst.kind === 'breakable') continue;
    const b = inst.worldBounds as Box;
    const ext = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1]);
    const d = Math.hypot((b.min[0] + b.max[0]) / 2 - center[0], (b.min[1] + b.max[1]) / 2 - center[1]);
    const dz = Math.abs((b.min[2] + b.max[2]) / 2 - cz);
    if (d > radius || ext > 2 * radius || dz > 150 || b.max[2] - b.min[2] > 400) inst.kind = 'backdrop';
    else if (!inst.scatter && inst.localBounds) {
      const lb = inst.localBounds;
      const s = Math.hypot(t3(inst.matrix, 0), t3(inst.matrix, 1), t3(inst.matrix, 2)) / Math.sqrt(3);
      const lext = Math.max(lb.max[0] - lb.min[0], lb.max[1] - lb.min[1], lb.max[2] - lb.min[2]) * s;
      if (lext < propMax) inst.kind = 'prop';
    }
  }

  const bounds = emptyBox();
  const boundsAll = emptyBox();
  const byKind: Record<PlacementInstance['kind'], number> = { static: 0, breakable: 0, prop: 0, backdrop: 0 };
  const meshes = new Set<bigint>();
  const materials = new Set<bigint>();
  let fragments = 0;
  let scatter = 0;
  let mirrored = 0;
  for (const inst of instances) {
    const b = inst.worldBounds as Box;
    growBox(boundsAll, b);
    if (inst.kind !== 'backdrop' && !inst.fragment) growBox(bounds, b);
    if (inst.fragment) fragments++;
    else byKind[inst.kind]++;
    if (inst.scatter) scatter++;
    if (inst.mirrored) mirrored++;
    meshes.add(inst.meshUid);
    for (const mu of inst.materialUids) materials.add(mu);
    for (const mu of inst.wrapperMaterialUids ?? []) materials.add(mu);
  }

  // every forge the walk read or that holds an emitted mesh / material (cache key for scene builders)
  const worldForge = src.forgeOf(worldUid);
  used(worldForge);
  for (const l of layerUids) used(src.forgeOf(l));
  const referenced = new Set<bigint>([...meshes, ...materials, ...listCache.keys(), ...groupUids]);
  for (const [wu, w] of wrapperCache) if (w) referenced.add(wu);
  for (const u of referenced) used(src.forgeOf(u));
  const forges = [...forgeUse.keys()].sort((a, b) =>
    a === worldForge
      ? -1
      : b === worldForge
        ? 1
        : (forgeUse.get(b) ?? 0) - (forgeUse.get(a) ?? 0) || a.localeCompare(b),
  );

  return {
    worldId,
    worldUid,
    packageName: opts.packageName,
    forges,
    instances,
    bounds: finiteBox(bounds),
    stats: {
      entities: entities.length,
      placed: instances.length,
      unresolved,
      breakableGroups: groupUids.size,
    },
    breakables,
    boundsAll: finiteBox(boundsAll),
    ...(worldLayers.length ? { worldLayers, layerSources: layerSources(src, worldLayers) } : {}),
    detail: {
      layers,
      entities: entities.length,
      groupEntities,
      badMatrix,
      piecelessBreakableGroups: piecelessGroups,
      unresolvedVisuals: unresolved,
      skippedScatterLists: skippedScatter,
      byKind,
      fragments,
      scatter,
      mirrored,
      materialSwapped,
      uniqueMeshes: meshes.size,
      uniqueMaterials: materials.size,
      forgeInstances,
      core: { center, radius },
      ms: Math.round(performance.now() - t0),
    },
  };
}

/** Length² helper: column `c` of the linear part. */
function t3(m: ArrayLike<number>, c: number): number {
  return Math.hypot(m[c * 4], m[c * 4 + 1], m[c * 4 + 2]);
}
