/**
 * `<ControlBar/>` (FROZEN props; unit 22 owns): in-game style replay controls along the bottom.
 *   row 1  elapsed · scrubber (phase bands, kill / plant / defuse markers, hover tooltips) · duration
 *   row 2  rewind 5 s (L) · play/pause (Space) · speed (K) · round clock + phase
 *          · player selector (operator icons, team colours, dead state; 1–5 / 6–0, Q / E)
 *          · camera modes (C / T / F / V) · round switcher (U)
 * Fixed height CONTROL_BAR_PX (inside the HUD's 104 px reservation), never wraps down to the 1100 px
 * minimum window width (labels / key hints shorten below the xl / 2xl breakpoints).
 * Shown when `controlsVisible` (R) and `settings.hud.elements.controlBar`. Auto-hides (fade, same
 * height) after 3 s without pointer / key activity while playing — never while paused, hovered,
 * scrubbing or with the round menu open.
 * Buttons never take focus, so Space / Enter always reach the hotkeys instead of a focused button.
 */
import { CAMERA_MODES, type CameraMode, type HotkeyAction, type SceneSnapshot } from '@r6/shared';
import { clsx } from 'clsx';
import { type ButtonHTMLAttributes, type ReactNode, useEffect, useState } from 'react';
import { useSettings } from '../../data';
import { keyLabel } from '../../input/keymap';
import { formatClock } from '../../ui';
import { getSceneAt } from '../playback/scene';
import { playback, usePlayback } from '../playback/store';
import { ChevronGlyph, PauseGlyph, PlayGlyph, RewindGlyph } from './icons';
import { formatElapsed } from './markers';
import { noFocus } from './noFocus';
import { PlayerSelector } from './PlayerSelector';
import { Scrubber } from './Scrubber';

export interface ControlBarProps {
  className?: string;
}

/** Height of the bar in px (the HUD reserves 104 px for it). Constant, including while auto-hidden. */
export const CONTROL_BAR_PX = 100;
/** Inactivity before the bar fades out while playing (ms). */
export const AUTO_HIDE_MS = 3000;

const MODE_LABEL: Record<CameraMode, [full: string, short: string]> = {
  fpv: ['1st person', '1st'],
  follow3p: ['3rd person', '3rd'],
  free: ['Free', 'Free'],
  device: ['Device', 'Device'],
  overhead: ['Overhead', 'Overhead'],
};
const MODE_KEY: Record<CameraMode, HotkeyAction | undefined> = {
  fpv: undefined,
  follow3p: 'camera.thirdPerson',
  free: 'camera.free',
  device: 'camera.device',
  overhead: 'camera.toggleOverhead',
};
const MODE_ORDER: CameraMode[] = (['fpv', 'follow3p', 'free', 'device', 'overhead'] as CameraMode[]).filter(
  (m) => CAMERA_MODES.includes(m),
);

const PHASE_LABEL: Record<SceneSnapshot['phase'], string> = {
  prep: 'Preparation',
  action: 'Action',
  postPlant: 'Defuser planted',
  end: 'Round over',
};

function Kbd({ children }: { children: ReactNode }) {
  return (
    <span className="pointer-events-none ml-1.5 hidden border border-white/25 px-1 font-mono text-[10px] leading-[14px] text-muted 2xl:inline">
      {children}
    </span>
  );
}

