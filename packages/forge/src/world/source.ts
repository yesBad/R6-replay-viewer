/**
 * Minimal resource access used by the world walker, so it runs on the real install (`Forge`) and on
 * synthetic in-memory resources in tests.
 */
import type { Forge } from '../core/forge';
import { KIND } from './kinds';

export interface WorldResource {
  kind: number;
  /** Sub-file payload (starts with the repeated kind). */
  payload: Uint8Array;
  /** Forge file the resource was read from. */
  forge: string;
}

export interface WorldSource {
  read(uid: bigint): WorldResource | undefined;
  has(uid: bigint): boolean;
  /** Kind of a uid; may answer without reading (e.g. from the forge name). 0 = known but irrelevant. */
  kindOf(uid: bigint): number | undefined;
  /** Forge holding the uid (preferred location). */
  forgeOf(uid: bigint): string | undefined;
}

/** Mesh banks only hold CompiledMeshObjects: answer without decompressing (they are large). */
const MESH_FORGE = /_mesh\.forge$/i;
/** Forges that never hold placement resources: skip reading them during reference classification. */
const IRRELEVANT_FORGE = /(?:textures\d|meshshape|gidata|sound|wem|soundbank|_bnk_.*audio)/i;

/**
 * Exact-uid read. Workaround for the core index storing sub-file numbers as u16 (assets with more than
 * 65,535 sub-files resolve to the wrong sibling): if the returned sub-file's uid differs from the one
 * asked for, look it up by uid among the same asset's sub-files. Remove once core is fixed.
 */
export function readExact(
  forge: Forge,
  uid: bigint,
): { kind: number; payload: Uint8Array; forge: string } | undefined {
  const r = forge.read(uid);
  if (!r) return undefined;
  if (r.uid === uid) return { kind: r.kind, payload: r.payload, forge: r.location.forgeName };
  const sub = r.siblings.find((s) => s.uid === uid);
  return sub ? { kind: sub.kind, payload: sub.payload, forge: r.location.forgeName } : undefined;
}

/** Adapter over the real install. Caches kinds; never decompresses mesh-bank or texture assets. */
export function forgeWorldSource(forge: Forge): WorldSource {
  const kinds = new Map<bigint, number>();
  const forges = new Map<bigint, string | undefined>();
  const forgeOf = (uid: bigint): string | undefined => {
    if (forges.has(uid)) return forges.get(uid);
    const name = forge.index.locate(uid)?.forgeName;
    forges.set(uid, name);
    return name;
  };
  const read = (uid: bigint): WorldResource | undefined => {
    const r = readExact(forge, uid);
    if (r) kinds.set(uid, r.kind);
    return r;
  };
  return {
    has: (uid) => forge.index.has(uid),
    forgeOf,
    read,
    kindOf: (uid) => {
      const k = kinds.get(uid);
      if (k !== undefined) return k;
      const name = forgeOf(uid);
      if (name === undefined) return undefined;
      let kind: number | undefined;
      if (MESH_FORGE.test(name)) kind = KIND.MESH;
      else if (IRRELEVANT_FORGE.test(name)) kind = 0;
      else kind = read(uid)?.kind;
      if (kind !== undefined) kinds.set(uid, kind);
      return kind;
    },
  };
}

/** In-memory source (tests / synthetic worlds). */
export function memoryWorldSource(
  resources: Iterable<[bigint, { kind: number; payload: Uint8Array; forge?: string }]>,
): WorldSource {
  const map = new Map<bigint, WorldResource>();
  for (const [uid, r] of resources)
    map.set(uid, { kind: r.kind, payload: r.payload, forge: r.forge ?? 'memory.forge' });
  return {
    has: (uid) => map.has(uid),
    read: (uid) => map.get(uid),
    kindOf: (uid) => map.get(uid)?.kind,
    forgeOf: (uid) => map.get(uid)?.forge,
  };
}
