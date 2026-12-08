/**
 * Timeline scrubber: phase bands (prep / action / post-plant), progress, playhead, event markers
 * (kills in the killer's team colour, headshots capped, plant / defuse diamonds, detonation) and a hover
 * tooltip with the time and the nearest event. Drag = scrub (pauses the clock, `scrubbing` flag).
 */
import type { RoundData } from '@r6/shared';
import { clsx } from 'clsx';
import { type PointerEvent as ReactPointerEvent, useMemo, useRef, useState } from 'react';
import { useNamesVersion } from '../../data';
import { playback } from '../playback/store';
import { buildMarkers, formatElapsed, nearestMarker, type TimelineMarker } from './markers';

const HOVER_PX = 7;

function pct(t: number, dur: number): string {
  return `${Math.max(0, Math.min(100, (t / dur) * 100))}%`;
}

function Marker({ m, dur, hot }: { m: TimelineMarker; dur: number; hot: boolean }) {
  const left = pct(m.t, dur);
  if (m.kind === 'phase') {
    return (
      <span
        className="pointer-events-none absolute top-1/2 h-4 w-px -translate-y-1/2 bg-white/50"
        style={{ left }}
        data-marker="phase"
      />
    );
  }
  if (m.kind === 'kill') {
    return (
      <span
        className={clsx(
          'pointer-events-none absolute bottom-1/2 w-[3px] -translate-x-1/2 transition-[height]',
          hot ? 'h-[18px]' : 'h-3.5',
          m.team === 1 ? 'bg-team-b' : 'bg-team-a',
        )}
        style={{ left }}
        data-marker="kill"
      >
        {m.headshot && (
          <span className="absolute -top-[3px] left-1/2 h-[3px] w-[5px] -translate-x-1/2 bg-white" />
        )}
      </span>
    );
  }
  const colour =
    m.kind === 'plant'
      ? 'bg-yellow'
      : m.kind === 'detonate'
        ? 'bg-accent'
        : m.team === 0
          ? 'bg-team-a'
          : 'bg-team-b';
  return (
    <span
      className={clsx(
        'pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 rotate-45 border border-bg',
        m.major ? 'h-2.5 w-2.5' : 'h-1.5 w-1.5 opacity-80',
        hot && 'scale-125',
        colour,
      )}
      style={{ left }}
      data-marker={m.kind}
    />
  );
}

export interface ScrubberProps {
  round: RoundData;
  time: number;
}

export function Scrubber({ round, time }: ScrubberProps) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ x: number; t: number; w: number } | null>(null);
  const names = useNamesVersion();
  // biome-ignore lint/correctness/useExhaustiveDependencies: tooltips name players: `names` is a trigger
  const markers = useMemo(() => buildMarkers(round), [round, names]);
  const dur = round.duration > 0 ? round.duration : 1;
  const { actionStart, plantAt, end } = round.phases;

  const at = (clientX: number) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return { x: 0, t: 0, w: 1 };
    const x = Math.max(0, Math.min(r.width, clientX - r.left));
    return { x, t: (x / r.width) * dur, w: r.width };
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    playback.beginScrub();
    playback.scrubTo(at(e.clientX).t);
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const h = at(e.clientX);
    setHover(h);
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) playback.scrubTo(h.t);
  };
  const up = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    playback.endScrub();
  };

  const hot = hover ? nearestMarker(markers, hover.t, (HOVER_PX / hover.w) * dur) : undefined;
  const tipT = hot ? hot.t : hover?.t;
  const tipX = hover ? (hot ? (hot.t / dur) * hover.w : hover.x) : 0;

  return (
    <div
      ref={ref}
      className="group relative h-6 w-full cursor-pointer touch-none"
      data-testid="scrubber"
      data-markers={markers.length}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onLostPointerCapture={() => playback.endScrub()}
      onPointerLeave={() => setHover(null)}
    >
      {/* track */}
      <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 bg-white/15 transition-[height] group-hover:h-2">
        {actionStart !== undefined && actionStart > 0 && (
          <div className="absolute inset-y-0 left-0 bg-info/80" style={{ width: pct(actionStart, dur) }} />
        )}
        {plantAt !== undefined && (
          <div
            className="absolute inset-y-0 bg-accent/35"
            style={{ left: pct(plantAt, dur), width: pct(Math.max(0, end - plantAt), dur) }}
          />
        )}
        {end < dur && (
          <div className="absolute inset-y-0 right-0 bg-black/40" style={{ width: pct(dur - end, dur) }} />
        )}
        <div className="absolute inset-y-0 left-0 bg-white/85" style={{ width: pct(time, dur) }} />
      </div>
      {markers.map((m) => (
        <Marker key={m.id} m={m} dur={dur} hot={m === hot} />
      ))}
      {/* playhead */}
      <span
        className="pointer-events-none absolute top-1/2 h-4 w-1 -translate-x-1/2 -translate-y-1/2 bg-white shadow-[0_0_6px_rgba(255,255,255,0.7)]"
        style={{ left: pct(time, dur) }}
        data-testid="playhead"
      />
      {hover && tipT !== undefined && (
        <div
          className="pointer-events-none absolute bottom-full z-10 mb-2 -translate-x-1/2 whitespace-nowrap border border-border bg-bg/95 px-2.5 py-1.5 text-left shadow-lg"
          style={{ left: Math.max(60, Math.min(hover.w - 60, tipX)) }}
          data-testid="scrubber-tooltip"
        >
          {hot && (
            <div
              className={clsx(
                'font-display text-sm uppercase leading-tight tracking-wider',
                hot.kind === 'plant' ? 'text-yellow' : hot.team === 1 ? 'text-team-b' : 'text-team-a',
                (hot.kind === 'phase' || hot.kind === 'detonate') && 'text-white',
              )}
            >
              {hot.title}
            </div>
          )}
          {hot?.detail && <div className="font-body text-xs text-white">{hot.detail}</div>}
          <div className="font-mono text-xs text-muted">{formatElapsed(tipT)}</div>
        </div>
      )}
    </div>
  );
}
