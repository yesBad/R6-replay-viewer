/**
 * After the loading screen is gone (unit 32): background stages still running (the sound map never
 * blocks the round) as a small chip, and a toast when the round plays on the ghost map, saying why.
 */
import { useEffect, useRef } from 'react';
import { Spinner, toast } from '../../ui';
import { useLoading } from './session';

export function LoadingBackground() {
  const st = useLoading();
  const pending = !st.active && st.key ? st.stages.filter((s) => s.background && s.state === 'running') : [];

  // ghost-map note, once per session, when the overlay goes away
  const noted = useRef<string | null>(null);
  useEffect(() => {
    if (st.active || !st.ready || !st.key || noted.current === st.key) return;
    noted.current = st.key;
    const map = st.stages.find((s) => s.id === 'map');
    // unit 93: a failed equipment build is not a ghost map (the map is there; stand-ins replace the models)
    const equipment = st.degraded?.stage === 'equipment';
    const note = map?.note?.startsWith('Ghost map') ? map.note : equipment ? undefined : st.degraded?.message;
    if (note)
      toast(note.replace(/^Ghost map — /, ''), {
        title: 'Showing the ghost map',
        tone: 'warn',
        durationMs: 9000,
      });
    if (equipment && st.degraded)
      toast(st.degraded.message, { title: 'Equipment unavailable', tone: 'warn', durationMs: 9000 });
  }, [st.active, st.ready, st.key, st.stages, st.degraded]);

  if (!pending.length) return null;
  return (
    <div
      className="pointer-events-none absolute top-[118px] left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 bg-surface px-3 py-1.5 font-mono text-[11px] uppercase tracking-wider text-muted"
      data-testid="loading-background"
    >
      <Spinner size={10} className="border-[1.5px]" />
      {pending
        .map(
          (s) =>
            `${s.label}: ${s.detail ?? 'loading'}${s.progress !== undefined ? ` ${Math.floor(s.progress * 100)}%` : ''}`,
        )
        .join(' · ')}
    </div>
  );
}
