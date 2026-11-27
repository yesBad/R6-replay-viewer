/**
 * Player screen (FROZEN composition; unit 22 owns): loads the round, then
 * `<Viewport3D/> <HudLayer/> <Scoreboard/>(Tab) <ControlBar/>` and the game hotkeys.
 */
import type { CameraMode, HotkeyAction, RoundRef } from '@r6/shared';
import { useEffect } from 'react';
import { useLaunchOptions, useRound, useSettings } from '../../data';
import { useHotkey } from '../../input/keymap';
import { goBack } from '../../screens';
import { Spinner } from '../../ui';
import { Viewport3D } from '../engine';
import { HudLayer } from '../hud';
import { playback, usePlayback } from '../playback/store';
import { Scoreboard } from '../scoreboard';
import { ControlBar } from './ControlBar';

export interface PlayerScreenProps {
  round: RoundRef | { mock: number };
}

function useGameHotkeys() {
  useHotkey('playback.toggle', () => playback.toggle());
  useHotkey('playback.speedCycle', () => playback.cycleSpeed());
  useHotkey('playback.rewind5', () => playback.seekBy(-5), { repeat: true });
  useHotkey('playback.seekBack', () => playback.seekBy(-5), { repeat: true });
  useHotkey('playback.seekForward', () => playback.seekBy(5), { repeat: true });
  useHotkey('player.prev', () => playback.nextPlayer(-1));
  useHotkey('player.next', () => playback.nextPlayer(1));
  for (let i = 1; i <= 10; i++) {
    // biome-ignore lint/correctness/useHookAtTopLevel: fixed-length loop (stable hook order)
    useHotkey(`player.select${i}` as HotkeyAction, () => playback.follow(i - 1));
  }
  const toggle = (m: CameraMode) => () => {
    const cur = usePlayback.getState().cameraMode;
    playback.setCameraMode(cur === m ? 'fpv' : m);
  };
  useHotkey('camera.toggleOverhead', toggle('overhead'));
  useHotkey('camera.free', toggle('free'));
  useHotkey('camera.thirdPerson', toggle('follow3p'));
  useHotkey('camera.device', toggle('device'));
  useHotkey('hud.toggle', () => playback.toggleHud());
  useHotkey('controls.toggle', () => playback.toggleControls());
  useHotkey('hud.scoreboard', () => playback.setScoreboard(true), {
    onUp: () => playback.setScoreboard(false),
  });
  useHotkey('app.back', () => goBack());
}

export function PlayerScreen({ round: ref }: PlayerScreenProps) {
  const { data: round, error, loading } = useRound(ref);
  const { data: launch } = useLaunchOptions();
  const { settings } = useSettings();
  const scoreboard = usePlayback((s) => s.scoreboardOpen);
  useGameHotkeys();
  useEffect(() => {
    if (!round) return;
    const paused = launch?.paused ?? !settings.playback.autoplay;
    playback.load(round, {
      time: launch?.seek,
      cameraMode: launch?.view ?? settings.playback.defaultView,
      play: !paused,
    });
    playback.setSpeed(settings.playback.defaultSpeed);
    return () => {
      playback.pause();
      playback.load(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [round]);
  return (
    <div
      className="relative h-full w-full overflow-hidden bg-bg"
      data-testid="player-screen"
      data-ready={round ? 'true' : undefined}
    >
      <Viewport3D />
      {round && <HudLayer />}
      {round && scoreboard && <Scoreboard round={round} />}
      {round && <ControlBar />}
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center gap-3 font-display uppercase">
          <Spinner /> Loading round…
        </div>
      )}
      {error && (
        <div
          className="absolute inset-0 flex items-center justify-center font-display uppercase text-accent"
          data-testid="player-error"
        >
          {error}
        </div>
      )}
    </div>
  );
}
