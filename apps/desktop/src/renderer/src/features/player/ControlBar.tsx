/**
 * `<ControlBar/>` (FROZEN props; unit 22 owns): play/pause, speed, scrubber with event markers,
 * time, camera mode buttons, followed-player selector.
 */
import { CAMERA_MODES, type CameraMode } from '@r6/shared';
import { clsx } from 'clsx';
import { Button, formatClock } from '../../ui';
import { playback, usePlayback } from '../playback/store';

export interface ControlBarProps {
  className?: string;
}

const MODE_LABEL: Record<CameraMode, string> = {
  fpv: '1st person',
  device: 'Device',
  free: 'Free',
  follow3p: '3rd person',
  overhead: 'Overhead',
};

export function ControlBar({ className }: ControlBarProps) {
  const round = usePlayback((s) => s.round);
  const playing = usePlayback((s) => s.playing);
  const speed = usePlayback((s) => s.speed);
  const time = usePlayback((s) => s.time);
  const mode = usePlayback((s) => s.cameraMode);
  const followed = usePlayback((s) => s.followed);
  const visible = usePlayback((s) => s.controlsVisible);
  if (!round || !visible) return null;
  const dur = round.duration || 1;
  return (
    <div
      className={clsx(
        'absolute inset-x-0 bottom-0 bg-gradient-to-t from-bg to-transparent px-6 pb-4 pt-8',
        className,
      )}
      data-testid="controlbar"
      data-ready="true"
    >
      <div
        className="relative mb-3 h-2 w-full cursor-pointer bg-border"
        data-testid="scrubber"
        onPointerDown={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          playback.seek(((e.clientX - r.left) / r.width) * dur);
        }}
      >
        <div className="h-full bg-white" style={{ width: `${(time / dur) * 100}%` }} />
        {round.events
          .filter((e) => e.kind === 'kill' || e.kind === 'plant' || e.kind === 'defuse')
          .map((e, i) => (
            <span
              key={`${e.kind}-${e.t}-${i}`}
              className={clsx('absolute top-[-3px] h-3.5 w-1', e.kind === 'kill' ? 'bg-accent' : 'bg-yellow')}
              style={{ left: `${(e.t / dur) * 100}%` }}
            />
          ))}
      </div>
      <div className="flex items-center gap-3">
        <Button variant="primary" size="sm" onClick={() => playback.toggle()} data-testid="play-toggle">
          {playing ? 'Pause' : 'Play'}
        </Button>
        <Button size="sm" onClick={() => playback.cycleSpeed()} data-testid="speed">
          {speed}×
        </Button>
        <span className="font-num text-lg tabular" data-testid="time">
          {formatClock(time)} / {formatClock(dur)}
        </span>
        <div className="ml-auto flex gap-1">
          {CAMERA_MODES.map((m) => (
            <Button
              key={m}
              size="sm"
              active={mode === m}
              onClick={() => playback.setCameraMode(m)}
              data-testid={`mode-${m}`}
            >
              {MODE_LABEL[m]}
            </Button>
          ))}
        </div>
        <div className="flex gap-0.5">
          {round.players.map((p) => (
            <button
              key={p.index}
              type="button"
              title={p.name}
              onClick={() => playback.follow(p.index)}
              className={clsx(
                'h-7 w-7 font-num text-sm',
                p.teamIndex === 0 ? 'bg-team-a/40' : 'bg-team-b/40',
                followed === p.index && 'outline outline-2 outline-white',
              )}
            >
              {(p.index + 1) % 10}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
