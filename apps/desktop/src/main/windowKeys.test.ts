import { describe, expect, it } from 'vitest';
import { type WindowKeyInput, windowKeyAction } from './windowKeys';

const key = (k: string, mods: Partial<WindowKeyInput> = {}): WindowKeyInput => ({
  type: 'keyDown',
  key: k,
  code: k.length === 1 ? `Key${k.toUpperCase()}` : k,
  control: false,
  shift: false,
  alt: false,
  meta: false,
  ...mods,
});

describe('windowKeyAction', () => {
  it('F11 toggles full screen in every build', () => {
    expect(windowKeyAction(key('F11'), false)).toBe('fullscreen');
    expect(windowKeyAction(key('F11'), true)).toBe('fullscreen');
    expect(windowKeyAction(key('F11', { alt: true }), true)).toBeNull();
  });

  it('developer tools and reload only in dev builds', () => {
    for (const k of [
      key('F12'),
      key('I', { control: true, shift: true }),
      key('i', { control: true, shift: true }),
    ])
      expect([windowKeyAction(k, true), windowKeyAction(k, false)]).toEqual(['devtools', null]);
    expect([windowKeyAction(key('F5'), true), windowKeyAction(key('F5'), false)]).toEqual(['reload', null]);
    // Ctrl+Shift+I on another layout (Russian: key 'Ш') still matches by code
    expect(windowKeyAction({ ...key('Ш', { control: true, shift: true }), code: 'KeyI' }, true)).toBe(
      'devtools',
    );
  });

  it('leaves the free-camera keys alone: Ctrl, Alt and their chords', () => {
    for (const k of [
      key('Control', { control: true }),
      key('Alt', { alt: true }),
      key('w', { control: true }),
      key('w', { alt: true }),
      key('e', { alt: true }),
      key('z', { control: true }),
      key('r', { control: true }),
      key('r', { control: true, shift: true }),
      key('i', { control: true }),
    ])
      expect(windowKeyAction(k, true)).toBeNull();
  });

  it('ignores key-up and auto-repeat', () => {
    expect(windowKeyAction({ ...key('F11'), type: 'keyUp' }, true)).toBeNull();
    expect(windowKeyAction({ ...key('F12'), isAutoRepeat: true }, true)).toBeNull();
  });
});
