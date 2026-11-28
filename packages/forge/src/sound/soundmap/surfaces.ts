/**
 * Surface materials and object sounds from game data (sound.md §9). OWNER: unit 40.
 *
 * Two joins the Wwise banks cannot make on their own:
 *
 *  1. Replay impact decal → Wwise surface material. A misc `impact` carries `data.type`, the low 32 bits of
 *     a decal type resource uid (`0x2_4D7F_5F44` → `4D7F5F44`). Impact FX entries (class 2FDE1A62) tie a
 *     decal set (4414BA06: u32 kind + 4 × u64 decal type uids) to a sound switch (1AF9DE1C), whose Wwise
 *     ids follow the marker `0x7D437CC0`: [state, group, 0, 0] — a state of the surface material switch
 *     group (477349753 in Y11S3).
 *       2FDE1A62: @0 class, @4 u64 sound switch, @12 u64 particle, @20 u64 decal set, @28 u64 params, …
 *  2. Map entity → object sound components. A component (3DD03AA5) lists slots (`u16 slot, F8 FB` header)
 *     with a marker-prefixed Play event each; world entities (3ADFCF6C, the uids that impact decals and
 *     `MapBreakable.entityUid` use) reference components directly or through a component set (DA478345).
 *
 * The scan reads the base forge plus the per-map forges (datapc64_pvp*_mod, tdm, menu world): ~25 files,
 * ~7 s. The on-demand forges (1.7 GB) hold gadget archetype chains and are not read.
 */

import type { SubFile } from '../../core/container';
import type { Forge } from '../../core/forge';

export const SURFACE_CLASS = {
  impactFx: 0x2fde1a62,
  decalSet: 0x4414ba06,
  soundSwitch: 0x1af9de1c,
  objectSound: 0x3dd03aa5,
  objectSoundSet: 0xda478345,
  entity: 0x3adfcf6c,
} as const;

/** Marker that precedes a Wwise id (event / switch group / state) in game data. */
export const WWISE_ID_MARKER = 0x7d437cc0;

/** Forges the scan reads by default (base + per-map + tdm + menu world; never the on-demand forges). */
export const SURFACE_FORGES = /^datapc64(_pvp\d+\w*_mod|_tdm\d+\w*|_r6_menuworld_playgo)?\.forge$/i;

export interface ObjectSoundComponent {
  /** Component resource uid (hex). */
  uid: string;
  /** Slots in payload order; `eventId` 0 slots are dropped. */
  slots: { slot: number; eventId: number }[];
}

export interface SurfaceScan {
  /** Surface material switch group (the group of most sound switches), when any switch was found. */
  groupId?: number;
  /** Impact decal type (upper-case 8-hex) → material state id. */
  impactTypes: Record<string, number>;
  /** Object sound components (index = component index used by `entities`). */
  objects: ObjectSoundComponent[];
  /** World entity uid (decimal) → object sound component indices (sorted, distinct). */
  entities: Record<string, number[]>;
  stats: {
    forges: number;
    ms: number;
    impactFx: number;
    soundSwitches: number;
    decalSets: number;
    states: number;
    objectSets: number;
    entitiesScanned: number;
  };
}

const hex8 = (n: number) => (n >>> 0).toString(16).toUpperCase().padStart(8, '0');

function view(p: Uint8Array): DataView {
  return new DataView(p.buffer, p.byteOffset, p.byteLength);
}

/** Every u32 that follows the Wwise id marker, in order. */
export function wwiseIdsAfterMarker(p: Uint8Array): number[] {
  const dv = view(p);
  const out: number[] = [];
  for (let i = 0; i + 8 <= p.length; i++)
    if (dv.getUint32(i, true) === WWISE_ID_MARKER) out.push(dv.getUint32(i + 4, true));
  return out;
}

/** Sound switch (1AF9DE1C): the first two marker ids are [state, group]. */
export function parseSoundSwitch(p: Uint8Array): { stateId: number; groupId: number } | undefined {
  const ids = wwiseIdsAfterMarker(p);
  if (ids.length < 2 || !ids[0] || !ids[1]) return undefined;
  return { stateId: ids[0], groupId: ids[1] };
}

/** Impact FX entry (2FDE1A62): sound switch and decal set uids. */
export function parseImpactFx(p: Uint8Array): { switchUid: bigint; decalSetUid: bigint } | undefined {
  if (p.length < 28) return undefined;
  const dv = view(p);
  return { switchUid: dv.getBigUint64(4, true), decalSetUid: dv.getBigUint64(20, true) };
}

