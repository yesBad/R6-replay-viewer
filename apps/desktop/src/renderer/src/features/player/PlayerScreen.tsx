/**
 * Player screen (FROZEN composition; unit 22 owns): loads the round, then
 * `<Viewport3D/> <HudLayer/> <Scoreboard/>(Tab) <ControlBar/> <RoundMenu/>(U)` and the game hotkeys,
 * plus (unit 102) the performance overlay (F3) and the one-time Target 60 fps prompt, and (unit 139) a
 * non-blocking notice when the round has no player positions (legacy format, header-only file).
 *
 * Loading rules:
 *  - first open: settings.playback defaults (speed, autoplay, follow recording player, default view);
 *    launch options (seek / paused / view) apply once, to the launch round only
 *  - round switch (U menu / auto-advance): keeps speed, camera mode, the followed player (by playerId)
 *    and the playing state
 * Test hook: `__r6test.call('playback')` → current playback state; feature `playback` is marked ready.
 *
 * Loading screen (unit 32): every round the screen opens (first open, U menu, auto-advance, OS open)
 * starts a loading session (features/loading) and shows <LoadingOverlay/> over the viewport, HUD and
 * controls until the round, map and operators are ready. Playback that should start playing is held
 * paused until then (unless the user toggles it meanwhile). A failed parse stays on the loading screen
 * with Back / Retry (Retry remounts the screen with the round's cache entry dropped).
 * Test hook: `__r6test.call('loading')` → stage states (session.ts `loadingTestState`).
 * `data-ready` on the screen: the round is in playback and the loading screen is gone.
 */
import type { CameraMode, RoundData, RoundRef } from '@r6/shared';
import { useEffect, useRef, useState } from 'react';
import { invoke } from '../../bridge';
import {
  beginAssetDemand,
  endAssetDemand,
  invalidate,
  ipcErrorMessage,
  roundKey,
  useLaunchOptions,
  useLoadSignals,
  useMatch,
  useRound,
  useSettings,
} from '../../data';
import { goBack } from '../../screens';
import { markReady, registerTestHook } from '../../test/r6test';
import { Viewport3D } from '../engine';
import { HudLayer } from '../hud';
import { PerfOverlay } from '../hud/PerfOverlay';
import {
  beginLoading,
  endLoading,
  feedLoading,
  LoadingBackground,
  LoadingOverlay,
  loadingTestState,
  useLoading,
} from '../loading';
import { getSceneAt } from '../playback/scene';
import { playerSlots } from '../playback/slots';
import { onEnded, playback, playbackClock, usePlayback } from '../playback/store';
import { Scoreboard } from '../scoreboard';
import { ControlBar } from './ControlBar';
import { bindGameHotkeys } from './hotkeys';
import { PerfPrompt } from './PerfPrompt';
import { RoundMenu } from './RoundMenu';
import { RoundNotice } from './RoundNotice';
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

/** Heroes whose models the characters system loads for a round. */
function roundHeroes(round: RoundData): string[] {
  return [...new Set(round.players.map((p) => p.operator.heroName).filter((h): h is string => !!h))];
}

export function PlayerScreen({ round: ref }: PlayerScreenProps) {
  // Retry after a failed load: drop the round's cached request and remount the view
  const [attempt, setAttempt] = useState(0);
  const key = roundKey(ref);
  // unit 97: asset jobs requested while the player is open belong to this session; closing it releases them
  // (round switches keep it: same map). The round request itself is held by useRound per round.
  useEffect(() => {
    const token = beginAssetDemand();
    return () =>
      endAssetDemand(token, (t) => {
        invoke('assets:releaseDemand', t).catch(() => undefined);
      });
  }, []);
  return (
    <PlayerView
      key={attempt}
      round={ref}
      onRetry={() => {
        invalidate(`round:${key}`);
        setAttempt((a) => a + 1);
      }}
    />
  );
}

