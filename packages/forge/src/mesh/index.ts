/**
 * Mesh decoder: CompiledMeshObject 0xABEB2DFB / CompiledMesh 0xFC9E1595 → DecodedMesh
 * (map3d.md §2, characters.md §3; layout details in ./format.ts). OWNER: unit 10.
 *
 *   const mesh = await decodeMesh(forge, uid);          // undefined: unknown uid / not a mesh / malformed
 *   mesh.lods[0].submeshes → { start, count, slot }      // ranges into mesh.indices (degenerates stripped)
 *
 * Conventions: positions in mesh-local metres (replay frame, Z up); uv0/uv1 are GL-flipped (v' = 1 − v);
 * tangents are xyzw with w = handedness for the flipped UVs (bitangent = cross(n, t) · w).
 * Skinned meshes: joints are the stored *binding* bone indices (index into the 0x7DFEB735 skin binding's
 * bone records), 4 per vertex (top-4 for 8-influence meshes; all 8 in `joints8`/`weights8`). The mesh does
 * not know bone hashes, so `bonePalette` stays undefined — the character builder fills it from the binding.
 */
import type { DecodedMesh } from '../contracts';
import type { Forge } from '../core/forge';
import { type DecodedMeshEx, type DecodeMeshOptions, decodeMeshPayload, MeshDecodeError } from './decode';
import { MESH_OBJECT_KIND } from './format';

export {
  computeBounds,
  type DecodedMeshEx,
  type DecodedMeshInfo,
  type DecodeMeshOptions,
  decodeMeshPayload,
  MeshDecodeError,
  type MeshIsland,
} from './decode';
export {
  COMPILED_MESH_KIND,
  type CompiledMeshHeader,
  findLayout,
  MESH_OBJECT_KIND,
  parseMeshHeader,
  VERTEX_LAYOUTS,
  type VertexLayout,
} from './format';

const message = (e: unknown) => String(e instanceof Error ? e.message : e).slice(0, 80);

/**
 * Mesh payload by uid, or why not: 'missing' | 'not-mesh' | 'uid-mismatch' | 'read: …' (I/O or
 * decompression failure).
 *
 * The index stores sub-file numbers as u16, so in assets with > 65,535 sub-files `forge.read` can return
 * a different sub-file (known core bug, fixed at merge). The returned uid is checked and the right sub-file
 * is recovered from the asset's siblings when possible (`recovered: true`); otherwise 'uid-mismatch'.
 * The kind is taken from the verified sub-file, not from `forge.kindOf` (which can be wrong on first use).
 */
export function readMeshPayload(
  forge: Forge,
  uid: bigint,
): { payload: Uint8Array; recovered?: boolean } | { error: string } {
  try {
    if (!forge.has(uid)) return { error: 'missing' };
    const r = forge.read(uid);
    if (!r) return { error: 'missing' };
    const sub = r.uid === uid ? r : r.siblings?.find((s) => s.uid === uid);
    if (!sub) return { error: 'uid-mismatch' };
    if (sub.kind !== MESH_OBJECT_KIND) return { error: 'not-mesh' };
    return sub === r ? { payload: sub.payload } : { payload: sub.payload, recovered: true };
  } catch (e) {
    return { error: `read: ${message(e)}` };
  }
}

/** decodeMeshPayload without throwing: MeshDecodeError code (+ detail) or 'exception: …'. */
export function tryDecodeMeshPayload(
  payload: Uint8Array,
  uid: bigint,
  opts?: DecodeMeshOptions,
): { mesh: DecodedMeshEx } | { error: string; detail?: string } {
  try {
    return { mesh: decodeMeshPayload(payload, uid, opts) };
  } catch (e) {
    if (e instanceof MeshDecodeError) return { error: e.code, detail: e.message };
    return { error: `exception: ${message(e)}` };
  }
}

/**
 * Decode a mesh by uid. Returns undefined when the uid is unknown, is not a CompiledMeshObject, cannot
 * be read or is malformed (`readMeshPayload` + `tryDecodeMeshPayload` give the reason).
 */
export async function decodeMesh(
  forge: Forge,
  uid: bigint,
  opts?: DecodeMeshOptions,
): Promise<DecodedMesh | undefined> {
  return decodeMeshSync(forge, uid, opts);
}

/** Synchronous variant of `decodeMesh` returning the extended result (for workers / sweeps). */
export function decodeMeshSync(
  forge: Forge,
  uid: bigint,
  opts?: DecodeMeshOptions,
): DecodedMeshEx | undefined {
  const r = readMeshPayload(forge, uid);
  if (!('payload' in r)) return undefined;
  const d = tryDecodeMeshPayload(r.payload, uid, opts);
  return 'mesh' in d ? d.mesh : undefined;
}