/** Decal set (4414BA06): the 4 decal type uids. */
export function parseDecalSet(p: Uint8Array): bigint[] {
  const dv = view(p);
  const out: bigint[] = [];
  for (let o = 4; o + 8 <= p.length && out.length < 4; o += 8) {
    const v = dv.getBigUint64(o, true);
    if (v) out.push(v);
  }
  return out;
}

/** Object sound component (3DD03AA5): each marker-prefixed event with the slot of the nearest header before it. */
export function parseObjectSound(p: Uint8Array): { slot: number; eventId: number }[] {
  const dv = view(p);
  const out: { slot: number; eventId: number }[] = [];
  for (let i = 0; i + 8 <= p.length; i++) {
    if (dv.getUint32(i, true) !== WWISE_ID_MARKER) continue;
    const eventId = dv.getUint32(i + 4, true);
    if (!eventId) continue;
    let slot = -1;
    for (let j = i - 2; j >= 2 && j > i - 64; j--)
      if (p[j] === 0xf8 && p[j + 1] === 0xfb && p[j - 1] === 0) {
        slot = dv.getUint16(j - 2, true);
        break;
      }
    out.push({ slot, eventId });
  }
  return out;
}

/** Raw records collected from the forges (kept separate from the scan so the join is testable). */
export interface SurfaceRecords {
  /** uid → class + payload, for the impact FX / decal set / sound switch / object sound (set) classes. */
  records: Map<bigint, { kind: number; payload: Uint8Array }>;
  /** World entity uid → uids it references that are object sound components or sets. */
  entityRefs: Map<bigint, bigint[]>;
}

/** Joins the collected records into the impact type → state table and the entity → component table. */
export function joinSurfaceRecords(
  r: SurfaceRecords,
): Omit<SurfaceScan, 'stats'> & { stats: Omit<SurfaceScan['stats'], 'forges' | 'ms' | 'entitiesScanned'> } {
  const kindOf = (u: bigint) => r.records.get(u)?.kind;
  let impactFx = 0;
  let soundSwitches = 0;
  let decalSets = 0;
  const groupVotes = new Map<number, number>();
  const switches = new Map<bigint, { stateId: number; groupId: number }>();
  for (const [uid, rec] of r.records) {
    if (rec.kind === SURFACE_CLASS.soundSwitch) {
      soundSwitches++;
      const s = parseSoundSwitch(rec.payload);
      if (!s) continue;
      switches.set(uid, s);
      groupVotes.set(s.groupId, (groupVotes.get(s.groupId) ?? 0) + 1);
    } else if (rec.kind === SURFACE_CLASS.decalSet) decalSets++;
  }
  let groupId: number | undefined;
  let best = 0;
  for (const [g, n] of groupVotes)
    if (n > best) {
      best = n;
      groupId = g;
    }

  const impactTypes: Record<string, number> = {};
  const states = new Set<number>(); // distinct states the decal types resolve to
  for (const rec of r.records.values()) {
    if (rec.kind !== SURFACE_CLASS.impactFx) continue;
    impactFx++;
    const fx = parseImpactFx(rec.payload);
    if (!fx) continue;
    const sw = switches.get(fx.switchUid);
    const set = kindOf(fx.decalSetUid) === SURFACE_CLASS.decalSet ? r.records.get(fx.decalSetUid) : undefined;
    if (!sw || sw.groupId !== groupId || !set) continue;
    for (const decal of parseDecalSet(set.payload)) {
      const key = hex8(Number(decal & 0xffffffffn));
      // first entry wins: decal types are unique per FX entry in the current install
      if (impactTypes[key] === undefined) impactTypes[key] = sw.stateId;
    }
  }

  for (const v of Object.values(impactTypes)) states.add(v);

  // object sound components, indexed
  const objects: ObjectSoundComponent[] = [];
  const compIndex = new Map<bigint, number>();
  for (const [uid, rec] of r.records) {
    if (rec.kind !== SURFACE_CLASS.objectSound) continue;
    const slots = parseObjectSound(rec.payload);
    if (!slots.length) continue;
    compIndex.set(uid, objects.length);
    objects.push({ uid: uid.toString(16), slots });
  }
  // component sets → component indices
  const setComps = new Map<bigint, number[]>();
  let objectSets = 0;
  for (const [uid, rec] of r.records) {
    if (rec.kind !== SURFACE_CLASS.objectSoundSet) continue;
    objectSets++;
    const dv = view(rec.payload);
    const l: number[] = [];
    for (let i = 0; i + 8 <= rec.payload.length; i++) {
      const c = compIndex.get(dv.getBigUint64(i, true));
      if (c !== undefined && !l.includes(c)) l.push(c);
    }
    if (l.length) setComps.set(uid, l);
  }
  const entities: Record<string, number[]> = {};
  for (const [uid, refs] of r.entityRefs) {
    const l = new Set<number>();
    for (const ref of refs) {
      const c = compIndex.get(ref);
      if (c !== undefined) l.add(c);
      for (const x of setComps.get(ref) ?? []) l.add(x);
    }
    if (l.size) entities[uid.toString()] = [...l].sort((a, b) => a - b);
  }
  return {
    groupId,
    impactTypes,
    objects,
    entities,
    stats: { impactFx, soundSwitches, decalSets, states: states.size, objectSets },
  };
}

