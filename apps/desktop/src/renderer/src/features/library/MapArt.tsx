/**
 * Map art (OWNER: unit 21): the extracted map thumbnail (`ui/mapart/<worldId>.png`) when the asset
 * manifest lists it, else the blueprint `MapGlyph`. The image is only requested when the manifest has
 * an entry, so missing art never produces 404 console noise; a failed load still falls back.
 *
 * Art is extracted under each map's primary world id only, while replays may carry a legacy or
 * alternate one, so `resolveMapArt` tries the replay's id first and then every id of the same map.
 */
import { mapByKey, mapByWorldId } from '@r6/game-data';
import { type AssetManifest, mapArtUrl } from '@r6/shared';
import { clsx } from 'clsx';
import { type ReactNode, useState } from 'react';
import { useAssetManifest } from '../../data';
import { MapGlyph } from './glyphs';

/** World ids to try for a map's art: the exact id, then the map's other ids (by world id, then key). */
export function mapArtCandidates(worldId: string | undefined, mapKey?: string): string[] {
  const ids = [
    ...(worldId ? [worldId] : []),
    ...(mapByWorldId(worldId)?.worldIds ?? []),
    ...(mapByKey(mapKey)?.worldIds ?? []),
  ];
  return [...new Set(ids)];
}

export interface ResolvedMapArt {
  /** The world id whose art was found (may differ from the replay's). */
  worldId: string;
  url: string;
}

/**
 * The first manifest map art among `mapArtCandidates`, skipping ids in `exclude` (failed loads).
 * Undefined when none has art, so the caller falls back to the glyph.
 */
export function resolveMapArt(
  manifest: Pick<AssetManifest, 'mapArt'> | null | undefined,
  worldId: string | undefined,
  mapKey?: string,
  exclude: readonly string[] = [],
): ResolvedMapArt | undefined {
  const art = manifest?.mapArt;
  if (!art) return undefined;
  for (const id of mapArtCandidates(worldId, mapKey)) {
    if (exclude.includes(id)) continue;
    const entry = art[id];
    if (entry) return { worldId: id, url: entry.url || mapArtUrl(id) };
  }
  return undefined;
}

export interface MapArtProps {
  worldId: string;
  /** Glyph seed (map key), so all world ids of one map share a plan; also widens the art lookup. */
  mapKey?: string;
  mapName?: string;
  className?: string;
  /** Inset vignette like the in-game cards. */
  vignette?: boolean;
  /** Extra classes for the fallback glyph (e.g. dimming it behind a banner). */
  glyphClassName?: string;
  children?: ReactNode;
}

export function MapArt({
  worldId,
  mapKey,
  mapName,
  className,
  vignette = true,
  glyphClassName,
  children,
}: MapArtProps) {
  const { data: manifest } = useAssetManifest();
  // World ids whose image failed to load; the next candidate (or the glyph) is used instead.
  const [failed, setFailed] = useState<string[]>([]);
  const art = resolveMapArt(manifest, worldId, mapKey, failed);
  return (
    <div
      className={clsx('relative overflow-hidden bg-raised', className)}
      data-testid="map-art"
      data-art={art ? 'image' : 'glyph'}
      data-art-world={art?.worldId}
    >
      {art ? (
        <img
          key={art.worldId}
          src={art.url}
          alt={mapName ?? ''}
          className="absolute inset-0 h-full w-full object-cover"
          draggable={false}
          onError={() => setFailed((f) => (f.includes(art.worldId) ? f : [...f, art.worldId]))}
        />
      ) : (
        <MapGlyph seed={mapKey || worldId} className={clsx('absolute inset-0', glyphClassName)} />
      )}
      {vignette && (
        <div
          className="pointer-events-none absolute inset-0"
          style={{ boxShadow: 'inset 0 0 24px 6px rgb(12 15 22 / 0.75)' }}
        />
      )}
      {children}
    </div>
  );
}
