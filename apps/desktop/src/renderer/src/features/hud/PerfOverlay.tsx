/**
 * Performance overlay (unit 102; Settings › Graphics › Performance overlay, hotkey F3): fps, frame time p50 / p99
 * over the last 2 s, the CPU tick and GPU ms (timer query, when the GPU exposes one), draws and triangles of the
 * last frame, the 3D render scale and the Target 60 fps state (what holds the frame back and the steps taken).
 *
 * Cheap by construction: the engine measures frames only while the overlay (or the Target 60 fps prompt, or the
 * controller) watches; the overlay reads `engine.perf()` 4 times a second and writes text nodes directly, so
 * React renders it only when it is switched on or moves (minimap shown or not). Unit 124: a last line counts the
 * fallbacks of the session (Settings › Diagnostics lists them).
 */

import { useEffect, useRef } from 'react';
import { useSettings } from '../../data';
import { FallbackBadge } from '../diagnostics/FallbackBadge';
import { getEngine } from '../engine';
import type { PerfSummary } from '../engine/AdaptiveQuality';
import { QUALITY_STEPS, watchPerf } from '../engine/AdaptiveQuality';
import { usePlayback } from '../playback/store';

/** Refresh period (ms): 4 per second. */
export const PERF_OVERLAY_MS = 250;

const LINES = ['fps', 'cpu', 'draws', 'target'] as const;
type Line = (typeof LINES)[number];

const ms = (v: number) => (v >= 100 ? v.toFixed(0) : v.toFixed(1));

function grouped(n: number): string {
  return Math.round(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** The overlay's text, line by line (pure; unit-tested). */
export function perfLines(p: PerfSummary | null): Record<Line, string> {
  if (!p || p.frames === 0) return { fps: '— fps', cpu: 'measuring…', draws: '', target: '' };
  const gpu = p.gpuP50 === null ? (p.timer ? 'GPU …' : 'GPU n/a') : `GPU ${ms(p.gpuP50)} ms`;
  const tris = p.triangles >= 1e6 ? `${(p.triangles / 1e6).toFixed(2)} M` : `${grouped(p.triangles / 1e3)} k`;
  const scale = `3D ${Math.round(p.renderScale * 100)} %`;
  let target = `${scale} · Target 60 off`;
  if (p.target) {
    const bound = p.bound === 'gpu' ? 'GPU-bound' : p.bound === 'cpu' ? 'CPU-bound' : 'at target';
    const top = p.steps.at(-1);
    const steps = top
      ? ` · ${QUALITY_STEPS[top]?.label ?? top}${p.steps.length > 1 ? ` (+${p.steps.length - 1})` : ''}`
      : '';
    target = `${scale} · ${bound}${steps}`;
  }
  return {
    // unit 150: the display's measured refresh rate, the ceiling of the fps figure
    fps: `${Math.round(p.fps)} fps · ${ms(p.frameP50)} ms p50 · ${ms(p.frameP99)} p99${p.displayHz ? ` · ${Math.round(p.displayHz)} Hz` : ''}`,
    cpu: `CPU ${ms(p.cpuP50)} ms · ${gpu}`,
    draws: `${grouped(p.draws)} draws · ${tris} tris`,
    target,
  };
}

/** fps colour band: at target, close, low. */
export function fpsBand(fps: number): 'ok' | 'warn' | 'low' {
  return fps >= 55 ? 'ok' : fps >= 40 ? 'warn' : 'low';
}

const BAND_COLOR = { ok: 'var(--color-ok)', warn: 'var(--color-yellow)', low: 'var(--color-accent)' };

export function PerfOverlay() {
  const { settings } = useSettings();
  const on = !!settings.render.perfOverlay;
  const hud = usePlayback((s) => s.hudVisible);
  const mode = usePlayback((s) => s.cameraMode);
  const ref = useRef<HTMLDivElement>(null);
  // under the minimap when it is shown (HudLayer: 220 px at 16 px from the corner)
  const top = hud && settings.hud.elements.minimap && mode !== 'overhead' ? 248 : 16;

  useEffect(() => {
    const root = ref.current;
    if (!on || !root) return;
    const unwatch = watchPerf();
    const nodes = {} as Record<Line, HTMLElement>;
    for (const l of LINES) nodes[l] = root.querySelector(`[data-line="${l}"]`) as HTMLElement;
    let band = '';
    const tick = () => {
      const p = getEngine()?.perf() ?? null;
      const text = perfLines(p);
      for (const l of LINES) if (nodes[l].textContent !== text[l]) nodes[l].textContent = text[l];
      const b = p && p.frames > 0 ? fpsBand(p.fps) : '';
      if (b !== band) {
        band = b;
        nodes.fps.style.color = b ? BAND_COLOR[b] : '';
        root.dataset.band = b;
      }
      root.dataset.fps = p ? String(Math.round(p.fps)) : '';
    };
    tick();
    const id = setInterval(tick, PERF_OVERLAY_MS);
    return () => {
      clearInterval(id);
      unwatch();
    };
  }, [on]);

  if (!on) return null;
  return (
    <div
      ref={ref}
      className="pointer-events-none absolute left-4 z-10 select-none whitespace-nowrap border-l-2 border-accent bg-overlay px-2 py-1 font-mono text-[11px] leading-4 text-white/90 [text-shadow:0_0_2px_#0c0f16]"
      style={{ top }}
      data-testid="perf-overlay"
    >
      {LINES.map((l) => (
        <div key={l} data-line={l} className={l === 'fps' ? 'font-semibold' : undefined} />
      ))}
      {/* unit 124: the stand-ins this session (re-renders only when the count changes) */}
      <FallbackBadge className="block" testId="perf-fallbacks" />
    </div>
  );
}
