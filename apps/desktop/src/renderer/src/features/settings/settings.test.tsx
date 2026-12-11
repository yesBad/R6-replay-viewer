/**
 * Settings screen on the built-in mock bridge (no window.r6): changes go through settings:update and are
 * visible via settings:get.
 */
import { TEAM_COLOR_PRESETS } from '@r6/game-data';
import { defaultSettings } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, invoke } from '../../bridge';
import { useScreenStore } from '../../screens';
import { resetInstallForTest } from '../../shell/install';
import { addDir, HUD_ORDER, pathOrUnset, sectionDefaults } from './model';
import { SettingsScreen } from './SettingsScreen';
import { installSummary } from './sectionsSystem';
import { setSettingsSection } from './store';

/**
 * Route some channels to test handlers; everything else goes to the mock bridge. Returns the calls seen
 * by the handlers.
 */
function interceptBridge(handlers: Record<string, (...args: unknown[]) => unknown>) {
  const bridge = getBridge();
  const original = bridge.invoke.bind(bridge) as (channel: string, ...args: unknown[]) => Promise<unknown>;
  const seen: { channel: string; args: unknown[] }[] = [];
  vi.spyOn(bridge, 'invoke').mockImplementation((async (channel: string, ...args: unknown[]) => {
    const h = handlers[channel];
    if (!h) return original(channel, ...args);
    seen.push({ channel, args });
    return h(...args);
  }) as typeof bridge.invoke);
  return seen;
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  resetInstallForTest();
});
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  await invoke('settings:update', defaultSettings());
  setSettingsSection('game');
});

describe('settings model', () => {
  it('section defaults restore the right keys', () => {
    const d = defaultSettings();
    expect(sectionDefaults('camera')).toEqual({ camera: d.camera });
    expect(sectionDefaults('teams')).toEqual({ ui: { teamColors: d.ui.teamColors } });
    // Optional paths are cleared with null (main deletes the key).
    expect(sectionDefaults('game').core).toEqual({ gameDir: null, replayDirs: [] });
    expect(sectionDefaults('game').library?.archiveDir).toBeNull();
    expect(sectionDefaults('storage')).toEqual({ assets: { cacheDir: null } });
    expect(sectionDefaults('hud').hud).toEqual(d.hud);
    expect(Object.keys(sectionDefaults('graphics'))).toEqual(['render', 'assets']);
    expect(sectionDefaults('builds')).toEqual({ depot: { autoDownload: false, maxDownloads: null } });
  });
  it('treats empty and null paths as unset', () => {
    expect(pathOrUnset('')).toBeUndefined();
    expect(pathOrUnset(null)).toBeUndefined();
    expect(pathOrUnset('  ')).toBeUndefined();
    expect(pathOrUnset('D:\\Archive')).toBe('D:\\Archive');
  });
  it('summarises optional install details defensively', () => {
    expect(installSummary({ exists: true })).toBeUndefined();
    const info = { exists: true, version: 'Y11S3', buildId: '9.1.2', replayCount: 1 };
    expect(installSummary(info)).toBe('Y11S3 · build 9.1.2 · 1 replay');
    const junk = { exists: true, version: 3, buildId: { x: 1 }, replayCount: Number.NaN };
    expect(installSummary(junk as unknown as { exists: boolean })).toBeUndefined();
  });
  it('dedupes replay dirs', () => {
    expect(addDir(['C:\\A'], 'c:\\a\\')).toEqual(['C:\\A']);
    expect(addDir(['C:\\A'], 'D:\\B')).toEqual(['C:\\A', 'D:\\B']);
  });
  it('labels every HUD element', () => {
    expect([...HUD_ORDER].sort()).toEqual(Object.keys(defaultSettings().hud.elements).sort());
  });
});

