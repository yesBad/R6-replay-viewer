/**
 * `<Minimap/>` (FROZEN props; unit 27 owns internals). SCAFFOLD: 2D SVG of player dots around the
 * followed player from the scene snapshot at UI rate. Unit 27 replaces it with a render-target view.
 */
import { useEffect, useState } from 'react';
import { useTeamColors } from '../../data';
import { getSceneAt } from '../playback/scene';
import { usePlayback } from '../playback/store';

export interface MinimapProps {
  size?: number;
  /** Metres shown from centre to edge. */
  range?: number;
  className?: string;
}

export function Minimap({ size = 220, range = 30, className }: MinimapProps) {
  const round = usePlayback((s) => s.round);
  const time = usePlayback((s) => s.time);
  const followed = usePlayback((s) => s.followed);
  const colors = useTeamColors();
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(!!round), [round]);
  if (!round) return null;
  const snap = getSceneAt(round, time);
  const me = snap.players[followed];
  const cx = me?.pos[0] ?? 0;
  const cy = me?.pos[1] ?? 0;
  const k = size / 2 / range;
  return (
    <div
      className={`overflow-hidden border border-border bg-overlay ${className ?? ''}`}
      style={{ width: size, height: size }}
      data-testid="minimap"
      data-ready={ready ? 'true' : undefined}
    >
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
    </div>
  );
}
