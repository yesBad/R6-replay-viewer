/**
 * `<Minimap/>` (FROZEN props; unit 27). A render-target view of the real 3D map, centred on the followed
 * player and rotated so their heading points up, with the tactical markers, drawn by the engine's
 * tactical system into this component's canvas (see ./minimapRender.ts). Overlays: north pointer, heading
 * tick, floor chip. Without a running engine it falls back to a 2D dot map.
 */
import { clsx } from 'clsx';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTeamColors } from '../../data';
import { usePlayback } from '../playback/store';
import { uiSceneAt } from '../player/uiScene';
import { floorShortLabel } from './floors';
import { attachMinimapSink, type MinimapFrameInfo, minimapHost } from './minimapRender';
import { minimapProject } from './transforms';

export interface MinimapProps {
  size?: number;
  /** Metres shown from centre to edge. */
  range?: number;
  className?: string;
}

/** Pixel position of the north pointer for a minimap rotated to `yaw` (`sx` = −1: mirrored world). */
export function northPointer(yaw: number, size: number, sx = 1): [number, number] {
  const r = size / 2;
  return minimapProject({ centre: [0, 0], yaw, range: r, size, sx }, [0, r * 0.84]);
}

function DotFallback({ size, range }: { size: number; range: number }) {
  const round = usePlayback((s) => s.round);
  const time = usePlayback((s) => s.time);
  const followed = usePlayback((s) => s.followed);
  const colors = useTeamColors();
  if (!round) return null;
  const snap = uiSceneAt(round, time); // unit 115: the UI's snapshot of this tick
  const me = snap.players[followed];
  const cx = me?.pos[0] ?? 0;
  const cy = me?.pos[1] ?? 0;
  const k = size / 2 / range;
  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label="Minimap">
      {snap.players
        .filter((p) => p.present && p.alive)
        .map((p) => (
          <circle
            key={p.index}
            cx={size / 2 + (p.pos[0] - cx) * k}
            cy={size / 2 - (p.pos[1] - cy) * k}
            r={p.index === followed ? 5 : 4}
            fill={colors[p.teamIndex]}
            stroke={p.index === followed ? '#fff' : 'none'}
          />
        ))}
    </svg>
  );
}

export function Minimap({ size = 220, range = 30, className }: MinimapProps) {
  const round = usePlayback((s) => s.round);
  const hosted = useSyncExternalStore(
    minimapHost.subscribe,
    () => minimapHost.active,
    () => false,
  );
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const northRef = useRef<HTMLSpanElement>(null);
  const floorRef = useRef<HTMLSpanElement>(null);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!hosted || !canvas || !round) return;
    let first = true;
    setDrawn(false);
    const off = attachMinimapSink({
      canvas,
      size,
      range,
      onFrame: (info: MinimapFrameInfo) => {
        if (first) {
          first = false;
          setDrawn(true);
        }
        const n = northRef.current;
        if (n) {
          const [x, y] = northPointer(info.yaw, size, info.sx);
          n.style.transform = `translate(${x}px, ${y}px) translate(-50%, -50%)`;
        }
        const f = floorRef.current;
        if (f) f.textContent = info.floor ? floorShortLabel(info.floor) : '';
      },
    });
    return off;
  }, [hosted, size, range, round]);

  if (!round) return null;
  const ready = hosted ? drawn : true;
  return (
    <div
      className={clsx('relative overflow-hidden border border-border bg-bg', className)}
      style={{ width: size, height: size }}
      data-testid="minimap"
      data-mode={hosted ? 'render' : 'dots'}
      data-ready={ready ? 'true' : undefined}
    >
      {hosted ? (
        <>
          <canvas
            ref={canvasRef}
            className="absolute inset-0 block h-full w-full"
            style={{ transform: 'scaleY(-1)' }}
            data-testid="minimap-canvas"
            aria-label="Minimap"
          />
          {/* heading tick: the followed player's view points up */}
          <span className="pointer-events-none absolute left-1/2 top-0 h-0 w-0 -translate-x-1/2 border-x-[6px] border-t-[8px] border-x-transparent border-t-accent" />
          <span
            ref={northRef}
            className="pointer-events-none absolute left-0 top-0 font-display text-xs font-bold leading-none text-white [text-shadow:0_0_3px_#0c0f16]"
            style={{
              transform: `translate(${northPointer(0, size)[0]}px, ${northPointer(0, size)[1]}px) translate(-50%, -50%)`,
            }}
          >
            N
          </span>
          <span
            ref={floorRef}
            className="pointer-events-none absolute bottom-1 left-1 bg-overlay px-1.5 font-display text-sm uppercase leading-5 text-white empty:hidden"
            data-testid="minimap-floor"
          />
          <div className="pointer-events-none absolute inset-0 shadow-[inset_0_0_24px_8px_rgba(12,15,22,0.85)]" />
        </>
      ) : (
        <DotFallback size={size} range={range} />
      )}
    </div>
  );
}
