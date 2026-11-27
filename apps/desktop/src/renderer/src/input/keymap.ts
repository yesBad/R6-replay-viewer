/**
 * Keyboard input (FROZEN API; OWNER of internals: unit 22).
 *   useHotkey(action, handler, { enabled?, repeat?, onUp? })   — bound to DEFAULT_HOTKEYS codes
 *   isKeyDown(code)                                             — continuous keys (free cam)
 * One global keydown/keyup listener; ignores events from text inputs.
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
let installed = false;
let keymap: Record<HotkeyAction, string> = { ...DEFAULT_HOTKEYS };

function isTextTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el?.tagName) return false;
  return (
    el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
  );
}

function install() {
  if (installed || typeof window === 'undefined') return;
  installed = true;
  window.addEventListener('keydown', (e) => {
    if (isTextTarget(e.target)) return;
    pressed.add(e.code);
    let handled = false;
    for (const b of bindings) {
      if (keymap[b.action] !== e.code) continue;
      if (e.repeat && !b.repeat) {
        handled = true;
        continue;
      }
      b.down(e);
      handled = true;
    }
    if (handled) e.preventDefault();
  });
  window.addEventListener('keyup', (e) => {
    pressed.delete(e.code);
    for (const b of bindings) if (b.up && keymap[b.action] === e.code) b.up(e);
  });
  window.addEventListener('blur', () => pressed.clear());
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

/** Imperative binding (engine systems). Returns an unbind function. */
export function bindHotkey(
  action: HotkeyAction,
  down: Handler,
  opts: { repeat?: boolean; onUp?: Handler } = {},
): () => void {
  install();
  const b: Binding = { action, down, up: opts.onUp, repeat: !!opts.repeat };
  bindings.add(b);
  return () => bindings.delete(b);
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
  useEffect(() => {
    if (!enabled) return;
    return bindHotkey(action, (e) => ref.current(e), {
      repeat: opts.repeat,
      onUp: (e) => upRef.current?.(e),
    });
  }, [action, enabled, opts.repeat]);
}
