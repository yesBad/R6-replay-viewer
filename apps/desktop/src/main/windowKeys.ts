/**
 * Window keys handled in the main process (unit 147). The app runs without an application menu
 * (`Menu.setApplicationMenu(null)`), so Ctrl and Alt reach the renderer for the free camera instead of
 * Electron's default menu (Alt focused its hidden menu bar, Ctrl+W closed the window, Ctrl+R reloaded).
 * The few menu shortcuts worth keeping are handled here, from `before-input-event`:
 *   F11                      full screen (every build)
 *   F12 / Ctrl+Shift+I       developer tools (dev builds only)
 *   F5                       reload (dev builds only; not Ctrl+R: Ctrl is the free cam's down key and R a hotkey)
 * Letter keys match `code`, so they work on any keyboard layout.
 */

/** The `before-input-event` fields this needs (Electron's `Input`). */
export interface WindowKeyInput {
  type: string;
  key: string;
  /** Physical key (`KeyI`); layout-independent. */
  code?: string;
  control: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  isAutoRepeat?: boolean;
}

export type WindowKeyAction = 'fullscreen' | 'devtools' | 'reload';

export function windowKeyAction(input: WindowKeyInput, dev: boolean): WindowKeyAction | null {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return null;
  const mods = input.control || input.shift || input.alt || input.meta;
  const key = input.key;
  if (key === 'F11' && !mods) return 'fullscreen';
  if (!dev) return null;
  if (key === 'F12' && !mods) return 'devtools';
  if (input.code === 'KeyI' && input.control && input.shift && !input.alt && !input.meta) return 'devtools';
  if (key === 'F5' && !mods) return 'reload';
  return null;
}
