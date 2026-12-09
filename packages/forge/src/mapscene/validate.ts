/**
 * MapScene manifest validator (run on every output, including the mock). Checks what the renderer's
 * mapLoader relies on: buffer files and sizes, view ranges and typed-array alignment, attribute sizes
 * per vertex format, index type/bounds, LOD/submesh ranges, instance matrices, texture files and the
 * exact mip byte size per format, id references, cells, floors and stats.
 */
import {
  type Box3,
  type BufferView,
  FLOOR_KEYS,
  type MapSceneManifest,
  type VertexAttribute,
  type VertexFormat,
} from '@r6/shared';
import { validateBreakables } from './breakables';
import { FORMAT_INFO, type SceneFiles, safeUri } from './files';
import { TEXTURE_KEYS } from './materials';
import { boxContains } from './math';
import { isBlockCompressed, mipByteLength, TEXTURE_FORMATS } from './textures';

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

export interface ValidateOptions {
  /** Read buffers to check index bounds, finite positions/matrices and mesh bounds (default true). */
  deep?: boolean;
  /** Stop collecting after this many errors (default 50). */
  maxErrors?: number;
}

const KINDS = ['static', 'breakable', 'prop', 'backdrop'];
const ALPHA = ['opaque', 'mask', 'blend'];
const ROLES = ['albedo', 'normal', 'spec', 'mask', 'detail', 'emissive', 'other'];

function finiteBox(b: Box3 | undefined): boolean {
  return (
    !!b &&
    Array.isArray(b.min) &&
    Array.isArray(b.max) &&
    b.min.length === 3 &&
    b.max.length === 3 &&
    [...b.min, ...b.max].every(Number.isFinite) &&
    b.min.every((v, i) => v <= b.max[i])
  );
}

