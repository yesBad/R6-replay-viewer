/**
 * Material resolution sweep for a map (CLI `material --sweep`, R6_REAL tests). Collects the map's
 * material uids from unit 09's placements, or — while those are unavailable — from a light scan of the
 * map forge's entities (0x3ADFCF6C → mesh wrappers 0x7DFEB735 material lists + direct material refs).
 */
import type { MaterialDef } from '../contracts';
import { view } from '../core/bytes';
import type { Forge } from '../core/forge';
import { catalogueMapForges, readMapPlacements } from '../world';
import { formatInfo } from './formats';
import {
  KIND_ENTITY,
  KIND_MATERIAL,
  KIND_MESH_WRAPPER,
  KIND_TEXTURE_MAP,
  parseTextureMapHeader,
  ROLE_NAMES,
} from './layout';
import { type ResolveStats, resolveMaterial } from './material';
import { forgeSource } from './source';
import { resolveTextureMap } from './texture';

export interface MapMaterials {
  worldId: string;
  via: 'placements' | 'entity-scan';
  forges: string[];
  uids: bigint[];
  wrappers?: number;
  entities?: number;
}

/** Material uids referenced by a map (world id = replay worldid). */
export async function collectMapMaterials(forge: Forge, worldId: string): Promise<MapMaterials> {
  try {
    const pl = await readMapPlacements(forge, worldId);
    if (pl.instances.length) {
      const set = new Set<bigint>();
      for (const i of pl.instances) for (const m of i.materialUids) if (m) set.add(m);
      return { worldId, via: 'placements', forges: pl.forges, uids: [...set] };
    }
  } catch {
    // fall through to the entity scan
  }
  const info = catalogueMapForges(forge).find((m) => m.worldId === worldId);
  const forges = info?.forges ?? [];
  const src = forgeSource(forge);
  const wrappers = new Set<bigint>();
  const set = new Set<bigint>();
  let entities = 0;
  for (const name of forges) {
    const fi = forge.index.forgeIndexOf(name);
    if (fi < 0) continue;
    const assets = new Set<number>();
    for (const e of forge.index.entriesOfForge(fi)) assets.add(forge.index.d.entryAsset[e]);
    for (const a of assets) {
      let subs: ReturnType<Forge['reader']['readAsset']>['subs'];
      try {
        subs = forge.reader.readAsset(a).subs;
      } catch {
        continue;
      }
      for (const s of subs) {
        if (s.kind !== KIND_ENTITY) continue;
        entities++;
        for (const r of forge.reader.scanRefs(s.payload, { exclude: s.uid })) {
          const k = src.kindOf(r.uid);
          if (k === KIND_MESH_WRAPPER) wrappers.add(r.uid);
          else if (k === KIND_MATERIAL) set.add(r.uid);
        }
      }
    }
  }
  for (const w of wrappers) {
    const p = src.read(w, KIND_MESH_WRAPPER)?.payload;
    if (!p || p.length < 33) continue;
    const d = view(p);
    const n = d.getUint32(29, true);
    if (n > 64 || 33 + n * 8 > p.length) continue;
    for (let i = 0; i < n; i++) {
      const m = d.getBigUint64(33 + i * 8, true);
      if (m) set.add(m);
    }
  }
  return { worldId, via: 'entity-scan', forges, uids: [...set], wrappers: wrappers.size, entities };
}

export interface MaterialSweep {
  total: number;
  notMaterial: number;
  /** Role-0 albedo resolved to an existing TextureMap. */
  albedo: number;
  /** No role-0 texture; albedo falls back to the emissive map. */
  albedoFromEmissive: number;
  /** No texture at all (constant colour materials). */
  colourOnly: number;
  /** Has texture refs but no albedo/emissive. */
  noAlbedo: number;
  normal: number;
  alphaModes: Record<string, number>;
  hints: Record<string, number>;
  doubleSided: number;
  shaderClasses: Record<string, number>;
  /** TextureMap header format per role (e.g. normal: { bc5: 120 }). */
  formatsByRole: Record<string, Record<string, number>>;
  textureMaps: number;
  /** With `deep`: texture maps whose chain assembled at `tier` (and failures). */
  assembled?: { ok: number; failed: number; tier: number; bytes: number; byTier: Record<string, number> };
  records: ResolveStats;
  ms: number;
  /** Materials without albedo (first 50, hex) for inspection. */
  samplesNoAlbedo: string[];
  /**
   * Core u16 sub-index bug (> 65,535 sub-files per asset): materials whose resolution hit a read that
   * returned another uid's sub-file, how many of those still resolved a role-0 albedo after the sibling
   * recovery, and the raw read counters.
   */
  subIndexBug: { materials: number; materialsWithAlbedo: number; reads: number; recovered: number };
}

