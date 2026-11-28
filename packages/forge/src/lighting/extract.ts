/**
 * Extract a map's lighting from the install: local lights and the baked GI probe volumes of every GI
 * manager entity in the World. Output: one `MapLighting` JSON plus one binary file with every volume's
 * irradiance / distance / probe-data atlas (copied byte for byte from the blobs).
 */
import type { MapGiVolume, MapLight, MapLighting } from '@r6/shared';
import type { Forge } from '../core/forge';
import { collectEntities } from '../world/placements';
import { forgeWorldSource, readExact, type WorldSource } from '../world/source';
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
import { LIGHTING_BIN, LIGHTING_VERSION } from './version';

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

/** Lighting of a world from entity payloads + a resource reader (testable without an install). */
export function extractLighting(
  worldId: string,
  entities: Iterable<[bigint, Uint8Array]>,
  reader: LightingResourceReader,
): LightingBuild {
  const notes: string[] = [];
  const forges = new Set<string>();
  const lights: MapLight[] = [];
  const links: GiLink[] = [];
  for (const [uid, payload] of entities) {
    const l = parseLightEntity(uid, payload);
    if (l) lights.push(l);
    else links.push(...parseGiLinks(payload));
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
  notes.push('no sun / sky / fog / exposure data found in the map forges: renderer estimates them');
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
  const lighting: MapLighting = {
    format: 'r6-lighting',
    version: LIGHTING_VERSION,
    worldId,
    frame: 'replay-zup',
    builtAt: new Date().toISOString(),
    buffers: offset ? [{ uri: LIGHTING_BIN, byteLength: offset }] : [],
    lights,
    gi,
    notes,
  };
  if (sky) lighting.sky = sky;
  return {
    lighting,
    files: offset ? [{ uri: LIGHTING_BIN, chunks: [bin] }] : [],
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
  const build = extractLighting(worldId, entities, { read: (uid) => readExact(forge, uid) });
  const worldForge = src.forgeOf(worldUid);
  if (worldForge) build.forges = [...new Set([...build.forges, worldForge])].sort();
  return build;
}