export function validateMapScene(
  manifest: MapSceneManifest,
  files: SceneFiles,
  opts: ValidateOptions = {},
): ValidationResult {
  const deep = opts.deep ?? true;
  const maxErrors = opts.maxErrors ?? 50;
  const errors: string[] = [];
  const warnings: string[] = [];
  const err = (m: string) => {
    if (errors.length < maxErrors) errors.push(m);
  };
  const warn = (m: string) => {
    if (warnings.length < maxErrors) warnings.push(m);
  };
  const m = manifest;

  // header
  if (m.format !== 'r6-mapscene') err(`format ${m.format}`);
  if (m.version !== 1) err(`version ${m.version}`);
  if (m.frame !== 'replay-zup') err(`frame ${m.frame}`);
  if (typeof m.worldId !== 'string' || !/^\d+$/.test(m.worldId))
    err(`worldId ${m.worldId} not a decimal U64`);
  if (!m.source || typeof m.source.stamp !== 'string') err('source.stamp missing');
  else if (!Number.isInteger(m.source.textureTier) || m.source.textureTier < 0 || m.source.textureTier > 4)
    err(`source.textureTier ${m.source.textureTier}`);
  if (!finiteBox(m.bounds)) err('bounds not finite / min > max');
  for (const k of ['buffers', 'meshes', 'materials', 'textures', 'placements'] as const)
    if (!Array.isArray(m[k])) {
      err(`${k} is not an array`);
      return { ok: false, errors, warnings };
    }

  // buffers
  const bufSize: (number | undefined)[] = m.buffers.map((b, i) => {
    if (!safeUri(b.uri)) {
      err(`buffer ${i} uri ${b.uri} unsafe`);
      return undefined;
    }
    const s = files.size(b.uri);
    if (s === undefined) err(`buffer ${i} ${b.uri} missing`);
    else if (s !== b.byteLength) err(`buffer ${i} ${b.uri} is ${s} B, manifest says ${b.byteLength}`);
    return s;
  });
  const bufData: (Uint8Array | undefined)[] = deep ? m.buffers.map((b) => files.read(b.uri)) : [];

  const checkView = (v: BufferView, what: string, align: number): boolean => {
    if (!v || !Number.isInteger(v.buffer) || v.buffer < 0 || v.buffer >= m.buffers.length) {
      err(`${what}: buffer index ${v?.buffer} invalid`);
      return false;
    }
    if (
      !Number.isInteger(v.byteOffset) ||
      !Number.isInteger(v.byteLength) ||
      v.byteOffset < 0 ||
      v.byteLength < 0
    ) {
      err(`${what}: bad offset/length ${v.byteOffset}/${v.byteLength}`);
      return false;
    }
    const size = bufSize[v.buffer] ?? m.buffers[v.buffer].byteLength;
    if (v.byteOffset + v.byteLength > size) {
      err(`${what}: range ${v.byteOffset}+${v.byteLength} exceeds buffer ${v.buffer} (${size} B)`);
      return false;
    }
    if (v.byteOffset % align !== 0) {
      err(`${what}: offset ${v.byteOffset} not ${align}-byte aligned`);
      return false;
    }
    return true;
  };

  const dv = (v: BufferView): DataView | undefined => {
    const b = bufData[v.buffer];
    if (!b || v.byteOffset + v.byteLength > b.length) return undefined;
    return new DataView(b.buffer, b.byteOffset + v.byteOffset, v.byteLength);
  };

  // meshes
  const meshes = new Map<number, (typeof m.meshes)[number]>();
  const meshSlots = new Map<number, number>();
  const meshLod0Tris = new Map<number, number>();
  for (const mesh of m.meshes) {
    const w = `mesh ${mesh.id}`;
    if (!Number.isInteger(mesh.id)) err(`${w}: id not an integer`);
    if (meshes.has(mesh.id)) err(`${w}: duplicate id`);
    meshes.set(mesh.id, mesh);
    const vc = mesh.vertexCount;
    if (!Number.isInteger(vc) || vc <= 0) {
      err(`${w}: vertexCount ${vc}`);
      continue;
    }
    if (!finiteBox(mesh.bounds)) err(`${w}: bounds invalid`);
    const attrs = mesh.attributes ?? ({} as typeof mesh.attributes);
    if (!attrs.position) {
      err(`${w}: no position`);
      continue;
    }
    const allowed: Record<string, VertexFormat[]> = {
      position: ['f32x3'],
      normal: ['snorm8x4', 'f32x3'],
      tangent: ['snorm8x4'],
      uv0: ['f32x2', 'f16x2'],
      color: ['unorm8x4'],
    };
    for (const [name, a] of Object.entries(attrs) as [string, VertexAttribute | undefined][]) {
      if (!a) continue;
      const fi = FORMAT_INFO[a.format];
      if (!fi) {
        err(`${w}.${name}: unknown format ${a.format}`);
        continue;
      }
      if (allowed[name] && !allowed[name].includes(a.format))
        err(`${w}.${name}: format ${a.format} not readable by the loader for this attribute`);
      if (!checkView(a.view, `${w}.${name}`, fi.align)) continue;
      if (a.view.byteLength < vc * fi.bytes)
        err(`${w}.${name}: ${a.view.byteLength} B < ${vc} × ${fi.bytes}`);
    }
    // positions finite + inside bounds
    if (deep && attrs.position.format === 'f32x3' && finiteBox(mesh.bounds)) {
      const d = dv(attrs.position.view);
      if (d && d.byteLength >= vc * 12) {
        const eps =
          1e-3 + 1e-5 * Math.max(...mesh.bounds.max.map(Math.abs), ...mesh.bounds.min.map(Math.abs));
        let bad = 0;
        let outside = 0;
        for (let i = 0; i < vc; i++) {
          for (let c = 0; c < 3; c++) {
            const v = d.getFloat32((i * 3 + c) * 4, true);
            if (!Number.isFinite(v)) bad++;
            else if (v < mesh.bounds.min[c] - eps || v > mesh.bounds.max[c] + eps) outside++;
          }
        }
        if (bad) err(`${w}: ${bad} non-finite position components`);
        if (outside) err(`${w}: ${outside} position components outside bounds`);
      }
    }
    // index
    const it = mesh.index?.type;
    if (it !== 'u16' && it !== 'u32') {
      err(`${w}: index type ${it}`);
      continue;
    }
    const isz = it === 'u16' ? 2 : 4;
    if (it === 'u16' && vc > 65536) err(`${w}: u16 indices with ${vc} vertices`);
    if (!checkView(mesh.index.view, `${w}.index`, isz)) continue;
    if (mesh.index.view.byteLength % isz) err(`${w}.index: byteLength not a multiple of ${isz}`);
    const icount = Math.floor(mesh.index.view.byteLength / isz);
    if (deep) {
      const d = dv(mesh.index.view);
      if (d) {
        let maxIdx = -1;
        for (let i = 0; i < icount; i++) {
          const v = it === 'u16' ? d.getUint16(i * 2, true) : d.getUint32(i * 4, true);
          if (v > maxIdx) maxIdx = v;
        }
        if (maxIdx >= vc) err(`${w}.index: max index ${maxIdx} ≥ vertexCount ${vc}`);
      }
    }
    // lods
    if (!Array.isArray(mesh.lods) || !mesh.lods.length) {
      err(`${w}: no lods`);
      continue;
    }
    let slots = 0;
    let prevDist = 0;
    mesh.lods.forEach((lod, li) => {
      if (!Array.isArray(lod.submeshes)) {
        err(`${w}.lod${li}: submeshes missing`);
        return;
      }
      for (const sm of lod.submeshes) {
        if (!Number.isInteger(sm.start) || !Number.isInteger(sm.count) || sm.start < 0 || sm.count < 0)
          err(`${w}.lod${li}: submesh ${sm.start}/${sm.count} invalid`);
        else if (sm.start + sm.count > icount)
          err(`${w}.lod${li}: submesh ${sm.start}+${sm.count} exceeds ${icount} indices`);
        if (sm.count % 3) err(`${w}.lod${li}: submesh count ${sm.count} not a multiple of 3`);
        if (!Number.isInteger(sm.slot) || sm.slot < 0) err(`${w}.lod${li}: slot ${sm.slot}`);
        else slots = Math.max(slots, sm.slot + 1);
      }
      if (li === 0)
        meshLod0Tris.set(
          mesh.id,
          lod.submeshes.reduce((s, x) => s + x.count / 3, 0),
        );
      if (lod.maxDistance !== undefined) {
        if (!Number.isFinite(lod.maxDistance) || lod.maxDistance <= prevDist)
          err(`${w}.lod${li}: maxDistance ${lod.maxDistance} not increasing`);
        else prevDist = lod.maxDistance;
        if (li === mesh.lods.length - 1) warn(`${w}: last LOD has a maxDistance`);
      } else if (li < mesh.lods.length - 1) err(`${w}.lod${li}: only the last LOD may omit maxDistance`);
    });
    meshSlots.set(mesh.id, slots);
  }

  // textures
  const textures = new Set<number>();
  let textureBytes = 0;
  for (const t of m.textures) {
    const w = `texture ${t.id}`;
    if (!Number.isInteger(t.id) || textures.has(t.id)) err(`${w}: id invalid or duplicate`);
    textures.add(t.id);
    if (!TEXTURE_FORMATS.includes(t.format)) {
      err(`${w}: format ${t.format}`);
      continue;
    }
    if (t.role !== undefined && !ROLES.includes(t.role)) err(`${w}: role ${t.role}`);
    if (!safeUri(t.uri)) {
      err(`${w}: uri ${t.uri} unsafe`);
      continue;
    }
    const size = files.size(t.uri);
    if (size === undefined) {
      err(`${w}: ${t.uri} missing`);
      continue;
    }
    textureBytes += size;
    if (!Number.isInteger(t.width) || !Number.isInteger(t.height) || t.width <= 0 || t.height <= 0) {
      err(`${w}: size ${t.width}x${t.height}`);
      continue;
    }
    if (!t.mips?.length) {
      err(`${w}: no mips`);
      continue;
    }
    if (isBlockCompressed(t.format) && (t.width % 4 || t.height % 4))
      err(`${w}: ${t.format} level 0 ${t.width}x${t.height} not a multiple of 4 (WebGL)`);
    let pw = 0;
    let ph = 0;
    t.mips.forEach((mip, i) => {
      const ew = i === 0 ? t.width : Math.max(1, pw >> 1);
      const eh = i === 0 ? t.height : Math.max(1, ph >> 1);
      if (mip.width !== ew || mip.height !== eh)
        err(`${w}.mip${i}: ${mip.width}x${mip.height}, expected ${ew}x${eh}`);
      pw = mip.width;
      ph = mip.height;
      const exp = mipByteLength(t.format, mip.width, mip.height);
      if (mip.byteLength !== exp) err(`${w}.mip${i}: ${mip.byteLength} B, ${t.format} needs ${exp} B`);
      if (!Number.isInteger(mip.byteOffset) || mip.byteOffset < 0 || mip.byteOffset + mip.byteLength > size)
        err(`${w}.mip${i}: range ${mip.byteOffset}+${mip.byteLength} outside ${t.uri} (${size} B)`);
    });
    const last = t.mips[t.mips.length - 1];
    if (t.mips.length > 1 && (last.width > 1 || last.height > 1))
      warn(`${w}: partial mip chain (${t.mips.length} levels, last ${last.width}x${last.height})`);
  }

  // materials
  const materials = new Set<number>();
  for (const mat of m.materials) {
    const w = `material ${mat.id}`;
    if (!Number.isInteger(mat.id) || materials.has(mat.id)) err(`${w}: id invalid or duplicate`);
    materials.add(mat.id);
    for (const k of TEXTURE_KEYS) {
      const ref = mat[k];
      if (ref !== undefined && !textures.has(ref)) err(`${w}.${k}: texture ${ref} not in manifest`);
    }
    if (!Array.isArray(mat.color) || mat.color.length !== 4 || !mat.color.every(Number.isFinite))
      err(`${w}: color invalid`);
    if (!ALPHA.includes(mat.alphaMode)) err(`${w}: alphaMode ${mat.alphaMode}`);
    if (mat.alphaCutoff !== undefined && !(mat.alphaCutoff >= 0 && mat.alphaCutoff <= 1))
      err(`${w}: alphaCutoff ${mat.alphaCutoff}`);
    if (
      mat.emissiveColor !== undefined &&
      !(
        Array.isArray(mat.emissiveColor) &&
        mat.emissiveColor.length === 3 &&
        mat.emissiveColor.every((c) => Number.isFinite(c) && c >= 0)
      )
    )
      err(`${w}: emissiveColor invalid`);
    if (mat.depthWrite !== undefined && typeof mat.depthWrite !== 'boolean') err(`${w}: depthWrite invalid`);
    if (
      mat.polygonOffset !== undefined &&
      !(
        Array.isArray(mat.polygonOffset) &&
        mat.polygonOffset.length === 2 &&
        mat.polygonOffset.every(Number.isFinite)
      )
    )
      err(`${w}: polygonOffset invalid`);
  }

  // placements
  let instances = 0;
  let triangles = 0;
  m.placements.forEach((p, pi) => {
    const w = `placement ${pi}`;
    const mesh = meshes.get(p.mesh);
    if (!mesh) err(`${w}: mesh ${p.mesh} not in manifest`);
    if (!KINDS.includes(p.kind)) err(`${w}: kind ${p.kind}`);
    if (!Number.isInteger(p.count) || p.count < 1) {
      err(`${w}: count ${p.count}`);
      return;
    }
    instances += p.count;
    triangles += p.count * (meshLod0Tris.get(p.mesh) ?? 0);
    if (!Array.isArray(p.materials)) err(`${w}: materials missing`);
    else {
      for (const id of p.materials) if (!materials.has(id)) err(`${w}: material ${id} not in manifest`);
      const slots = meshSlots.get(p.mesh) ?? 0;
      if (p.materials.length < slots) warn(`${w}: ${p.materials.length} materials for ${slots} slots`);
    }
    if (p.breakableGroup !== undefined && p.kind !== 'breakable') warn(`${w}: breakableGroup on ${p.kind}`);
    if (p.entityUids && p.entityUids.length !== p.count) err(`${w}: entityUids length ≠ count`);
    if (p.entityUids?.some((u) => typeof u !== 'string' || !/^\d+$/.test(u))) err(`${w}: entityUids not U64`);
    if (!finiteBox(p.bounds)) err(`${w}: bounds invalid`);
    else if (finiteBox(m.bounds) && !boxContains(m.bounds, p.bounds, 0.01)) err(`${w}: bounds outside scene`);
    if (p.cell !== undefined && !(m.cells ?? []).some((c) => c.id === p.cell))
      err(`${w}: cell ${p.cell} unknown`);
    if (p.lodDistances !== undefined) {
      const ld = p.lodDistances;
      if (!Array.isArray(ld) || ld.length !== (mesh?.lods.length ?? 1) - 1)
        err(
          `${w}.lodDistances: ${Array.isArray(ld) ? ld.length : 'not an array'} for ${mesh?.lods.length} LODs`,
        );
      else if (ld.some((d, i) => !Number.isFinite(d) || d <= 0 || d < (ld[i - 1] ?? 0)))
        err(`${w}.lodDistances: not positive and increasing`);
    }
    if (!checkView(p.instances, `${w}.instances`, 4)) return;
    if (p.instances.byteLength < p.count * 64)
      err(`${w}.instances: ${p.instances.byteLength} B < ${p.count} × 64`);
    else if (deep) {
      const d = dv(p.instances);
      if (d) {
        let bad = 0;
        for (let i = 0; i < p.count * 16; i++) if (!Number.isFinite(d.getFloat32(i * 4, true))) bad++;
        if (bad) err(`${w}.instances: ${bad} non-finite matrix elements`);
      }
    }
  });

  // cells
  if (m.cells !== undefined) {
    if (!Array.isArray(m.cells)) err('cells is not an array');
    else {
      const ids = new Set<number>();
      const owner = new Map<number, number>();
      for (const c of m.cells) {
        if (!Number.isInteger(c.id) || ids.has(c.id)) err(`cell ${c.id}: id invalid or duplicate`);
        ids.add(c.id);
        if (!finiteBox(c.bounds)) err(`cell ${c.id}: bounds invalid`);
        for (const g of c.groups ?? []) {
          const p = m.placements[g];
          if (!p) {
            err(`cell ${c.id}: group ${g} out of range`);
            continue;
          }
          if (owner.has(g)) err(`cell ${c.id}: group ${g} already in cell ${owner.get(g)}`);
          owner.set(g, c.id);
          if (p.cell !== undefined && p.cell !== c.id) err(`cell ${c.id}: group ${g} says cell ${p.cell}`);
          if (finiteBox(c.bounds) && finiteBox(p.bounds) && !boxContains(c.bounds, p.bounds, 0.01))
            warn(`cell ${c.id}: group ${g} bounds exceed the cell bounds`);
        }
      }
      m.placements.forEach((p, i) => {
        if (p.cell !== undefined && owner.get(i) !== p.cell)
          err(`placement ${i}: not listed by cell ${p.cell}`);
      });
    }
  }

  // breakables + fragment groups (unit 34; scenes built before phase 4 have neither)
  validateBreakables(m, err, warn);

  // floors
  for (const f of m.floors ?? []) {
    if (!FLOOR_KEYS.includes(f.key)) err(`floor ${f.key}: unknown key`);
    if (!(Number.isFinite(f.zMin) && Number.isFinite(f.zMax) && f.zMin < f.zMax))
      err(`floor ${f.key}: z range`);
  }

  // stats
  const s = m.stats;
  if (!s) err('stats missing');
  else {
    if (s.meshes !== m.meshes.length) err(`stats.meshes ${s.meshes} ≠ ${m.meshes.length}`);
    if (s.textures !== m.textures.length) err(`stats.textures ${s.textures} ≠ ${m.textures.length}`);
    if (s.instances !== instances) err(`stats.instances ${s.instances} ≠ ${instances}`);
    if (s.textureBytes !== textureBytes) err(`stats.textureBytes ${s.textureBytes} ≠ ${textureBytes}`);
    if (s.triangles !== triangles) warn(`stats.triangles ${s.triangles} ≠ LOD0 instanced ${triangles}`);
  }

  return { ok: errors.length === 0, errors, warnings };
}

export class MapSceneValidationError extends Error {
  constructor(
    readonly worldId: string,
    readonly result: ValidationResult,
  ) {
    super(`mapscene ${worldId}: invalid output — ${result.errors.slice(0, 5).join('; ')}`);
    this.name = 'MapSceneValidationError';
  }
}

export function assertValidMapScene(
  manifest: MapSceneManifest,
  files: SceneFiles,
  opts?: ValidateOptions,
): ValidationResult {
  const r = validateMapScene(manifest, files, opts);
  if (!r.ok) throw new MapSceneValidationError(manifest.worldId, r);
  return r;
}
