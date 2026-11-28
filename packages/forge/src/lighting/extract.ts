/**
 * Extract a map's lighting from the install: local lights and the baked GI probe volumes of every GI
 * manager entity in the World. Output: one `MapLighting` JSON plus one binary file with every volume's
 * irradiance / distance / probe-data atlas (copied byte for byte from the blobs), and the sky panorama's
 * BC6H blocks in a file of their own (unit 53: loaded after the map, not on the GI's critical path).
 */
import type { MapGiVolume, MapLight, MapLighting } from '@r6/shared';
import type { Forge } from '../core/forge';
import { collectEntities } from '../world/placements';
import { forgeWorldSource, readExact, type WorldSource } from '../world/source';
import { extractEnvironment } from './environment';
import {
  GI_BLOB_KIND,
  type GiLink,
  parseGiBlob,
  parseGiLinks,
  parseGiVolumeEntity,
  probeStates,
  volumeFrame,
  volumeSpacing,
} from './gi';
import { parseLightEntity } from './lights';
import { estimateSky, probeSummary } from './sky';
import { LIGHTING_BIN, LIGHTING_SKY_BIN, LIGHTING_VERSION } from './version';

export interface LightingBuild {
  lighting: MapLighting;
  /** Files to write next to the manifest (uri → chunks). */
  files: { uri: string; chunks: Uint8Array[] }[];
  /** Forge files read (feed the MapScene cache stamp). */
  forges: string[];
}

export interface LightingResourceReader {
  /** Resource payload (starting with the kind) and its forge. */
  read(uid: bigint): { kind: number; payload: Uint8Array; forge: string } | undefined;
}

/**
 * Lighting of a world from entity payloads + a resource reader (testable without an install).
 * `worldForge` (the World resource's forge) lets the environment prefer the map's own settings.
 */
