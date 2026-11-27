import { createMockRound, MOCK_FLOORS } from '@r6/shared';
import { act, cleanup, render, screen } from '@testing-library/react';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { playback } from '../playback/store';
import { Minimap } from './Minimap';
import { activeMinimapSink, attachMinimapSink, minimapHost, toneMappingFunction } from './minimapRender';
import { OverheadOverlay } from './overlay';

afterEach(() => {
  cleanup();
  act(() => minimapHost.set(false));
  playback.load(null);
});

describe('tone mapping pass (render target → main view look)', () => {
  it("uses the renderer's tone mapping function from three's shader chunk", () => {
    const chunk = THREE.ShaderChunk.tonemapping_pars_fragment;
    for (const mode of [
      THREE.LinearToneMapping,
      THREE.ReinhardToneMapping,
      THREE.CineonToneMapping,
      THREE.ACESFilmicToneMapping,
      THREE.AgXToneMapping,
      THREE.NeutralToneMapping,
    ]) {
      const fn = toneMappingFunction(mode);
      expect(fn).toBeTruthy();
      expect(chunk).toContain(`vec3 ${fn}(`);
    }
    expect(toneMappingFunction(THREE.NoToneMapping)).toBeNull();
    expect(toneMappingFunction(THREE.CustomToneMapping)).toBeNull();
  });
});

describe('minimap sinks', () => {
  it('renders into the last attached canvas that is in the DOM', () => {
    const a = document.createElement('canvas');
    const b = document.createElement('canvas');
    document.body.append(a);
    const offA = attachMinimapSink({ canvas: a, size: 100, range: 20 });
    const offB = attachMinimapSink({ canvas: b, size: 100, range: 20 });
    expect(activeMinimapSink()?.canvas).toBe(a); // b is detached
    document.body.append(b);
    expect(activeMinimapSink()?.canvas).toBe(b);
    offB();
    expect(activeMinimapSink()?.canvas).toBe(a);
    offA();
    expect(activeMinimapSink()).toBeUndefined();
    a.remove();
    b.remove();
  });

  it('notifies host changes', () => {
    const cb = vi.fn();
    const off = minimapHost.subscribe(cb);
    minimapHost.set(true);
    minimapHost.set(true);
    minimapHost.set(false);
    off();
    expect(cb).toHaveBeenCalledTimes(2);
  });
});

describe('<Minimap/>', () => {
  it('renders nothing without a round', () => {
    const { container } = render(<Minimap />);
    expect(container.firstChild).toBeNull();
  });

  it('falls back to a dot map without an engine', () => {
    playback.load(createMockRound(1), { time: 60 });
    render(<Minimap size={180} range={25} />);
    const el = screen.getByTestId('minimap');
    expect(el.dataset.mode).toBe('dots');
    expect(el.dataset.ready).toBe('true');
    expect(el.style.width).toBe('180px');
    expect(el.querySelectorAll('circle').length).toBeGreaterThan(0);
  });

  it('hosts the render-target canvas and becomes ready on the first frame', () => {
    playback.load(createMockRound(1), { time: 60 });
    act(() => minimapHost.set(true));
    render(<Minimap size={200} range={30} className="absolute" />);
    const el = screen.getByTestId('minimap');
    expect(el.dataset.mode).toBe('render');
    expect(el.dataset.ready).toBeUndefined();
    const sink = activeMinimapSink();
    expect(sink?.canvas).toBe(screen.getByTestId('minimap-canvas'));
    expect(sink?.size).toBe(200);
    expect(sink?.range).toBe(30);
    act(() => sink?.onFrame?.({ yaw: -Math.PI / 2, floor: '2F', centre: [0, 0], sx: 1, frames: 1 }));
    expect(el.dataset.ready).toBe('true');
    expect(screen.getByTestId('minimap-floor').textContent).toBe('2F');
  });
});

describe('overhead overlay (floor indicator)', () => {
  it('lists floors top first, marks the active one and routes clicks', () => {
    const onFloor = vi.fn();
    const onRecentre = vi.fn();
    const o = new OverheadOverlay({ onFloor, onRecentre });
    o.mount(document.body);
    o.setVisible(true);
    o.update({ floors: MOCK_FLOORS, floor: '1F', selection: 'auto', follow: true });
    const keys = [...o.root.querySelectorAll('[data-testid^="tactical-floor-"]')].map((b) =>
      (b as HTMLElement).dataset.testid?.replace('tactical-floor-', ''),
    );
    expect(keys).toEqual(['R', '2F', '1F', 'B', 'auto']);
    expect(o.root.dataset.floor).toBe('1F');
    expect(o.root.dataset.ready).toBe('true');
    const active = o.root.querySelector('[data-active="true"]') as HTMLElement;
    expect(active.dataset.testid).toBe('tactical-floor-1F');
    expect((o.root.querySelector('[data-testid="tactical-floor-auto"]') as HTMLElement).dataset.active).toBe(
      'true',
    );
    (o.root.querySelector('[data-testid="tactical-floor-2F"]') as HTMLElement).click();
    expect(onFloor).toHaveBeenCalledWith('2F');
    const recentre = o.root.querySelector('[data-testid="tactical-recentre"]') as HTMLElement;
    expect(recentre.style.display).toBe('none');
    o.update({ floors: MOCK_FLOORS, floor: '2F', selection: '2F', follow: false });
    expect(recentre.style.display).toBe('');
    recentre.click();
    expect(onRecentre).toHaveBeenCalled();
    o.setVisible(false);
    expect(o.root.style.display).toBe('none');
    o.unmount();
    expect(o.root.isConnected).toBe(false);
  });
});
