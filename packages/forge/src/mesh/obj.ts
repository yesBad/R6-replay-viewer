/** Wavefront OBJ export of a DecodedMesh (debug/preview; one group per submesh, `usemtl slot<k>`). */
import type { DecodedMesh } from '../contracts';

export interface ObjOptions {
  /** LOD to export (default 0). */
  lod?: number;
  /** Comment lines written at the top. */
  comments?: string[];
}

export function meshToObj(mesh: DecodedMesh, opts: ObjOptions = {}): string {
  const lod = Math.min(opts.lod ?? 0, mesh.lods.length - 1);
  const out: string[] = [];
  for (const c of opts.comments ?? []) out.push(`# ${c}`);
  out.push(`# uid ${mesh.uid} vertices ${mesh.vertexCount} lod ${lod}/${mesh.lods.length}`);
  const p = mesh.positions;
  const f = (x: number) => (Number.isFinite(x) ? Number(x.toFixed(6)).toString() : '0');
  for (let i = 0; i < mesh.vertexCount; i++)
    out.push(`v ${f(p[i * 3])} ${f(p[i * 3 + 1])} ${f(p[i * 3 + 2])}`);
  const uv = mesh.uv0;
  if (uv) for (let i = 0; i < mesh.vertexCount; i++) out.push(`vt ${f(uv[i * 2])} ${f(uv[i * 2 + 1])}`);
  const n = mesh.normals;
  if (n)
    for (let i = 0; i < mesh.vertexCount; i++)
      out.push(`vn ${f(n[i * 3])} ${f(n[i * 3 + 1])} ${f(n[i * 3 + 2])}`);
  const ref = (i: number) => {
    const k = i + 1;
    if (uv && n) return `${k}/${k}/${k}`;
    if (uv) return `${k}/${k}`;
    if (n) return `${k}//${k}`;
    return `${k}`;
  };
  const subs = mesh.lods[lod]?.submeshes ?? [];
  subs.forEach((s, k) => {
    out.push(`g lod${lod}_part${k}`, `usemtl slot${s.slot}`);
    for (let i = s.start; i + 2 < s.start + s.count; i += 3)
      out.push(`f ${ref(mesh.indices[i])} ${ref(mesh.indices[i + 1])} ${ref(mesh.indices[i + 2])}`);
  });
  out.push('');
  return out.join('\n');
}
