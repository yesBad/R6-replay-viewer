/**
 * Keyboard input (FROZEN API; OWNER of internals: unit 22).
 *   useHotkey(action, handler, { enabled?, repeat?, onUp? })   — bound to DEFAULT_HOTKEYS codes
 *   bindHotkey(action, down, { repeat?, onUp? })               — imperative (engine systems)
 *   isKeyDown(code)                                             — continuous keys (free cam)
 * One global keydown/keyup listener; ignores events from text inputs and Ctrl/Alt/Meta chords (so
 * browser / OS shortcuts keep working). Window blur releases every held key and fires the `onUp`
 * handlers of held hotkeys (e.g. a held Tab scoreboard never sticks open).
 */
import { DEFAULT_HOTKEYS, type HotkeyAction } from '@r6/shared';
import { useEffect, useRef } from 'react';

type Handler = (e: KeyboardEvent) => void;
interface Binding {
  action: HotkeyAction;
  down: Handler;
  up?: Handler;
  repeat: boolean;
}

const bindings = new Set<Binding>();
const pressed = new Set<string>();
/** Codes whose keydown triggered a hotkey (so keyup fires onUp even if modifiers changed). */
const hotDown = new Set<string>();
let installed = false;
let keymap: Record<HotkeyAction, string> = { ...DEFAULT_HOTKEYS };

/** Human labels for key codes (control bar hints, help). */
const CODE_LABEL: Record<string, string> = {
  Space: 'Space',
  Tab: 'Tab',
  Escape: 'Esc',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  PageUp: 'PgUp',
  PageDown: 'PgDn',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Comma: ',',
  Period: '.',
  Minus: '-',
  Equal: '=',
  CapsLock: 'Caps Lock',
};

function isTextTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el?.tagName) return false;
  if (el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable) return true;
  if (el.tagName !== 'INPUT') return false;
  const type = (el as HTMLInputElement).type;
  // buttons / checkboxes / sliders don't take text: hotkeys stay active
  return !['button', 'checkbox', 'radio', 'range', 'submit', 'reset', 'color'].includes(type);
}

function fireUp(code: string, e: KeyboardEvent) {
  for (const b of [...bindings]) {
    if (!b.up || keymap[b.action] !== code) continue;
    try {
      b.up(e);
    } catch (err) {
      console.error(`[keymap] ${b.action} up`, err);
    }
  }
}

function onKeyDown(e: KeyboardEvent) {
  if (isTextTarget(e.target)) return;
  pressed.add(e.code);
  if (e.ctrlKey || e.altKey || e.metaKey) return;
  let handled = false;
  for (const b of [...bindings]) {
    if (keymap[b.action] !== e.code) continue;
    handled = true;
    if (e.repeat && !b.repeat) continue;
    try {
      b.down(e);
    } catch (err) {
      console.error(`[keymap] ${b.action}`, err);
    }
  }
  if (handled) {
    hotDown.add(e.code);
    e.preventDefault();
  }
}

function onKeyUp(e: KeyboardEvent) {
  pressed.delete(e.code);
  if (!hotDown.delete(e.code)) return;
  fireUp(e.code, e);
}

function onBlur() {
  const held = [...hotDown];
  pressed.clear();
  hotDown.clear();
  for (const code of held) fireUp(code, new KeyboardEvent('keyup', { code }));
}

function install() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
}

export function isKeyDown(code: string): boolean {
  install();
  return pressed.has(code);
}

export function setKeymap(overrides: Partial<Record<HotkeyAction, string>>): void {
  keymap = { ...DEFAULT_HOTKEYS, ...overrides };
}

export function keyFor(action: HotkeyAction): string {
  return keymap[action];
}

/** (additive) Short label of the key bound to an action, e.g. 'Space', 'K', '1', 'PgUp'. */
export function keyLabel(action: HotkeyAction): string {
  return codeLabel(keymap[action] ?? '');
}

/** (additive) Short label of a KeyboardEvent.code, e.g. 'KeyG' → 'G', 'CapsLock' → 'Caps Lock'. */
export function codeLabel(code: string): string {
  if (CODE_LABEL[code]) return CODE_LABEL[code];
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return code;
}

/** (additive) Release all held keys (e.g. when a modal takes focus). */
export function releaseAllKeys(): void {
  onBlur();
}

/** Imperative binding (engine systems). Returns an unbind function. */
export function bindHotkey(
  action: HotkeyAction,
  down: Handler,
  opts: { repeat?: boolean; onUp?: Handler } = {},
): () => void {
  install();
  const b: Binding = { action, down, up: opts.onUp, repeat: !!opts.repeat };
  bindings.add(b);
  return () => {
    bindings.delete(b);
  };
}

export function useHotkey(
  action: HotkeyAction,
  handler: Handler,
  opts: { enabled?: boolean; repeat?: boolean; onUp?: Handler } = {},
): void {
  const ref = useRef(handler);
  ref.current = handler;
  const upRef = useRef(opts.onUp);
  upRef.current = opts.onUp;
  const enabled = opts.enabled ?? true;
  const repeat = !!opts.repeat;
  useEffect(() => {
    if (!enabled) return;
    return bindHotkey(action, (e) => ref.current(e), {
      repeat,
      onUp: (e) => upRef.current?.(e),
    });
  }, [action, enabled, repeat]);
}