export function extractLighting(
  worldId: string,
  entities: Iterable<[bigint, Uint8Array]>,
  reader: LightingResourceReader,
  opts: { worldForge?: string } = {},
): LightingBuild {
  const notes: string[] = [];
  const forges = new Set<string>();
  const lights: MapLight[] = [];
  const links: GiLink[] = [];
  const envCandidates: [bigint, Uint8Array, number][] = [];
  for (const [uid, payload] of entities) {
    const l = parseLightEntity(uid, payload);
    if (l) {
      lights.push(l);
      continue;
    }
    const own = parseGiLinks(payload);
    links.push(...own);
    envCandidates.push([uid, payload, own.length]);
  }
  const chunks: Uint8Array[] = [];
  let offset = 0;
  const put = (bytes: Uint8Array) => {
    const at = offset;
    chunks.push(bytes);
    offset += bytes.length;
    const pad = (16 - (offset % 16)) % 16;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      offset += pad;
    }
    return { buffer: 0, byteOffset: at, byteLength: bytes.length };
  };
  const gi: MapGiVolume[] = [];
  const seenBlobs = new Set<bigint>();
  let skippedTiny = 0;
  for (const link of links) {
    if (seenBlobs.has(link.blob)) continue;
    seenBlobs.add(link.blob);
    const blob = reader.read(link.blob);
    const vol = reader.read(link.volume);
    if (!blob || blob.kind !== GI_BLOB_KIND || !vol) {
      if (blob || vol) notes.push(`gi link ${link.volume}/${link.blob}: unreadable`);
      continue;
    }
    forges.add(blob.forge);
    forges.add(vol.forge);
    try {
      const b = parseGiBlob(blob.payload);
      const v = parseGiVolumeEntity(vol.payload);
      if (!v) throw new Error('volume entity has no GI component');
      const [nx, ny, nz] = b.counts;
      if (nx * ny * nz < 2) {
        skippedTiny++;
        continue;
      }
      const { origin, rotation } = volumeFrame(v);
      const st = probeStates(b.probes);
      gi.push({
        uid: link.volume.toString(),
        blob: link.blob.toString(),
        counts: b.counts,
        spacing: volumeSpacing(v, b.counts).map((s) => Math.round(s * 1e4) / 1e4) as [number, number, number],
        origin: origin.map((x) => Math.round(x * 1e4) / 1e4) as [number, number, number],
        rotation: rotation.map((x) => Math.round(x * 1e6) / 1e6) as MapGiVolume['rotation'],
        irradiance: {
          ...put(b.irradiance),
          format: 'bc6h-uf16',
          width: nx * b.irradianceTexels,
          height: ny * nz * b.irradianceTexels,
          probeTexels: b.irradianceTexels,
        },
        distance: {
          ...put(b.distance),
          format: 'rg16f',
          width: nx * b.distanceTexels,
          height: ny * nz * b.distanceTexels,
          probeTexels: b.distanceTexels,
        },
        probes: { ...put(b.probes), format: 'rgba16f', width: nx, height: ny * nz },
        params: v.params,
        stats: st,
      });
      const entry = gi[gi.length - 1];
      Object.assign(entry, {
        summary: { ...put(probeSummary(b.irradiance, entry)), format: 'rgba16f', texelsPerProbe: 3 },
      });
    } catch (e) {
      notes.push(`gi volume ${link.volume} (blob ${link.blob}): ${(e as Error).message}`);
    }
  }
  if (skippedTiny) notes.push(`${skippedTiny} single-probe GI volume(s) skipped`);
  if (!links.length) notes.push('no GI manager entity in this world');
  const env = extractEnvironment(envCandidates, reader, forges, opts.worldForge);
  if (env) notes.push(...env.notes);
  else
    notes.push('no environment settings (sun / sky / tone / grading) in this world: renderer estimates them');
  const lutView = env?.lutBytes ? put(env.lutBytes) : undefined;
  // finest volumes first: the renderer uses the first volume that covers a point
  gi.sort((a, b) => Math.min(...a.spacing) - Math.min(...b.spacing) || a.uid.localeCompare(b.uid));
  lights.sort((a, b) => a.uid.localeCompare(b.uid));
  const bin = new Uint8Array(offset);
  {
    let at = 0;
    for (const c of chunks) {
      bin.set(c, at);
      at += c.length;
    }
  }
  const sky = gi.length ? estimateSky(bin, gi) : undefined;
  const buffers: MapLighting['buffers'] = offset ? [{ uri: LIGHTING_BIN, byteLength: offset }] : [];
  const files: LightingBuild['files'] = offset ? [{ uri: LIGHTING_BIN, chunks: [bin] }] : [];
  const skyBytes = env?.skyBytes;
  const skyBuffer = skyBytes && env?.environment.sky ? buffers.length : -1;
  if (skyBytes && skyBuffer >= 0) {
    // buffer 0 is always the GI file when present; the panorama follows it
    buffers.push({ uri: LIGHTING_SKY_BIN, byteLength: skyBytes.length });
    files.push({ uri: LIGHTING_SKY_BIN, chunks: [skyBytes] });
  }
  const lighting: MapLighting = {
    format: 'r6-lighting',
    version: LIGHTING_VERSION,
    worldId,
    frame: 'replay-zup',
    builtAt: new Date().toISOString(),
    buffers,
    lights,
    gi,
    notes,
  };
  if (sky) lighting.sky = sky;
  if (env) {
    const { lut, sky: pano, ...rest } = env.environment;
    lighting.environment = rest;
    if (lut && lutView)
      lighting.environment.lut = { ...lut, data: { ...lutView, format: 'rgba8', width: 256, height: 16 } };
    if (pano && skyBytes && skyBuffer >= 0) {
      const { width, height, ...meta } = pano;
      lighting.environment.sky = {
        ...meta,
        data: {
          buffer: skyBuffer,
          byteOffset: 0,
          byteLength: skyBytes.length,
          format: 'bc6h-uf16',
          width,
          height,
        },
      };
    }
  }
  return {
    lighting,
    files,
    forges: [...forges].sort(),
  };
}

/** Entity payloads of a World (the same walk the placement reader does). */
export function worldEntities(src: WorldSource, worldUid: bigint): [bigint, Uint8Array][] {
  const c = collectEntities(src, worldUid);
  return c.entities.flatMap((u) => {
    const r = c.resources.get(u);
    return r ? [[u, r.payload] as [bigint, Uint8Array]] : [];
  });
}

/** Read the lighting of `worldId` from the install. */
export async function readMapLighting(forge: Forge, worldId: string): Promise<LightingBuild> {
  const src = forgeWorldSource(forge);
  const worldUid = BigInt(worldId);
  const entities = worldEntities(src, worldUid);
  const worldForge = src.forgeOf(worldUid);
  const build = extractLighting(worldId, entities, { read: (uid) => readExact(forge, uid) }, { worldForge });
  if (worldForge) build.forges = [...new Set([...build.forges, worldForge])].sort();
  return build;
}