function BarButton({
  children,
  active,
  className,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }) {
  return (
    <button
      type="button"
      {...noFocus}
      className={clsx(
        'relative flex h-9 shrink-0 items-center justify-center whitespace-nowrap border px-2.5 font-display text-sm uppercase tracking-wider transition-colors duration-150 ease-[var(--ease-ui)]',
        active
          ? 'border-accent border-b-4 bg-white/10 pt-[3px] text-white'
          : 'border-border bg-raised/80 text-muted hover:border-white/40 hover:text-white',
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

/** Inactivity tracker: true after `ms` without pointer / key / wheel activity while `enabled`. */
function useIdle(enabled: boolean, ms = AUTO_HIDE_MS): boolean {
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (!enabled) {
      setIdle(false);
      return;
    }
    let timer = setTimeout(() => setIdle(true), ms);
    const wake = () => {
      setIdle(false);
      clearTimeout(timer);
      timer = setTimeout(() => setIdle(true), ms);
    };
    const evs = ['pointermove', 'pointerdown', 'keydown', 'wheel'] as const;
    for (const ev of evs) window.addEventListener(ev, wake, { passive: true });
    return () => {
      clearTimeout(timer);
      for (const ev of evs) window.removeEventListener(ev, wake);
    };
  }, [enabled, ms]);
  return idle;
}

export function ControlBar({ className }: ControlBarProps) {
  const round = usePlayback((s) => s.round);
  const playing = usePlayback((s) => s.playing);
  const speed = usePlayback((s) => s.speed);
  const time = usePlayback((s) => s.time);
  const mode = usePlayback((s) => s.cameraMode);
  const followed = usePlayback((s) => s.followed);
  const visible = usePlayback((s) => s.controlsVisible);
  const scrubbing = usePlayback((s) => s.scrubbing);
  const menuOpen = usePlayback((s) => s.roundMenuOpen);
  const { settings } = useSettings();
  const shown = !!round && visible && settings.hud.elements.controlBar !== false;
  const [hovered, setHovered] = useState(false);
  // hidden while hovered → no pointerleave will come: forget the hover
  useEffect(() => {
    if (!shown) setHovered(false);
  }, [shown]);
  const idle = useIdle(shown && playing && !scrubbing && !menuOpen && !hovered);
  if (!round || !shown) return null;
  const dur = round.duration > 0 ? round.duration : 1;
  const snap = getSceneAt(round, time);
  const viewingDevice = !!snap.players[followed]?.viewing;
  const defuser =
    snap.phase === 'postPlant' && (snap.defuser.state === 'planted' || snap.defuser.state === 'defusing');
  return (
    <div
      className={clsx(
        'absolute inset-x-0 bottom-0 z-10 flex flex-col justify-end gap-1 bg-gradient-to-t from-black/85 via-black/60 to-transparent px-4 pb-2.5 transition-[opacity,transform] duration-300 ease-[var(--ease-ui)] xl:px-6',
        idle && 'pointer-events-none translate-y-3 opacity-0',
        className,
      )}
      style={{ height: CONTROL_BAR_PX }}
      data-testid="controlbar"
      data-ready="true"
      data-idle={idle ? 'true' : undefined}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <div className="flex items-center gap-3">
        <span className="w-12 text-right font-num text-sm tabular text-muted" data-testid="time-elapsed">
          {formatElapsed(time)}
        </span>
        <Scrubber round={round} time={time} />
        <span className="w-12 font-num text-sm tabular text-muted">{formatElapsed(dur)}</span>
      </div>
      <div className="flex h-10 flex-nowrap items-center gap-x-3 2xl:gap-x-4">
        {/* transport */}
        <div className="flex shrink-0 items-center gap-1">
          <BarButton
            onClick={() => playback.seekBy(-5)}
            title={`Rewind 5 s (${keyLabel('playback.rewind5')})`}
            className="w-9 px-0"
            data-testid="rewind"
          >
            <RewindGlyph size={14} />
          </BarButton>
          <button
            type="button"
            {...noFocus}
            onClick={() => playback.toggle()}
            className="flex h-9 w-11 shrink-0 items-center justify-center border-b-4 border-accent bg-white text-bg transition-colors duration-150 hover:bg-muted"
            title={`${playing ? 'Pause' : 'Play'} (${keyLabel('playback.toggle')})`}
            aria-label={playing ? 'Pause' : 'Play'}
            data-testid="play-toggle"
            data-playing={playing ? 'true' : undefined}
          >
            {playing ? <PauseGlyph size={16} /> : <PlayGlyph size={16} />}
          </button>
          <BarButton
            onClick={() => playback.cycleSpeed()}
            title={`Playback speed (${keyLabel('playback.speedCycle')})`}
            className="w-14"
            data-testid="speed"
            data-speed={speed}
          >
            <span className="font-num text-base tabular">{speed}×</span>
          </BarButton>
        </div>
        {/* round clock + phase */}
        <div className="flex shrink-0 items-baseline gap-3" data-testid="time">
          <span
            className={clsx(
              'w-14 font-num text-2xl font-bold tabular leading-none',
              defuser && 'text-accent',
            )}
            data-testid="round-clock"
          >
            {formatClock(snap.clock)}
          </span>
          <span
            className={clsx(
              'hidden w-28 truncate font-display text-xs uppercase tracking-wider xl:inline',
              defuser ? 'text-accent' : 'text-muted',
            )}
            data-testid="round-phase"
          >
            {PHASE_LABEL[snap.phase]}
          </span>
        </div>
        {/* players */}
        <div className="mx-auto shrink-0">
          <PlayerSelector round={round} snap={snap} followed={followed} />
        </div>
        {/* camera modes */}
        <div className="flex shrink-0 items-center gap-1" data-testid="camera-modes">
          {MODE_ORDER.map((m) => {
            const hk = MODE_KEY[m];
            const [full, short] = MODE_LABEL[m];
            return (
              <BarButton
                key={m}
                active={mode === m}
                onClick={() => playback.setCameraMode(m)}
                title={full + (hk ? ` (${keyLabel(hk)})` : '')}
                className={clsx(m === 'device' && !viewingDevice && mode !== m && 'opacity-60')}
                data-testid={`mode-${m}`}
              >
                <span className="hidden 2xl:inline">{full}</span>
                <span className="2xl:hidden">{short}</span>
                {hk && <Kbd>{keyLabel(hk)}</Kbd>}
              </BarButton>
            );
          })}
        </div>
        {/* round switcher */}
        <BarButton
          active={menuOpen}
          onClick={() => playback.toggleRoundMenu()}
          title={`Rounds (${keyLabel('round.select')})`}
          data-testid="round-menu-button"
        >
          Round {round.header.roundNumber + 1}
          <ChevronGlyph size={12} className="ml-1.5" />
          <Kbd>{keyLabel('round.select')}</Kbd>
        </BarButton>
      </div>
    </div>
  );
}
