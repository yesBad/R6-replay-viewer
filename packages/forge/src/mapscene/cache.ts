/**
 * MapScene cache: `<cacheDir>/mapscene/<worldId>/cache.json` records the build version, the source
 * (decoder) version, the options hash and size+mtime of every forge that holds a resource the build
 * looked up (placements' forges + the forge of every mesh, material and texture uid, resolved or not).
 * A scene is fresh when all of them still match, the install's forge set is unchanged and the
 * manifest + files pass a shallow validation. Degraded builds (empty, or every material unresolved)
 * are never cached, so a scene built against stubbed/broken decoders is rebuilt once they work.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MapSceneManifest } from '@r6/shared';
import { filesFromDir, readManifest } from './files';
import type { ForgeStat, MapSceneBuildReport, MapSceneSource, ResolvedBuildOptions } from './types';
import { validateMapScene } from './validate';

/**
 * Bump when the output changes for identical input (2: D3D-convention UVs, material render state;
 * 3: helper volumes dropped; 4: per-mesh openEdges; 5: `breakables` + hidden `fragment` groups, breakables
 * instanced across objects (unit 34)).
 */
export const MAPSCENE_BUILD_VERSION = 11; // 11: optional World layers (`layers`, `layerSources`, unit 135); 10: the game's LOD switch distances (`lodDistances`); 6: per-instance tint variants (unit 37 tint records); 7: emissive strength and weight (unit 65); 8: scene-referred emissive strength (unit 66); 9: scene emission measured in the GI bake (unit 69)
export const CACHE_FILE = 'cache.json';

export interface ForgeStamp extends ForgeStat {
  name: string;
}

export interface MapSceneCacheInfo {
  format: 'r6-mapscene-cache';
  buildVersion: number;
  sourceVersion?: string;
  worldId: string;
  stamp: string;
  optionsHash: string;
  forgeSet?: string;
  forges: ForgeStamp[];
  builtAt: string;
  report?: MapSceneBuildReport;
}

function sha1(s: string): string {
  return createHash('sha1').update(s).digest('hex');
}

export function optionsHash(o: ResolvedBuildOptions): string {
  return sha1(JSON.stringify(o)).slice(0, 16);
}

export function forgeSetHash(names: string[] | undefined): string | undefined {
  if (!names) return undefined;
  const sorted = names.map((n) => n.toLowerCase()).sort();
  return sha1(sorted.join('\n')).slice(0, 16);
}

export function computeStamp(
  worldId: string,
  optsHash: string,
  forges: ForgeStamp[],
  forgeSet: string | undefined,
  sourceVersion: string | undefined,
): string {
  const f = [...forges]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((x) => `${x.name}:${x.size}:${x.mtimeMs}`);
  return sha1(
    JSON.stringify({ v: MAPSCENE_BUILD_VERSION, sv: sourceVersion, worldId, optsHash, f, forgeSet }),
  ).slice(0, 20);
}

/** Current stamps for the given forge names, or undefined when any is unknown / missing. */
export function stampForges(source: MapSceneSource, names: Iterable<string>): ForgeStamp[] | undefined {
  if (!source.forgeStat) return undefined;
  const out: ForgeStamp[] = [];
  for (const name of [...new Set(names)].sort()) {
    const st = source.forgeStat(name);
    if (!st) return undefined;
    out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
  }
  return out;
}

export function readCacheInfo(dir: string): MapSceneCacheInfo | undefined {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dir, CACHE_FILE), 'utf8')) as MapSceneCacheInfo;
    return j.format === 'r6-mapscene-cache' ? j : undefined;
  } catch {
    return undefined;
  }
}

export type Freshness =
  | { fresh: true; manifest: MapSceneManifest; info: MapSceneCacheInfo }
  | { fresh: false; reason: string };

export function checkFresh(
  dir: string,
  worldId: string,
  optsHash: string,
  source: MapSceneSource,
): Freshness {
  const info = readCacheInfo(dir);
  if (!info) return { fresh: false, reason: 'no cache.json' };
  if (info.buildVersion !== MAPSCENE_BUILD_VERSION) return { fresh: false, reason: 'build version' };
  if (info.sourceVersion !== source.version) return { fresh: false, reason: 'decoder version' };
  if (info.worldId !== worldId) return { fresh: false, reason: 'worldId' };
  if (info.optionsHash !== optsHash) return { fresh: false, reason: 'options changed' };
  if (info.forgeSet !== forgeSetHash(source.forgeNames?.()))
    return { fresh: false, reason: 'forge set changed' };
  if (!source.forgeStat) return { fresh: false, reason: 'no forge stats' };
  for (const f of info.forges) {
    const c = source.forgeStat(f.name);
    if (!c || c.size !== f.size || c.mtimeMs !== f.mtimeMs)
      return { fresh: false, reason: `${f.name} changed` };
  }
  const manifest = readManifest(dir);
  if (!manifest) return { fresh: false, reason: 'no manifest' };
  if (manifest.source?.stamp !== info.stamp) return { fresh: false, reason: 'manifest stamp' };
  const v = validateMapScene(manifest, filesFromDir(dir), { deep: false, maxErrors: 1 });
  if (!v.ok) return { fresh: false, reason: `invalid: ${v.errors[0]}` };
  return { fresh: true, manifest, info };
}

export function writeCacheInfo(dir: string, info: MapSceneCacheInfo): void {
  fs.writeFileSync(path.join(dir, CACHE_FILE), JSON.stringify(info, null, 1));
}
