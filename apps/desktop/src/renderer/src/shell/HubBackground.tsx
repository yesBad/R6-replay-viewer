/**
 * Menu background: the game's own hub video (`<game>/videos/ui/y*_hub_core_playgo.webm`, read-only via
 * `r6asset://game/videos/…`, allow-listed in main), muted, looped and darkened like the in-game menus.
 * Falls back to a static gradient + vignette when there is no install, the setting is off, reduced
 * motion is on, or no candidate loads. The last clip that played is remembered (localStorage).
 */
import { gameFileUrl } from '@r6/shared';
import { useMemo, useState } from 'react';
import { hubVideoCandidates } from '../theme';

const PREF_KEY = 'r6.hubVideo';

function readPref(): string | undefined {
  try {
    return localStorage.getItem(PREF_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function writePref(rel: string): void {
  try {
    localStorage.setItem(PREF_KEY, rel);
  } catch {
    /* storage unavailable */
  }
}

/** `r6asset://game/videos/ui/x.webm` → `videos/ui/x.webm`. */
export function relFromGameUrl(url: string): string | undefined {
  const m = /^r6asset:\/\/game\/(.+)$/i.exec(url);
  return m ? decodeURIComponent(m[1]) : undefined;
}

export type HubVideoState = 'off' | 'loading' | 'playing' | 'unavailable';

export interface HubBackgroundProps {
  /** Game install dir (settings override or detected); no video without it. */
  gameDir: string | undefined;
  enabled: boolean;
  /** The install's `videos/ui` listing (InstallInfo.hubVideos) when the install service provides it. */
  listed?: readonly string[];
}

export function HubBackground({ gameDir, enabled, listed }: HubBackgroundProps) {
  const [failedFor, setFailedFor] = useState<string | undefined>();
  const [playingFor, setPlayingFor] = useState<string | undefined>();
  const listKey = listed?.join('|') ?? '';
  // Candidates are fixed per install so React never swaps <source>s under a loading element.
  // biome-ignore lint/correctness/useExhaustiveDependencies: listKey stands for `listed`
  const sources = useMemo(
    () => (gameDir ? hubVideoCandidates(readPref(), listed).map(gameFileUrl) : []),
    [gameDir, listKey],
  );
  const want = enabled && !!gameDir && failedFor !== gameDir;
  const state: HubVideoState =
    !enabled || !gameDir ? 'off' : !want ? 'unavailable' : playingFor === gameDir ? 'playing' : 'loading';
  return (
    <div
      className="pointer-events-none absolute inset-0 overflow-hidden"
      data-testid="shell-bg"
      data-video={state}
      aria-hidden
    >
      <div className="sx-bg-fallback absolute inset-0" />
      <div className="sx-hatch absolute inset-0 opacity-60" />
      {want && sources.length > 0 && (
        <video
          key={`${gameDir}|${listKey}`}
          className="sx-bg-video"
          data-state={state}
          data-testid="hub-video"
          autoPlay
          muted
          loop
          playsInline
          preload="auto"
          disablePictureInPicture
          onPlaying={(e) => {
            setPlayingFor(gameDir);
            const rel = relFromGameUrl(e.currentTarget.currentSrc);
            if (rel) writePref(rel);
          }}
          // React propagates each failing <source>'s `error` up to here; only the element's own error
          // (decode failure) counts — the source list falls through to the next candidate by itself.
          onError={(e) => {
            if (e.target === e.currentTarget) setFailedFor(gameDir);
          }}
        >
          {sources.map((src, i) => (
            <source
              key={src}
              src={src}
              type="video/webm"
              onError={i === sources.length - 1 ? () => setFailedFor(gameDir) : undefined}
            />
          ))}
        </video>
      )}
      <div className="sx-bg-shade absolute inset-0" />
      <div className="sx-vignette absolute inset-0 opacity-70" />
    </div>
  );
}
