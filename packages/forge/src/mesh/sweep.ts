/** Mesh-bank enumeration and decode sweeps (stats for the CLI and the real-data tests). */
import type { Forge } from '../core/forge';
import type { ForgeIndex } from '../core/forgeIndex';
import type { DecodedMeshEx, DecodeMeshOptions } from './decode';
import { type CompiledMeshHeader, parseMeshHeader } from './format';
import { readMeshPayload, tryDecodeMeshPayload } from './index';

/** `*_bnk_*mesh.forge` (render-mesh banks; not the `meshshape` collision banks). */
export function isMeshBankForge(name: string): boolean {
  const n = name.toLowerCase();
  return /_bnk_.*mesh\.forge$/.test(n) && !n.includes('meshshape');
}

/**
 * Unique uids stored in the mesh banks, ordered by (forge, asset) so that sequential decoding keeps the
 * reader's asset LRU hot. Every entry of these forges is a CompiledMeshObject in the current install.
 */
export function listMeshUids(
  index: ForgeIndex,
  filter: (forgeName: string) => boolean = isMeshBankForge,
): bigint[] {
  const { entryAsset, assetForge } = index.d;
  const forges = new Set<number>();
  index.forges.forEach((f, i) => {
    if (filter(f.name)) forges.add(i);
  });
  const entries: number[] = [];
  for (let e = 0; e < entryAsset.length; e++) if (forges.has(assetForge[entryAsset[e]])) entries.push(e);
  entries.sort((a, b) => entryAsset[a] - entryAsset[b] || a - b);
  const seen = new Set<bigint>();
  const out: bigint[] = [];
  for (const e of entries) {
    const uid = index.uidAt(e);
    if (seen.has(uid)) continue;
    seen.add(uid);
    out.push(uid);
  }
  return out;
}

/** `n` uids spread evenly over `uids` (all when n ≥ length). */
export function spread<T>(uids: T[], n: number): T[] {
  if (n >= uids.length) return uids.slice();
  const out: T[] = [];
  for (let k = 0; k < n; k++) out.push(uids[Math.floor((k * uids.length) / n)]);
  return out;
}

export interface LayoutStats {
  layout: string;
  count: number;
  vertices: number;
  lod0Triangles: number;
  examples: string[];
}

export interface MeshSweepStats {
  requested: number;
  decoded: number;
  notMesh: number;
  missing: number;
  failed: Record<string, number>;
  /** Key `format/stride/version`. */
  layouts: Record<string, LayoutStats>;
  /** Unknown vertex formats (decoded with a guessed positions-only layout), key `format/stride`. */
  unknownLayouts: Record<string, number>;
  strides: Record<string, number>;
  vertices: number;
  lod0Triangles: number;
  allLodTriangles: number;
  lodHistogram: Record<string, number>;
  maxIslands: number;
  /** Source triangles with an index ≥ vertexCount (dropped by the decoder). */
  outOfRangeTriangles: number;
  meshesWithOutOfRange: number;
  /** Independent check of the decoder output (indices / submesh ranges); expected 0. */
  badOutputMeshes: number;
  /** Rejected by `accept` (not decoded). */
  skipped: number;
  /** Reader returned another sub-file (u16 sub-index core bug) and no sibling matched the uid. */
  uidMismatch: number;
  /** Reader returned another sub-file; the right one was found among the asset's siblings. */
  recoveredSubfiles: number;
  degenerateTriangles: number;
  islandRangeViolations: number;
  unreferencedTriangles: number;
  nonFiniteBounds: number;
  maxExtent: number;
  skinned: number;
  influences8: number;
  weightSumErrors: number;
  zeroWeightVertices: number;
  paletteMisses: number;
  maxJoint: number;
  withUv1: number;
  withColors: number;
  warnings: Record<string, number>;
  ms: number;
}

export interface SweepOptions {
  decode?: DecodeMeshOptions;
  onProgress?: (done: number, total: number) => void;
  /** Called for every decoded mesh (e.g. to pick preview candidates). */
  onMesh?: (mesh: DecodedMeshEx) => void;
  /** Header prefilter: meshes it rejects are not decoded (counted in `skipped`). */
  accept?: (h: CompiledMeshHeader) => boolean;
  /** Checked before each uid; true stops the sweep early. */
  stop?: () => boolean;
  examplesPerLayout?: number;
}

