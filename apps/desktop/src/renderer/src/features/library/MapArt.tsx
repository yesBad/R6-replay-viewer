/**
 * Map art (OWNER: unit 21): the extracted map thumbnail (`ui/mapart/<worldId>.png`) when the asset
 * manifest lists it, else the blueprint `MapGlyph`. The image is only requested when the manifest has
 * an entry, so missing art never produces 404 console noise; a failed load still falls back.
 */
import { mapArtUrl } from '@r6/shared';
import { clsx } from 'clsx';
import { type ReactNode, useState } from 'react';
import { useAssetManifest } from '../../data';
import { MapGlyph } from './glyphs';

export interface MapArtProps {
  worldId: string;
  /** Glyph seed (map key), so all world ids of one map share a plan. */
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
  const entry = manifest?.mapArt?.[worldId];
  const [failed, setFailed] = useState<string | undefined>();
  const src = entry && failed !== worldId ? entry.url || mapArtUrl(worldId) : undefined;
  return (
    <div
      className={clsx('relative overflow-hidden bg-raised', className)}
      data-testid="map-art"
      data-art={src ? 'image' : 'glyph'}
    >
      {src ? (
        <img
          src={src}
          alt={mapName ?? ''}
          className="absolute inset-0 h-full w-full object-cover"
          draggable={false}
          onError={() => setFailed(worldId)}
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
