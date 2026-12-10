/**
 * Hotkey actions and default bindings (KeyboardEvent.code). Units bind handlers via the renderer's
 * `useHotkey(action, fn)`; never add raw keydown listeners for these actions.
 * Continuous movement keys for the free cam (WASD etc.) are read with `isKeyDown(code)`.
 */
export interface HotkeyActionMap {
  'playback.toggle': 'Space';
  'playback.speedCycle': 'KeyK';
  'playback.rewind5': 'KeyL';
  'playback.seekBack': 'ArrowLeft';
  'playback.seekForward': 'ArrowRight';
  /** (additive) One frame (1/60 s) back / forward; pauses first. */
  'playback.frameBack': 'Comma';
  'playback.frameForward': 'Period';
  /** (additive) Previous / next timeline event (jumps a little before it). */
  'playback.prevEvent': 'ArrowUp';
  'playback.nextEvent': 'ArrowDown';
  /** (additive) Speed one step down / up the ladder 0.25× … 4×. */
  'playback.slower': 'Minus';
  'playback.faster': 'Equal';
  'player.prev': 'KeyQ';
  'player.next': 'KeyE';
  'player.select1': 'Digit1';
  'player.select2': 'Digit2';
  'player.select3': 'Digit3';
  'player.select4': 'Digit4';
  'player.select5': 'Digit5';
  'player.select6': 'Digit6';
  'player.select7': 'Digit7';
  'player.select8': 'Digit8';
  'player.select9': 'Digit9';
  'player.select10': 'Digit0';
  'camera.toggleOverhead': 'KeyC';
  'camera.free': 'KeyF';
  'camera.thirdPerson': 'KeyT';
  'camera.device': 'KeyV';
  'hud.toggle': 'KeyH';
  'hud.scoreboard': 'Tab';
  /** (additive, unit 102) Performance overlay on / off (Settings › Graphics). */
  'hud.perf': 'F3';
  'controls.toggle': 'KeyR';
  'round.select': 'KeyU';
  'zoom.in': 'PageUp';
  'zoom.out': 'PageDown';
  'floor.down': 'BracketLeft';
  'floor.up': 'BracketRight';
  'floor.auto': 'Backslash';
  'app.back': 'Escape';
}
export type HotkeyAction = keyof HotkeyActionMap;

export const DEFAULT_HOTKEYS: { [A in HotkeyAction]: string } = {
  'playback.toggle': 'Space',
  'playback.speedCycle': 'KeyK',
  'playback.rewind5': 'KeyL',
  'playback.seekBack': 'ArrowLeft',
  'playback.seekForward': 'ArrowRight',
  'playback.frameBack': 'Comma',
  'playback.frameForward': 'Period',
  'playback.prevEvent': 'ArrowUp',
  'playback.nextEvent': 'ArrowDown',
  'playback.slower': 'Minus',
  'playback.faster': 'Equal',
  'player.prev': 'KeyQ',
  'player.next': 'KeyE',
  'player.select1': 'Digit1',
  'player.select2': 'Digit2',
  'player.select3': 'Digit3',
  'player.select4': 'Digit4',
  'player.select5': 'Digit5',
  'player.select6': 'Digit6',
  'player.select7': 'Digit7',
  'player.select8': 'Digit8',
  'player.select9': 'Digit9',
  'player.select10': 'Digit0',
  'camera.toggleOverhead': 'KeyC',
  'camera.free': 'KeyF',
  'camera.thirdPerson': 'KeyT',
  'camera.device': 'KeyV',
  'hud.toggle': 'KeyH',
  'hud.scoreboard': 'Tab',
  'hud.perf': 'F3',
  'controls.toggle': 'KeyR',
  'round.select': 'KeyU',
  'zoom.in': 'PageUp',
  'zoom.out': 'PageDown',
  'floor.down': 'BracketLeft',
  'floor.up': 'BracketRight',
  'floor.auto': 'Backslash',
  'app.back': 'Escape',
};

/** (additive) Free-cam keys read with `isKeyDown`: move W/A/S/D, up X, down Z, fast Shift. */
export const FREE_CAM_MOVE_KEYS: readonly string[] = [
  'KeyW',
  'KeyA',
  'KeyS',
  'KeyD',
  'KeyX',
  'KeyZ',
  'ShiftLeft',
  'ShiftRight',
];

/** (additive) Default "move slow" key of the free cam (`settings.camera.freeCamSlowKey`). */
export const DEFAULT_FREE_CAM_SLOW_KEY = 'CapsLock';

/**
 * (additive) Whether a KeyboardEvent.code can be the free cam's move-slow key: not a free-cam move key,
 * not a hotkey (it would fire the action too), and not Ctrl / Alt / Meta (Ctrl+W, Ctrl+R and the Alt
 * menu of Electron's default application menu would close, reload or steal focus while moving).
 */
export function freeCamSlowKeyAllowed(code: unknown): code is string {
  if (typeof code !== 'string' || !code) return false;
  if (FREE_CAM_MOVE_KEYS.includes(code)) return false;
  if (/^(Control|Alt|Meta|OS)(Left|Right)?$/.test(code)) return false;
  return !Object.values(DEFAULT_HOTKEYS).includes(code);
}