describe('<SettingsScreen/>', () => {
  it('renders all sections and becomes ready', async () => {
    render(<SettingsScreen />);
    await waitFor(() => expect(screen.getByTestId('settings').dataset.ready).toBe('true'));
    expect(window.__r6test === undefined || window.__r6test.isReady('settings')).toBe(true);
    for (const id of [
      'game',
      'builds',
      'assets',
      'teams',
      'camera',
      'audio',
      'graphics',
      'hud',
      'playback',
      'storage',
    ]) {
      fireEvent.click(screen.getByTestId(`settings-tab-${id}`));
      expect(screen.getByTestId(`settings-section-${id}`)).toBeTruthy();
    }
  });

  it('applies a team colour preset and per-team swatches', async () => {
    setSettingsSection('teams');
    render(<SettingsScreen />);
    const preset = TEAM_COLOR_PRESETS[TEAM_COLOR_PRESETS.length - 1];
    fireEvent.click(screen.getByTestId(`team-preset-${preset.id}`));
    await waitFor(async () => expect((await invoke('settings:get')).ui.teamColors).toEqual(preset.colors));
    await waitFor(() =>
      expect(screen.getByTestId(`team-preset-${preset.id}`).getAttribute('aria-pressed')).toBe('true'),
    );
    fireEvent.click(screen.getByTestId('team-1-swatch-purple'));
    await waitFor(async () => expect((await invoke('settings:get')).ui.teamColors[1]).toBe('#9D5CF6'));
    fireEvent.click(screen.getByTestId('team-swap'));
    await waitFor(async () => expect((await invoke('settings:get')).ui.teamColors[0]).toBe('#9D5CF6'));
  });

  it('commits the FOV slider (debounced) and toggles invert Y', async () => {
    setSettingsSection('camera');
    render(<SettingsScreen />);
    const fov = screen.getByTestId('setting-camera-fov') as HTMLInputElement;
    fireEvent.change(fov, { target: { value: '72' } });
    expect(fov.value).toBe('72'); // draft shows immediately
    await waitFor(async () => expect((await invoke('settings:get')).camera.fovDeg).toBe(72));
    fireEvent.click(screen.getByTestId('setting-camera-invert'));
    await waitFor(async () => expect((await invoke('settings:get')).camera.invertY).toBe(true));
  });

  it('rebinds move slow: refuses taken keys, Esc cancels without leaving, a free key commits', async () => {
    setSettingsSection('camera');
    useScreenStore.setState({ screen: 'settings', params: {}, history: [{ screen: 'library', params: {} }] });
    render(<SettingsScreen />);
    const btn = screen.getByTestId('setting-camera-slow-key');
    expect(btn.textContent).toBe('Caps Lock');
    fireEvent.click(btn);
    expect(btn.textContent).toBe('Press a key…');
    fireEvent.keyDown(window, { code: 'KeyQ', key: 'q' });
    expect(screen.getByTestId('setting-camera-slow-key-refused').textContent).toBe('Q is taken');
    fireEvent.keyDown(window, { code: 'ControlLeft', key: 'Control' });
    expect(btn.textContent).toBe('Press a key…');
    fireEvent.keyDown(window, { code: 'Escape', key: 'Escape' });
    expect(btn.textContent).toBe('Caps Lock');
    expect(useScreenStore.getState().screen).toBe('settings');
    fireEvent.click(btn);
    fireEvent.keyDown(window, { code: 'KeyG', key: 'g' });
    await waitFor(async () => expect((await invoke('settings:get')).camera.freeCamSlowKey).toBe('KeyG'));
    expect(btn.textContent).toBe('G');
  });

  it('changes audio bus volume and quality settings', async () => {
    setSettingsSection('audio');
    render(<SettingsScreen />);
    const bus = screen.getByTestId('setting-audio-bus-weapons') as HTMLInputElement;
    fireEvent.change(bus, { target: { value: '0.25' } });
    fireEvent.pointerUp(bus);
    await waitFor(async () => expect((await invoke('settings:get')).audio.buses.weapons).toBe(0.25));
    fireEvent.click(screen.getByTestId('setting-audio-hrtf'));
    await waitFor(async () => expect((await invoke('settings:get')).audio.hrtf).toBe(false));

    fireEvent.click(screen.getByTestId('settings-tab-graphics'));
    fireEvent.click(screen.getByTestId('setting-render-quality-ultra'));
    await waitFor(async () => expect((await invoke('settings:get')).render.quality).toBe('ultra'));
    fireEvent.keyDown(screen.getByTestId('setting-texture-tier'), { key: 'ArrowRight' });
    await waitFor(async () => expect((await invoke('settings:get')).assets.textureTier).toBe(3));
  });

  it('toggles HUD elements and resets a section after confirmation', async () => {
    setSettingsSection('hud');
    render(<SettingsScreen />);
    fireEvent.click(screen.getByTestId('setting-hud-killFeed'));
    await waitFor(async () => expect((await invoke('settings:get')).hud.elements.killFeed).toBe(false));
    fireEvent.click(screen.getByTestId('settings-reset'));
    await act(async () => {
      fireEvent.click(await screen.findByTestId('reset-confirm-ok'));
    });
    await waitFor(async () => expect((await invoke('settings:get')).hud.elements.killFeed).toBe(true));
  });

  it('removes extra replay folders', async () => {
    await invoke('settings:update', { core: { replayDirs: ['D:\\Replays', 'E:\\Old'] } });
    render(<SettingsScreen />);
    await waitFor(() => expect(screen.getAllByTestId('replay-dir')).toHaveLength(2));
    fireEvent.click(screen.getByLabelText('Remove D:\\Replays'));
    await waitFor(async () => expect((await invoke('settings:get')).core.replayDirs).toEqual(['E:\\Old']));
  });

  it('adds a replay folder through library:addReplayDir', async () => {
    const seen = interceptBridge({
      'app:showOpenDialog': () => ['F:\\Backups'],
      'library:addReplayDir': () => undefined,
    });
    render(<SettingsScreen />);
    fireEvent.click(screen.getByTestId('add-replay-dir'));
    await waitFor(() =>
      expect(seen.find((c) => c.channel === 'library:addReplayDir')?.args).toEqual(['F:\\Backups']),
    );
  });

  it('falls back to settings when library:addReplayDir is unavailable', async () => {
    interceptBridge({ 'app:showOpenDialog': () => ['F:\\Backups'] }); // mock bridge has no addReplayDir
    render(<SettingsScreen />);
    fireEvent.click(screen.getByTestId('add-replay-dir'));
    await waitFor(async () =>
      expect((await invoke('settings:get')).core.replayDirs).toEqual(['F:\\Backups']),
    );
    await waitFor(() => expect(screen.getAllByTestId('replay-dir')).toHaveLength(1));
  });

  it('archiving is opt-in: nothing is archived until a folder is chosen', async () => {
    let pick: string[] | null = null;
    interceptBridge({ 'app:showOpenDialog': () => pick });
    render(<SettingsScreen />);
    const toggle = () => screen.getByTestId('setting-archive');
    // Off by default (archiveEnabled false, no folder). The toggle still shows `archiveEnabled && archiveDir`
    // (a stored true without a folder is normalised to false by the main-process store on load).
    expect((await invoke('settings:get')).library.archiveEnabled).toBe(false);
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    fireEvent.click(toggle()); // dialog cancelled → still off, nothing written
    await waitFor(async () => expect((await invoke('settings:get')).library.archiveDir).toBeUndefined());
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    pick = ['G:\\Archive'];
    fireEvent.click(toggle());
    await waitFor(async () =>
      expect((await invoke('settings:get')).library).toMatchObject({
        archiveEnabled: true,
        archiveDir: 'G:\\Archive',
      }),
    );
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));

    fireEvent.click(toggle());
    await waitFor(async () => expect((await invoke('settings:get')).library.archiveEnabled).toBe(false));
    expect(toggle().getAttribute('aria-checked')).toBe('false');
  });

  it('Escape goes back', async () => {
    useScreenStore.setState({ screen: 'settings', params: {}, history: [{ screen: 'library', params: {} }] });
    render(<SettingsScreen />);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useScreenStore.getState().screen).toBe('library');
  });
});
