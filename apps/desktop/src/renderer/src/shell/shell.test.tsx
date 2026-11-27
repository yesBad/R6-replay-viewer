import { defaultSettings } from '@r6/shared';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { invoke } from '../bridge';
import { useScreenStore } from '../screens';
import { AppShell } from './AppShell';
import { HubBackground, relFromGameUrl } from './HubBackground';

afterEach(async () => {
  cleanup();
  await invoke('settings:update', defaultSettings());
  useScreenStore.setState({ screen: 'library', params: {}, history: [] });
});

describe('<AppShell/>', () => {
  it('renders the in-game nav with the active tab and navigates', async () => {
    useScreenStore.setState({ screen: 'library', params: {}, history: [] });
    render(
      <AppShell>
        <div data-testid="content">hello</div>
      </AppShell>,
    );
    expect(screen.getByTestId('app-nav')).toBeTruthy();
    expect(screen.getByTestId('content').textContent).toBe('hello');
    expect(screen.getByTestId('nav-library').getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByTestId('nav-settings'));
    expect(useScreenStore.getState().screen).toBe('settings');
    await waitFor(() =>
      expect(screen.getByTestId('nav-settings').getAttribute('aria-selected')).toBe('true'),
    );
    // mock bridge: no install → static background, no video
    expect(screen.getByTestId('shell-bg').dataset.video).toBe('off');
    expect(screen.queryByTestId('hub-video')).toBeNull();
  });

  it('bare mode renders children only', () => {
    render(
      <AppShell bare>
        <div data-testid="player">p</div>
      </AppShell>,
    );
    expect(screen.getByTestId('player')).toBeTruthy();
    expect(screen.queryByTestId('app-nav')).toBeNull();
  });

  it('hides the tabs during first-run', () => {
    useScreenStore.setState({ screen: 'firstRun', params: {}, history: [] });
    render(
      <AppShell>
        <div />
      </AppShell>,
    );
    expect(screen.queryByTestId('nav-library')).toBeNull();
    expect(screen.getByTestId('app-nav').textContent).toContain('Setup');
  });

  it('applies reduced motion and UI scale to the document root', async () => {
    render(
      <AppShell>
        <div />
      </AppShell>,
    );
    await act(async () => {
      await invoke('settings:update', { ui: { reducedMotion: true, scale: 1.25 } });
    });
    await waitFor(() => expect(document.documentElement.dataset.reducedMotion).toBe('true'));
    expect(document.documentElement.style.fontSize).toBe('20px');
  });
});

describe('<HubBackground/>', () => {
  it('lists the hub clips as <source>s when an install is known', () => {
    render(<HubBackground gameDir="C:\\Games\\Siege" enabled />);
    const video = screen.getByTestId('hub-video') as HTMLVideoElement;
    expect(video.muted).toBe(true);
    expect(video.loop).toBe(true);
    const srcs = [...video.querySelectorAll('source')].map((s) => s.getAttribute('src'));
    expect(srcs).toContain('r6asset://game/videos/ui/y11s3_hub_core_playgo.webm');
    expect(srcs.every((s) => s?.startsWith('r6asset://game/videos/ui/'))).toBe(true);
    expect(screen.getByTestId('shell-bg').dataset.video).toBe('loading');
  });

  it('falls back when every candidate fails or when disabled', () => {
    const { rerender } = render(<HubBackground gameDir="C:\\Games\\Siege" enabled />);
    const sources = screen.getByTestId('hub-video').querySelectorAll('source');
    // a failing non-last <source> (React propagates its error to <video>) must not end the chain
    fireEvent.error(sources[0]);
    expect(screen.getByTestId('shell-bg').dataset.video).toBe('loading');
    fireEvent.error(sources[sources.length - 1]);
    expect(screen.getByTestId('shell-bg').dataset.video).toBe('unavailable');
    expect(screen.queryByTestId('hub-video')).toBeNull();
    rerender(<HubBackground gameDir="C:\\Games\\Siege" enabled={false} />);
    expect(screen.getByTestId('shell-bg').dataset.video).toBe('off');
  });

  it('maps r6asset game URLs back to relative paths', () => {
    expect(relFromGameUrl('r6asset://game/videos/ui/y11s3_hub_core_playgo.webm')).toBe(
      'videos/ui/y11s3_hub_core_playgo.webm',
    );
    expect(relFromGameUrl('https://x/y')).toBeUndefined();
  });
});