export function emptySweepStats(requested = 0): MeshSweepStats {
  return {
    requested,
    decoded: 0,
    notMesh: 0,
    missing: 0,
    failed: {},
    layouts: {},
    unknownLayouts: {},
    strides: {},
    vertices: 0,
    lod0Triangles: 0,
    allLodTriangles: 0,
    lodHistogram: {},
    maxIslands: 0,
    outOfRangeTriangles: 0,
    meshesWithOutOfRange: 0,
    badOutputMeshes: 0,
    skipped: 0,
    uidMismatch: 0,
    recoveredSubfiles: 0,
    degenerateTriangles: 0,
    islandRangeViolations: 0,
    unreferencedTriangles: 0,
    nonFiniteBounds: 0,
    maxExtent: 0,
    skinned: 0,
    influences8: 0,
    weightSumErrors: 0,
    zeroWeightVertices: 0,
    paletteMisses: 0,
    maxJoint: 0,
    withUv1: 0,
    withColors: 0,
    warnings: {},
    ms: 0,
  };
}

const inc = (r: Record<string, number>, k: string, n = 1) => {
  r[k] = (r[k] ?? 0) + n;
};

/** Fold one decoded mesh into the stats. */
export function addMeshStats(s: MeshSweepStats, m: DecodedMeshEx, examplesPerLayout = 3): void {
  const info = m.info;
  s.decoded++;
  const key = `${info.format}/${info.stride}/${info.version}`;
  const tri0 = m.lods[0]?.submeshes.reduce((a, x) => a + x.count / 3, 0) ?? 0;
  let L = s.layouts[key];
  if (!L) {
    L = { layout: info.layout, count: 0, vertices: 0, lod0Triangles: 0, examples: [] };
    s.layouts[key] = L;
  }
  L.count++;
  L.vertices += m.vertexCount;
  L.lod0Triangles += tri0;
  if (L.examples.length < examplesPerLayout) L.examples.push(m.uid.toString());
  if (info.guessed) inc(s.unknownLayouts, `${info.format}/${info.stride}`);
  inc(s.strides, String(info.stride));
  s.vertices += m.vertexCount;
  s.lod0Triangles += tri0;
  s.allLodTriangles += m.indices.length / 3;
  inc(s.lodHistogram, String(info.lodCount));
  s.maxIslands = Math.max(s.maxIslands, info.islandCount);
  s.outOfRangeTriangles += info.outOfRangeTriangles;
  if (info.outOfRangeTriangles) s.meshesWithOutOfRange++;
  s.degenerateTriangles += info.degenerateTriangles;
  s.islandRangeViolations += info.islandRangeViolations;
  s.unreferencedTriangles += info.unreferencedTriangles;
  // independent check of the emitted index buffer and submesh ranges (expected 0)
  let bad = false;
  for (let i = 0; i < m.indices.length && !bad; i++) if (m.indices[i] >= m.vertexCount) bad = true;
  for (const l of m.lods)
    for (const sm of l.submeshes) if (sm.start + sm.count > m.indices.length || sm.count % 3) bad = true;
  if (bad) s.badOutputMeshes++;
  const ext = Math.max(
    m.bounds.max[0] - m.bounds.min[0],
    m.bounds.max[1] - m.bounds.min[1],
    m.bounds.max[2] - m.bounds.min[2],
  );
  if (!Number.isFinite(ext) || info.warnings.includes('non-finite positions')) s.nonFiniteBounds++;
  else s.maxExtent = Math.max(s.maxExtent, ext);
  if (m.uv1) s.withUv1++;
  if (m.colors) s.withColors++;
  if (m.joints && m.weights) {
    s.skinned++;
    if (info.influences === 8) s.influences8++;
    s.zeroWeightVertices += info.zeroWeightVertices;
    s.paletteMisses += info.paletteMisses;
    for (let i = 0; i < m.vertexCount; i++) {
      const w = m.weights;
      const sum = w[i * 4] + w[i * 4 + 1] + w[i * 4 + 2] + w[i * 4 + 3];
      if (Math.abs(sum - 1) > 0.01) s.weightSumErrors++;
      for (let c = 0; c < 4; c++)
        if (w[i * 4 + c] > 0) s.maxJoint = Math.max(s.maxJoint, m.joints[i * 4 + c]);
    }
  }
  for (const w of info.warnings) inc(s.warnings, w.replace(/\d+/g, '#'));
}

