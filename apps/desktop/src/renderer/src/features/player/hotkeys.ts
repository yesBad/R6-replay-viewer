/**
 * The player screen's full key map: one entry per HotkeyAction (the mapped type makes a missing action a
 * compile error). Defaults (docs/research/ux-style.md): Space play/pause, K speed, L rewind 5 s,
 * ←/→ seek ∓5 s, Q/E previous/next player, 1–5 / 6–0 follow team 0 / team 1, C overhead, F free cam,
 * T third person, V device, H HUD, Tab scoreboard (hold), F3 performance overlay (unit 102), R control bar,
 * U rounds, PgUp/PgDn zoom, [ / ] / \ floor down / up / auto, Esc back; unit 100: , / . frame step,
 * ↑ / ↓ previous / next event, − / = slower / faster. Held seek keys repeat through the per-frame seek
 * coalescer (./transport.ts).
 */
import type { HotkeyAction } from '@r6/shared';
import { getSettings, updateSettings } from '../../data';
import { bindHotkey } from '../../input/keymap';
import { goBack } from '../../screens';
import { type PlaybackState, playback, usePlayback } from '../playback/store';
import { frameStep, jumpToEvent, seekRelative } from './transport';

export interface HotkeySpec {
  /** `repeat` is true for key auto-repeat (only when `repeat` is set below). */
  down(repeat?: boolean): void;
  up?(): void;
  /** Fire on key auto-repeat. */
  repeat?: boolean;
  /** Evaluated at press time; disabled actions are swallowed (no handler call). */
  enabled?(s: PlaybackState): boolean;
  /** Short description (help / tooltips). */
  label: string;
}

const select = (slot: number): HotkeySpec => ({
  down: () => playback.followSlot(slot),
  label: slot < 5 ? `Follow blue player ${slot + 1}` : `Follow orange player ${slot - 4}`,
});

/** Q / E double as the free cam's down / up keys (read with isKeyDown), so they don't switch players there. */
const notFree = (s: PlaybackState) => s.cameraMode !== 'free';

export const GAME_HOTKEYS: { [A in HotkeyAction]: HotkeySpec } = {
  'playback.toggle': { down: () => playback.toggle(), label: 'Play / pause' },
  'playback.speedCycle': { down: () => playback.cycleSpeed(), label: 'Playback speed' },
  'playback.rewind5': { down: (r) => seekRelative(-5, r), repeat: true, label: 'Rewind 5 s' },
  'playback.seekBack': { down: (r) => seekRelative(-5, r), repeat: true, label: 'Back 5 s' },
  'playback.seekForward': { down: (r) => seekRelative(5, r), repeat: true, label: 'Forward 5 s' },
  'playback.frameBack': { down: (r) => frameStep(-1, r), repeat: true, label: 'Frame back' },
  'playback.frameForward': { down: (r) => frameStep(1, r), repeat: true, label: 'Frame forward' },
  'playback.prevEvent': { down: (r) => jumpToEvent(-1, r), repeat: true, label: 'Previous event' },
  'playback.nextEvent': { down: (r) => jumpToEvent(1, r), repeat: true, label: 'Next event' },
  'playback.slower': { down: () => playback.stepSpeed(-1), label: 'Slower' },
  'playback.faster': { down: () => playback.stepSpeed(1), label: 'Faster' },
  'player.prev': { down: () => playback.nextPlayer(-1), enabled: notFree, label: 'Previous player' },
  'player.next': { down: () => playback.nextPlayer(1), enabled: notFree, label: 'Next player' },
  'player.select1': select(0),
  'player.select2': select(1),
  'player.select3': select(2),
  'player.select4': select(3),
  'player.select5': select(4),
  'player.select6': select(5),
  'player.select7': select(6),
  'player.select8': select(7),
  'player.select9': select(8),
  'player.select10': select(9),
  'camera.toggleOverhead': { down: () => playback.toggleCameraMode('overhead'), label: 'Overhead view' },
  'camera.free': { down: () => playback.toggleCameraMode('free'), label: 'Free camera' },
  'camera.thirdPerson': { down: () => playback.toggleCameraMode('follow3p'), label: 'Third person' },
  'camera.device': { down: () => playback.toggleCameraMode('device'), label: 'Drone / camera view' },
  'hud.toggle': { down: () => playback.toggleHud(), label: 'Hide HUD' },
  'hud.scoreboard': {
    down: () => playback.setScoreboard(true),
    up: () => playback.setScoreboard(false),
    label: 'Scoreboard (hold)',
  },
  'hud.perf': {
    down: () => void updateSettings({ render: { perfOverlay: !getSettings().render.perfOverlay } }),
    label: 'Performance overlay',
  },
  'controls.toggle': { down: () => playback.toggleControls(), label: 'Show / hide controls' },
  'round.select': { down: () => playback.toggleRoundMenu(), label: 'Rounds' },
  'zoom.in': { down: () => playback.zoomBy(1), repeat: true, label: 'Zoom in' },
  'zoom.out': { down: () => playback.zoomBy(-1), repeat: true, label: 'Zoom out' },
  'floor.down': { down: () => playback.stepFloor(-1), label: 'Floor down' },
  'floor.up': { down: () => playback.stepFloor(1), label: 'Floor up' },
  'floor.auto': { down: () => playback.setFloor('auto'), label: 'Floor: auto' },
  'app.back': {
    down: () => {
      const s = usePlayback.getState();
      if (s.roundMenuOpen) playback.setRoundMenu(false);
      else if (s.scoreboardOpen) playback.setScoreboard(false);
      else goBack();
    },
    label: 'Back',
  },
};

/** Bind every game hotkey; returns the unbind function. */
export function bindGameHotkeys(): () => void {
  const offs = (Object.keys(GAME_HOTKEYS) as HotkeyAction[]).map((action) => {
    const spec = GAME_HOTKEYS[action];
    const ok = () => !spec.enabled || spec.enabled(usePlayback.getState());
    return bindHotkey(
      action,
      (e) => {
        if (ok()) spec.down(e.repeat);
      },
      { repeat: spec.repeat, onUp: spec.up ? () => spec.up?.() : undefined },
    );
  });
  return () => {
    for (const off of offs) off();
  };
}