const RECORD_CLASSES = new Set<number>([
  SURFACE_CLASS.impactFx,
  SURFACE_CLASS.decalSet,
  SURFACE_CLASS.soundSwitch,
  SURFACE_CLASS.objectSound,
  SURFACE_CLASS.objectSoundSet,
]);
const REF_CLASSES = new Set<number>([SURFACE_CLASS.objectSound, SURFACE_CLASS.objectSoundSet]);

export interface ScanSurfacesOptions {
  /** Forge file filter (default `SURFACE_FORGES`). */
  forges?: (name: string) => boolean;
  signal?: AbortSignal;
  log?(msg: string): void;
  onForge?(done: number, total: number, name: string): void;
}

/**
 * Reads the impact FX / sound switch / decal set / object sound classes and the world entities' references
 * from the base + map forges and joins them. Entities are joined per forge against every record seen so far
 * (the base forge goes first, so map entities see base components as well as their own forge's).
 */
export function scanSurfaces(forge: Forge, opts: ScanSurfacesOptions = {}): SurfaceScan {
  const t0 = performance.now();
  const idx = forge.index;
  const filter = opts.forges ?? ((n: string) => SURFACE_FORGES.test(n));
  const names = idx.forges
    .map((f) => f.name)
    .filter(filter)
    .sort((a, b) =>
      a.toLowerCase() === 'datapc64.forge' ? -1 : b.toLowerCase() === 'datapc64.forge' ? 1 : a < b ? -1 : 1,
    );
  const records = new Map<bigint, { kind: number; payload: Uint8Array }>();
  const entityRefs = new Map<bigint, bigint[]>();
  let entitiesScanned = 0;
  names.forEach((name, n) => {
    if (opts.signal?.aborted) throw new Error('aborted');
    opts.onForge?.(n, names.length, name);
    const fi = idx.forgeIndexOf(name);
    if (fi < 0) return;
    const assets = new Set<number>();
    for (const e of idx.entriesOfForge(fi)) assets.add(idx.d.entryAsset[e]);
    const pending: { uid: bigint; payload: Uint8Array }[] = [];
    for (const a of assets) {
      let subs: SubFile[];
      try {
        subs = forge.reader.readAsset(a).subs;
      } catch {
        continue;
      }
      for (const s of subs) {
        if (RECORD_CLASSES.has(s.kind)) {
          if (!records.has(s.uid)) records.set(s.uid, { kind: s.kind, payload: s.payload.slice() });
        } else if (s.kind === SURFACE_CLASS.entity && !entityRefs.has(s.uid)) {
          entitiesScanned++;
          pending.push({ uid: s.uid, payload: s.payload.slice() });
        }
      }
    }
    // join this forge's entities (refs are u64 uids at any byte offset)
    for (const e of pending) {
      const dv = view(e.payload);
      let refs: bigint[] | undefined;
      for (let i = 0; i + 8 <= e.payload.length; i++) {
        const hi = dv.getUint32(i + 4, true);
        if (hi === 0 || hi > 0xff) continue;
        const v = dv.getBigUint64(i, true);
        const k = records.get(v)?.kind;
        if (k === undefined || !REF_CLASSES.has(k)) continue;
        refs ??= [];
        refs.push(v);
      }
      if (refs) entityRefs.set(e.uid, refs);
    }
  });
  const j = joinSurfaceRecords({ records, entityRefs });
  const out: SurfaceScan = {
    ...j,
    stats: { ...j.stats, forges: names.length, ms: Math.round(performance.now() - t0), entitiesScanned },
  };
  opts.log?.(
    `surfaces: ${names.length} forges in ${out.stats.ms} ms · ${Object.keys(out.impactTypes).length} impact types → ` +
      `${out.stats.states} material states (group ${out.groupId ?? '-'}) · ${out.objects.length} object sound components · ` +
      `${Object.keys(out.entities).length} entities`,
  );
  return out;
}