/** Decode `uids` and gather statistics. Never throws for bad payloads (counted in `failed`). */
export function sweepMeshes(forge: Forge, uids: bigint[], opts: SweepOptions = {}): MeshSweepStats {
  const s = emptySweepStats(uids.length);
  const t0 = performance.now();
  let k = 0;
  for (; k < uids.length; k++) {
    if (opts.stop?.()) break;
    if (opts.onProgress && k % 500 === 0) opts.onProgress(k, uids.length);
    const uid = uids[k];
    const r = readMeshPayload(forge, uid);
    if (!('payload' in r)) {
      if (r.error === 'missing') s.missing++;
      else if (r.error === 'not-mesh') s.notMesh++;
      else if (r.error === 'uid-mismatch') s.uidMismatch++;
      else inc(s.failed, r.error);
      continue;
    }
    if (r.recovered) s.recoveredSubfiles++;
    if (opts.accept) {
      const h = parseMeshHeader(r.payload);
      if (typeof h !== 'string' && !opts.accept(h)) {
        s.skipped++;
        continue;
      }
    }
    const d = tryDecodeMeshPayload(r.payload, uid, opts.decode);
    if (!('mesh' in d)) {
      inc(s.failed, d.error);
      if (d.error === 'unknown-layout' && d.detail) inc(s.unknownLayouts, d.detail);
      continue;
    }
    addMeshStats(s, d.mesh, opts.examplesPerLayout);
    opts.onMesh?.(d.mesh);
  }
  opts.onProgress?.(k, uids.length);
  s.ms = Math.round(performance.now() - t0);
  return s;
}

/** Human-readable multi-line summary. */
export function formatSweepStats(s: MeshSweepStats): string {
  const lines: string[] = [];
  const failed = Object.values(s.failed).reduce((a, b) => a + b, 0);
  lines.push(
    `meshes: ${s.requested} requested, ${s.decoded} decoded, ${failed} failed, ${s.notMesh} not-mesh, ${s.missing} missing in ${s.ms} ms`,
  );
  lines.push(
    `indices: ${s.outOfRangeTriangles} out-of-range triangles (${s.meshesWithOutOfRange} meshes), ${s.badOutputMeshes} bad-output meshes, ${s.degenerateTriangles} degenerate stripped, ${s.islandRangeViolations} island-range violations, ${s.unreferencedTriangles} unreferenced`,
  );
  lines.push(
    `reader: ${s.uidMismatch} uid-mismatch (wrong sub-file, unrecovered), ${s.recoveredSubfiles} recovered from siblings`,
  );
  if (s.skipped) lines.push(`skipped by header filter: ${s.skipped}`);
  lines.push(
    `geometry: ${s.vertices} vertices, ${s.lod0Triangles} LOD0 tris, ${s.allLodTriangles} all-LOD tris, max extent ${s.maxExtent.toFixed(1)} m, ${s.nonFiniteBounds} non-finite`,
  );
  lines.push(`lods: ${JSON.stringify(s.lodHistogram)}  max islands ${s.maxIslands}`);
  lines.push(`strides: ${JSON.stringify(s.strides)}`);
  lines.push(
    `skinned: ${s.skinned} (${s.influences8} × 8 influences), weight-sum errors ${s.weightSumErrors}, zero-weight vertices ${s.zeroWeightVertices}, palette misses ${s.paletteMisses}, max joint ${s.maxJoint}`,
  );
  lines.push(`uv1: ${s.withUv1}  vertex colours (non-white): ${s.withColors}`);
  lines.push('layouts (format/stride/version):');
  for (const [k, v] of Object.entries(s.layouts).sort((a, b) => b[1].count - a[1].count))
    lines.push(
      `  ${k.padEnd(10)} ${v.layout.padEnd(14)} ${String(v.count).padStart(6)} meshes ${String(v.vertices).padStart(10)} verts ${String(v.lod0Triangles).padStart(10)} LOD0 tris  e.g. ${v.examples.join(' ')}`,
    );
  const unk = Object.entries(s.unknownLayouts);
  lines.push(
    `unknown layouts (format/stride): ${unk.length ? unk.map(([k, v]) => `${k}×${v}`).join(' ') : 'none'}`,
  );
  if (failed) lines.push(`failures: ${JSON.stringify(s.failed)}`);
  const warn = Object.entries(s.warnings);
  if (warn.length) lines.push(`warnings: ${warn.map(([k, v]) => `${k} ×${v}`).join('; ')}`);
  return lines.join('\n');
}