function PlayerView({ round: ref, onRetry }: PlayerScreenProps & { onRetry(): void }) {
  const key = roundKey(ref);
  const req = useRound(ref);
  // useRound keeps the previous round (or error) while the next one loads: only take what changed since
  // this key was opened
  const stale = useRef<{ key: string; round: RoundData | undefined; error: string | undefined } | null>(null);
  if (stale.current?.key !== key) stale.current = { key, round: req.data, error: req.error };
  const signal = useLoadSignals((s) => s.rounds[key]);
  const round = !req.loading && req.data !== stale.current.round ? req.data : undefined;
  const error = round
    ? undefined
    : signal?.phase === 'error'
      ? (signal.message ?? 'Failed to load the round')
      : !req.loading && req.error && req.error !== stale.current.error
        ? ipcErrorMessage(req.error)
        : undefined;
  const { data: launch } = useLaunchOptions();
  const { settings } = useSettings();
  const { data: match, loading: matchLoading } = useMatch(
    round?.matchId ?? ('matchId' in ref ? ref.matchId : undefined),
  );
  const loadingActive = useLoading((s) => s.key !== key || s.active);
  /** Playback that should play once the loading screen is gone (held paused while it is up). */
  const holdPlay = useRef<RoundData | null>(null);
  const scoreboard = usePlayback((s) => s.scoreboardOpen);
  const menuOpen = usePlayback((s) => s.roundMenuOpen);
  const loaded = usePlayback((s) => s.round);
  const carry = useRef<Carry | null>(null);
  const advancing = useRef(false);
  const refRef = useRef(ref);
  refRef.current = ref;
  const keyRef = useRef(key);
  keyRef.current = key;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  /** Round under the HUD / controls: this key's round, else the previous one while the next loads. */
  const shown = round ?? loaded ?? undefined;

  useEffect(() => bindGameHotkeys(), []);
  useEffect(() => registerTestHook('playback', playbackTestState), []);
  useEffect(() => registerTestHook('loading', loadingTestState), []);

  // one loading session per opened round
  useEffect(() => {
    beginLoading(key);
    return () => endLoading(key);
  }, [key]);
  useEffect(() => {
    feedLoading(
      key,
      round
        ? { loaded: true, error: undefined, round, worldId: round.header.worldId, heroes: roundHeroes(round) }
        : { loaded: false, error, round: undefined },
    );
  }, [key, round, error]);
  // release held playback when the loading screen goes away; a user toggle while loading cancels it
  useEffect(() => {
    const offPlay = usePlayback.subscribe((s, prev) => {
      if (holdPlay.current && s.playing !== prev.playing) holdPlay.current = null;
    });
    const offLoad = useLoading.subscribe((s) => {
      const held = holdPlay.current;
      if (!held || s.active || s.key !== key) return;
      holdPlay.current = null;
      const pb = usePlayback.getState();
      if (pb.round === held && !pb.playing && !pb.ended) playback.play();
    });
    return () => {
      offPlay();
      offLoad();
    };
  }, [key]);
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
    // while the loading screen is up, load paused and play once it is gone
    const ld = useLoading.getState();
    const holding = ld.key !== keyRef.current || ld.active;
    const play = (want: boolean) => (holding ? false : want);
    let wantPlay = false;
    if (prev && prev.round === round) {
      // same round re-run (React StrictMode double effects in dev): restore exactly
      wantPlay = prev.playing;
      playback.load(round, {
        time: prev.time,
        cameraMode: prev.cameraMode,
        followed: prev.followed,
        play: play(wantPlay),
      });
    } else if (prev) {
      const i = prev.playerId ? round.players.findIndex((p) => p.playerId === prev.playerId) : -1;
      wantPlay = prev.playing;
      playback.load(round, {
        cameraMode: prev.cameraMode,
        followed: i >= 0 ? i : undefined,
        play: play(wantPlay),
      });
    } else {
      const isLaunch =
        !launchConsumed && !!launch.round && roundKey(launch.round) === roundKey(refRef.current);
      if (isLaunch) launchConsumed = true;
      const paused = isLaunch ? (launch.paused ?? !st.autoplay) : !st.autoplay;
      playback.setAutoAdvance(!!st.autoAdvance);
      wantPlay = !paused;
      playback.load(round, {
        time: isLaunch ? launch.seek : undefined,
        cameraMode: (isLaunch ? launch.view : undefined) ?? st.defaultView,
        followed: st.followRecordingPlayer ? undefined : playerSlots(round)[0],
        speed: st.defaultSpeed,
        play: play(wantPlay),
      });
    }
    holdPlay.current = holding && wantPlay ? round : null;
    markReady('playback');
    return () => {
      const s = usePlayback.getState();
      carry.current = {
        round: s.round,
        time: playbackClock.getTime(),
        followed: s.followed,
        playerId: s.round?.players[s.followed]?.playerId,
        cameraMode: s.cameraMode,
        playing: s.playing || advancing.current || holdPlay.current === s.round,
      };
      advancing.current = false;
      holdPlay.current = null;
      markReady('playback', false);
      // a round switch keeps the previous round loaded (paused, under the loading screen) until the next
      // one arrives, so the engine keeps the map of a same-map switch; leaving the player unloads it
      playback.pause();
    };
  }, [round, launch]);
  useEffect(
    () => () => {
      markReady('playback', false);
      playback.pause();
      playback.load(null);
    },
    [],
  );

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
      data-ready={round && loaded === round && !loadingActive ? 'true' : undefined}
      data-loading={loadingActive ? 'true' : undefined}
    >
      <Viewport3D />
      {shown && <HudLayer />}
      {shown && scoreboard && <Scoreboard round={shown} />}
      {shown && <ControlBar />}
      {shown && <PerfOverlay />}
      {shown && <PerfPrompt loading={loadingActive} />}
      {shown && <RoundNotice round={shown} match={match} loading={loadingActive} />}
      {shown && !loadingActive && <LoadingBackground />}
      <LoadingOverlay
        roundKey={key}
        roundRef={ref}
        round={round}
        match={match}
        onBack={goBack}
        onRetry={error ? onRetry : undefined}
      />
      {shown && menuOpen && <RoundMenu round={shown} match={match} loading={matchLoading} />}
    </div>
  );
}