const inc = (o: Record<string, number>, k: string) => {
  o[k] = (o[k] ?? 0) + 1;
};

/** Resolve every material and tally resolution rates. `deep` also assembles every texture at `tier`. */
export async function sweepMaterials(
  forge: Forge,
  uids: bigint[],
  opts: {
    deep?: boolean;
    tier?: number;
    onMaterial?: (uid: bigint, def: MaterialDef | undefined) => void;
  } = {},
): Promise<MaterialSweep> {
  const t0 = performance.now();
  const src = forgeSource(forge);
  const stats: ResolveStats = { records: 0, emptyRecords: 0, unresolvedSpecs: 0 };
  const s: MaterialSweep = {
    total: uids.length,
    notMaterial: 0,
    albedo: 0,
    albedoFromEmissive: 0,
    colourOnly: 0,
    noAlbedo: 0,
    normal: 0,
    alphaModes: {},
    hints: {},
    doubleSided: 0,
    shaderClasses: {},
    formatsByRole: {},
    textureMaps: 0,
    records: stats,
    ms: 0,
    samplesNoAlbedo: [],
    subIndexBug: { materials: 0, materialsWithAlbedo: 0, reads: 0, recovered: 0 },
  };
  const diag = src.diagnostics ?? { subUidMismatch: 0, recovered: 0 };
  const maps = new Map<bigint, number>(); // map uid → role
  for (const uid of uids) {
    const before = diag.subUidMismatch;
    const def = resolveMaterial(src, uid, stats);
    opts.onMaterial?.(uid, def);
    if (diag.subUidMismatch > before) {
      s.subIndexBug.materials++;
      if (def?.albedo && !def.albedoFromEmissive) s.subIndexBug.materialsWithAlbedo++;
    }
    if (!def) {
      s.notMaterial++;
      continue;
    }
    if (def.albedo && !def.albedoFromEmissive) s.albedo++;
    else if (def.albedoFromEmissive) s.albedoFromEmissive++;
    else if (!def.textures?.length) s.colourOnly++;
    else s.noAlbedo++;
    if (!def.albedo && s.samplesNoAlbedo.length < 50) s.samplesNoAlbedo.push(`0x${uid.toString(16)}`);
    if (def.normal) s.normal++;
    inc(s.alphaModes, def.alphaMode);
    if (def.hint) inc(s.hints, def.hint);
    if (def.doubleSided) s.doubleSided++;
    inc(s.shaderClasses, String(def.shaderClass ?? 'none'));
    for (const r of def.textures ?? []) if (!maps.has(r.map)) maps.set(r.map, r.role);
  }
  s.textureMaps = maps.size;
  for (const [map, role] of maps) {
    const r = src.read(map, KIND_TEXTURE_MAP);
    const h = r && parseTextureMapHeader(r.payload);
    const roleName = ROLE_NAMES[role] ?? `role${role}`;
    s.formatsByRole[roleName] ??= {};
    inc(
      s.formatsByRole[roleName],
      h ? (formatInfo(h.formatCode)?.format ?? `code${h.formatCode}`) : 'missing',
    );
  }
  if (opts.deep) {
    const tier = opts.tier ?? 0;
    const a = { ok: 0, failed: 0, tier, bytes: 0, byTier: {} as Record<string, number> };
    for (const map of maps.keys()) {
      const t = resolveTextureMap(src, map, tier);
      if (!t) {
        a.failed++;
        continue;
      }
      a.ok++;
      a.bytes += t.data.length;
      inc(a.byTier, String(t.tier));
    }
    s.assembled = a;
  }
  s.subIndexBug.reads = diag.subUidMismatch;
  s.subIndexBug.recovered = diag.recovered;
  s.ms = Math.round(performance.now() - t0);
  return s;
}
