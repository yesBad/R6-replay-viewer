/**
 * Timeline scrubber: phase bands (prep / action / post-plant), progress, playhead, event markers
 * (kills in the killer's team colour, headshots capped, DBNO ticks, plant / defuse diamonds, detonation,
 * gadget deployments in a low lane) and a hover tooltip with the time and the nearest event.
 *
 * Unit 100:
 *   - The playhead and the progress fill follow the exact clock at frame rate (./displayClock.ts): DOM
 *     transforms written through refs, no React render per frame and no layout.
 *   - Drag = scrub (pauses the clock, `scrubbing` flag). Seeks are coalesced to at most one per animation
 *     frame, latest pointer position wins, and the release applies the final position exactly
 *     (./seekCoalescer.ts).
 *   - A click on an event marker (the one the tooltip shows) jumps MARKER_LEAD_S before the event; moving
 *     more than DRAG_PX from there scrubs instead.
 *
 * Unit 150: gadget dots take hover and click from their own lane below the track (the lower part of the
 * bar, GADGET_LANE_PX under its centre line): there a press on a dot jumps MARKER_LEAD_S before the deployment
 * like any marker. On the track itself only event markers snap, so a click on the line next to a dot still
 * seeks to the click. Previous / next event (↑ / ↓) skip gadget dots (17–31 per real round).
 */
import type { RoundData } from '@r6/shared';
import { clsx } from 'clsx';
import {
  memo,
  type PointerEvent as ReactPointerEvent,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useNamesVersion } from '../../data';
import { playback } from '../playback/store';
import { onDisplayTime, pokeDisplayTime } from './displayClock';
import { buildMarkers, formatElapsed, markerJumpTime, nearestMarker, type TimelineMarker } from './markers';
import { uiSeek } from './seekCoalescer';
import { jumpToMarker } from './transport';

const HOVER_PX = 7;
/** A press on a marker that moves less than this is a click (jump), more is a drag (scrub). */
const DRAG_PX = 4;
/**
 * The pointer is in the gadget lane when it is this far below the track's centre line: under the track (3 px, 4 px
 * while hovered), where the dots sit (5–8 px under the centre line).
 */
