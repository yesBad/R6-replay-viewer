/**
 * Player screen (FROZEN composition; unit 22 owns): loads the round, then
 * `<Viewport3D/> <HudLayer/> <Scoreboard/>(Tab) <ControlBar/> <RoundMenu/>(U)` and the game hotkeys.
 *
 * Loading rules:
 *  - first open: settings.playback defaults (speed, autoplay, follow recording player, default view);
 *    launch options (seek / paused / view) apply once, to the launch round only
 *  - round switch (U menu / auto-advance): keeps speed, camera mode, the followed player (by playerId)
 *    and the playing state
 * Test hook: `__r6test.call('playback')` → current playback state; feature `playback` is marked ready.
 */
import type { CameraMode, RoundData, RoundRef } from '@r6/shared';
import { useEffect, useRef } from 'react';
import { roundKey, useLaunchOptions, useMatch, useRound, useSettings } from '../../data';
import { markReady, registerTestHook } from '../../test/r6test';
import { Spinner } from '../../ui';
import { Viewport3D } from '../engine';
import { HudLayer } from '../hud';
import { getSceneAt } from '../playback/scene';
import { playerSlots } from '../playback/slots';
import { onEnded, playback, playbackClock, usePlayback } from '../playback/store';
import { Scoreboard } from '../scoreboard';
import { ControlBar } from './ControlBar';
import { bindGameHotkeys } from './hotkeys';
import { RoundMenu } from './RoundMenu';
import { nextRoundRef, switchRound } from './rounds';

export interface PlayerScreenProps {
  round: RoundRef | { mock: number };
}

/** State handed from one loaded round to the next (round switch) or to itself (StrictMode re-run). */
interface Carry {
  round: RoundData | null;
  time: number;
  followed: number;
  playerId?: string;
  cameraMode: CameraMode;
  playing: boolean;
}

/** Launch options (R6_SEEK / R6_PAUSED / R6_VIEW) are consumed by the first open of the launch round. */
let launchConsumed = false;

function playbackTestState() {
  const s = usePlayback.getState();
  return {
    time: playbackClock.getTime(),
    uiTime: s.time,
    playing: s.playing,
    speed: s.speed,
    followed: s.followed,
    followedName: s.round?.players[s.followed]?.name,
    cameraMode: s.cameraMode,
    floor: s.floor,
    zoom: s.zoom,
    hudVisible: s.hudVisible,
    controlsVisible: s.controlsVisible,
    scoreboardOpen: s.scoreboardOpen,
    roundMenuOpen: s.roundMenuOpen,
    scrubbing: s.scrubbing,
    ended: s.ended,
    autoAdvance: s.autoAdvance,
    matchId: s.round?.matchId,
    roundIndex: s.round?.roundIndex,
    duration: s.round?.duration,
  };
}

export function PlayerScreen({ round: ref }: PlayerScreenProps) {
  const { data: round, error, loading } = useRound(ref);
  const { data: launch } = useLaunchOptions();
  const { settings } = useSettings();
  const { data: match, loading: matchLoading } = useMatch(round?.matchId);
  const scoreboard = usePlayback((s) => s.scoreboardOpen);
  const menuOpen = usePlayback((s) => s.roundMenuOpen);
  const loaded = usePlayback((s) => s.round);
  const carry = useRef<Carry | null>(null);
  const advancing = useRef(false);
  const refRef = useRef(ref);
  refRef.current = ref;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;

  useEffect(() => bindGameHotkeys(), []);
  useEffect(() => registerTestHook('playback', playbackTestState), []);
  // e2e control surface (used inside page.evaluate): playback actions plus the loaded round and its
  // scene snapshot at any time (the same data the renderer draws)
  useEffect(
    () =>
      registerTestHook('playbackControl', () => ({
        ...playback,
        round: () => usePlayback.getState().round,
        sceneAt: (t: number) => {
          const r = usePlayback.getState().round;
          return r ? getSceneAt(r, t) : null;
        },
      })),
    [],
  );

  useEffect(() => {
    if (!round || !launch) return;
    const st = settingsRef.current.playback;
    const prev = carry.current;
    if (prev && prev.round === round) {
      // same round re-run (React StrictMode double effects in dev): restore exactly
      playback.load(round, {
        time: prev.time,
        cameraMode: prev.cameraMode,
        followed: prev.followed,
        play: prev.playing,
      });
    } else if (prev) {
      const i = prev.playerId ? round.players.findIndex((p) => p.playerId === prev.playerId) : -1;
      playback.load(round, {
        cameraMode: prev.cameraMode,
        followed: i >= 0 ? i : undefined,
        play: prev.playing,
      });
    } else {
      const isLaunch =
        !launchConsumed && !!launch.round && roundKey(launch.round) === roundKey(refRef.current);
      if (isLaunch) launchConsumed = true;
      const paused = isLaunch ? (launch.paused ?? !st.autoplay) : !st.autoplay;
      playback.setAutoAdvance(!!st.autoAdvance);
      playback.load(round, {
        time: isLaunch ? launch.seek : undefined,
        cameraMode: (isLaunch ? launch.view : undefined) ?? st.defaultView,
        followed: st.followRecordingPlayer ? undefined : playerSlots(round)[0],
        speed: st.defaultSpeed,
        play: !paused,
      });
    }
    markReady('playback');
    return () => {
      const s = usePlayback.getState();
      carry.current = {
        round: s.round,
        time: playbackClock.getTime(),
        followed: s.followed,
        playerId: s.round?.players[s.followed]?.playerId,
        cameraMode: s.cameraMode,
        playing: s.playing || advancing.current,
      };
      advancing.current = false;
      markReady('playback', false);
      playback.pause();
      playback.load(null);
    };
  }, [round, launch]);

  // auto-advance to the next round of the match
  useEffect(
    () =>
      onEnded((r) => {
        if (!usePlayback.getState().autoAdvance) return;
        const next = nextRoundRef(match, r);
        if (!next) return;
        advancing.current = true;
        switchRound(next);
      }),
    [match],
  );

  return (
    <div
      className="relative h-full w-full overflow-hidden bg-bg"
      data-testid="player-screen"
      data-ready={round && loaded === round ? 'true' : undefined}
    >
      <Viewport3D />
      {round && <HudLayer />}
      {round && scoreboard && <Scoreboard round={round} />}
      {round && <ControlBar />}
      {round && menuOpen && <RoundMenu round={round} match={match} loading={matchLoading} />}
      {loading && (
        <div
          className="absolute inset-0 flex items-center justify-center gap-3 font-display uppercase"
          data-testid="player-loading"
        >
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
