import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindHotkey, isKeyDown, keyFor, keyLabel, releaseAllKeys, setKeymap } from './keymap';

const key = (
  type: 'keydown' | 'keyup',
  code: string,
  init: KeyboardEventInit = {},
  target: EventTarget = window,
) => {
  const e = new KeyboardEvent(type, { code, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
};

describe('keymap', () => {
  const offs: (() => void)[] = [];
  afterEach(() => {
    for (const o of offs.splice(0)) o();
    setKeymap({});
    releaseAllKeys();
  });

  it('fires bindings for their code only, prevents default, and unbinds', () => {
    const down = vi.fn();
    const off = bindHotkey('playback.toggle', down);
    const e = key('keydown', 'Space');
    key('keyup', 'Space');
    key('keydown', 'KeyK');
    key('keyup', 'KeyK');
    expect(down).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
    off();
    key('keydown', 'Space');
    key('keyup', 'Space');
    expect(down).toHaveBeenCalledTimes(1);
  });

  it('ignores auto-repeat unless the binding opts in', () => {
    const once = vi.fn();
    const rep = vi.fn();
    offs.push(bindHotkey('playback.speedCycle', once), bindHotkey('playback.rewind5', rep, { repeat: true }));
    key('keydown', 'KeyK');
    key('keydown', 'KeyK', { repeat: true });
    key('keydown', 'KeyL');
    key('keydown', 'KeyL', { repeat: true });
    key('keyup', 'KeyK');
    key('keyup', 'KeyL');
    expect(once).toHaveBeenCalledTimes(1);
    expect(rep).toHaveBeenCalledTimes(2);
  });

  it('ignores text inputs and Ctrl/Alt/Meta chords, but not buttons', () => {
    const down = vi.fn();
    offs.push(bindHotkey('hud.toggle', down));
    const input = document.createElement('input');
    const button = document.createElement('input');
    button.type = 'checkbox';
    document.body.append(input, button);
    key('keydown', 'KeyH', {}, input);
    key('keydown', 'KeyH', { ctrlKey: true });
    key('keyup', 'KeyH');
    expect(down).not.toHaveBeenCalled();
    key('keydown', 'KeyH', {}, button);
    expect(down).toHaveBeenCalledTimes(1);
    input.remove();
    button.remove();
  });

  it('tracks held keys and releases them (with onUp) on window blur', () => {
    const up = vi.fn();
    offs.push(bindHotkey('hud.scoreboard', () => undefined, { onUp: up }));
    key('keydown', 'Tab');
    key('keydown', 'KeyW');
    expect(isKeyDown('Tab')).toBe(true);
    expect(isKeyDown('KeyW')).toBe(true);
    window.dispatchEvent(new Event('blur'));
    expect(up).toHaveBeenCalledTimes(1);
    expect(isKeyDown('Tab')).toBe(false);
    expect(isKeyDown('KeyW')).toBe(false);
    // a later keyup does not fire onUp twice
    key('keyup', 'Tab');
    expect(up).toHaveBeenCalledTimes(1);
  });

  it('supports remapping and key labels', () => {
    const down = vi.fn();
    offs.push(bindHotkey('round.select', down));
    setKeymap({ 'round.select': 'KeyY' });
    expect(keyFor('round.select')).toBe('KeyY');
    key('keydown', 'KeyU');
    key('keyup', 'KeyU');
    key('keydown', 'KeyY');
    key('keyup', 'KeyY');
    expect(down).toHaveBeenCalledTimes(1);
    setKeymap({});
    expect(keyLabel('round.select')).toBe('U');
    expect(keyLabel('playback.toggle')).toBe('Space');
    expect(keyLabel('player.select10')).toBe('0');
    expect(keyLabel('zoom.in')).toBe('PgUp');
  });
});