export const GADGET_LANE_PX = 4;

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
  const teamBg = m.team === 1 ? 'bg-team-b' : 'bg-team-a';
  if (m.kind === 'kill') {
    return (
      <span
        className={clsx(
          'pointer-events-none absolute bottom-1/2 w-[3px] -translate-x-1/2 transition-[height]',
          hot ? 'h-[18px]' : 'h-3.5',
          teamBg,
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
  if (m.kind === 'dbno') {
    return (
      <span
        className={clsx(
          'pointer-events-none absolute bottom-1/2 w-[2px] -translate-x-1/2 opacity-75 transition-[height]',
          hot ? 'h-3' : 'h-2',
          teamBg,
        )}
        style={{ left }}
        data-marker="dbno"
      />
    );
  }
  if (m.kind === 'gadget') {
    return (
      <span
        className={clsx(
          'pointer-events-none absolute top-[calc(50%+5px)] h-[3px] w-[3px] -translate-x-1/2',
          hot ? 'scale-150 opacity-100' : 'opacity-60',
          teamBg,
        )}
        style={{ left }}
        data-marker="gadget"
      />
    );
  }
  const colour = m.kind === 'plant' ? 'bg-yellow' : m.kind === 'detonate' ? 'bg-accent' : teamBg;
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

/** All markers; re-renders only when the round, the names or the hovered marker change. */
const MarkerLayer = memo(function MarkerLayer({
  markers,
  dur,
  hotId,
}: {
  markers: TimelineMarker[];
  dur: number;
  hotId: number | undefined;
}) {
  return (
    <>
      {markers.map((m) => (
        <Marker key={m.id} m={m} dur={dur} hot={m.id === hotId} />
      ))}
    </>
  );
});

export interface ScrubberProps {
  round: RoundData;
}

interface Hover {
  x: number;
  t: number;
  w: number;
  /** In the gadget lane below the track: gadget dots are in reach too. */
  lane: boolean;
}

interface Drag {
  pointerId: number;
  x0: number;
  rect: DOMRect;
  /** Pressed on this marker: a click jumps to it, unless the pointer moves DRAG_PX first. */
  marker?: TimelineMarker;
  scrubbing: boolean;
}

export function Scrubber({ round }: ScrubberProps) {
  const ref = useRef<HTMLDivElement>(null);
  const fillRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [hover, setHover] = useState<Hover | null>(null);
  const hoverNext = useRef<Hover | null>(null);
  const hoverRaf = useRef(0);
  const names = useNamesVersion();
  // biome-ignore lint/correctness/useExhaustiveDependencies: tooltips name players: `names` is a trigger
  const markers = useMemo(() => buildMarkers(round), [round, names]);
  const dur = round.duration > 0 ? round.duration : 1;
  const { actionStart, plantAt, end } = round.phases;

  // playhead + progress at frame rate, through refs
  useLayoutEffect(
    () =>
      onDisplayTime((t) => {
        const f = Math.max(0, Math.min(1, t / dur));
        if (fillRef.current) fillRef.current.style.transform = `scaleX(${f})`;
        if (headRef.current) headRef.current.style.transform = `translateX(${f * 100}%)`;
      }),
    [dur],
  );

  // unmounted mid-drag (R hides the bar, a round switch): end the scrub so `scrubbing` cannot stick
  useEffect(
    () => () => {
      cancelAnimationFrame(hoverRaf.current);
      if (drag.current?.scrubbing) {
        drag.current = null;
        uiSeek.flush();
        playback.endScrub();
      }
    },
    [],
  );

  // hover state at most once per frame
  const queueHover = (h: Hover | null) => {
    hoverNext.current = h;
    if (hoverRaf.current) return;
    hoverRaf.current = requestAnimationFrame(() => {
      hoverRaf.current = 0;
      setHover(hoverNext.current);
    });
  };

  const at = (clientX: number, clientY: number, rect?: DOMRect): Hover => {
    const r = rect ?? ref.current?.getBoundingClientRect();
    if (!r || r.width <= 0) return { x: 0, t: 0, w: 1, lane: false };
    const x = Math.max(0, Math.min(r.width, clientX - r.left));
    const lane = clientY - r.top >= r.height / 2 + GADGET_LANE_PX;
    return { x, t: (x / r.width) * dur, w: r.width, lane };
  };
  const hotAt = (h: Hover) => nearestMarker(markers, h.t, (HOVER_PX / h.w) * dur, h.lane);

  const startScrub = (d: Drag, t: number) => {
    d.scrubbing = true;
    playback.beginScrub();
    uiSeek.push(t);
    pokeDisplayTime();
  };
  const finish = (e: ReactPointerEvent<HTMLDivElement> | null, click: boolean) => {
    const d = drag.current;
    if (e && d && d.pointerId !== e.pointerId) return; // another pointer's release
    drag.current = null;
    if (e?.currentTarget.hasPointerCapture?.(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    if (!d) return;
    if (d.scrubbing) {
      uiSeek.flush(); // the final position, exactly
      playback.endScrub();
    } else if (click && d.marker) jumpToMarker(d.marker);
  };

  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (drag.current && drag.current.pointerId !== e.pointerId) return; // one pointer at a time
    if (drag.current) finish(null, false); // the same pointer pressing again: its release was lost
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const rect = e.currentTarget.getBoundingClientRect();
    const h = at(e.clientX, e.clientY, rect);
    // a press on the marker the tooltip shows is a click on it (gadget dots only from their lane)
    const m = hotAt(h);
    const d: Drag = { pointerId: e.pointerId, x0: e.clientX, rect, scrubbing: false };
    if (m) d.marker = m;
    drag.current = d;
    if (!m) startScrub(d, h.t);
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const h = at(e.clientX, e.clientY, d?.rect);
    queueHover(h);
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.scrubbing) {
      if (Math.abs(e.clientX - d.x0) >= DRAG_PX) startScrub(d, h.t);
      return;
    }
    uiSeek.push(h.t);
  };

  const hot = hover ? hotAt(hover) : undefined;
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
      onPointerUp={(e) => finish(e, true)}
      onPointerCancel={(e) => finish(e, false)}
      onLostPointerCapture={() => finish(null, false)}
      onPointerLeave={() => queueHover(null)}
    >
      {/* track */}
      <div className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden bg-white/15 transition-[height] group-hover:h-2">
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
        <div
          ref={fillRef}
          className="absolute inset-y-0 left-0 w-full origin-left bg-white/85 will-change-transform"
          data-testid="progress"
        />
      </div>
      <MarkerLayer markers={markers} dur={dur} hotId={hot?.id} />
      {/* playhead: a full-width box ending at 0, shifted right by the progress (a transform: no layout) */}
      <div
        ref={headRef}
        className="pointer-events-none absolute inset-y-0 -left-full w-full will-change-transform"
      >
        <span
          className="absolute right-0 top-1/2 h-4 w-1 translate-x-1/2 -translate-y-1/2 bg-white shadow-[0_0_6px_rgba(255,255,255,0.7)]"
          data-testid="playhead"
        />
      </div>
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
          <div className="font-mono text-xs text-muted">
            {formatElapsed(tipT)}
            {hot && <span> · click: from {formatElapsed(markerJumpTime(hot))}</span>}
          </div>
        </div>
      )}
    </div>
  );
}
