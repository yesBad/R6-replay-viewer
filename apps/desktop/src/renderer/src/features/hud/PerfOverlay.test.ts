import { describe, expect, it } from 'vitest';
import type { PerfSummary } from '../engine/AdaptiveQuality';
import { fpsBand, perfLines } from './PerfOverlay';

const base: PerfSummary = {
  fps: 47.6,
  frames: 95,
  frameP50: 20.4,
  frameP99: 41.25,
  cpuP50: 14.2,
  cpuP99: 30,
  gpuP50: 17.85,
  draws: 1162,
  triangles: 4_210_000,
  renderScale: 1,
  timer: true,
  target: false,
  bound: null,
  steps: [],
  displayHz: null,
};

describe('perfLines', () => {
  it('adds the measured display rate to the fps line (unit 150)', () => {
    expect(perfLines({ ...base, displayHz: 54.05 }).fps).toBe('48 fps · 20.4 ms p50 · 41.3 p99 · 54 Hz');
  });

  it('formats fps, frame times, CPU / GPU, draws and the Target 60 fps state', () => {
    expect(perfLines(base)).toEqual({
      fps: '48 fps · 20.4 ms p50 · 41.3 p99',
      cpu: 'CPU 14.2 ms · GPU 17.9 ms',
      draws: '1,162 draws · 4.21 M tris',
      target: '3D 100 % · Target 60 off',
    });
  });

  it('names the bound and the last step with the count of the others', () => {
    const p = {
      ...base,
      target: true,
      bound: 'gpu' as const,
      renderScale: 10 / 12,
      steps: ['scale11', 'scale10', 'msaa'],
    };
    expect(perfLines(p).target).toBe('3D 83 % · GPU-bound · MSAA off (+2)');
    expect(perfLines({ ...p, bound: null, steps: [] }).target).toBe('3D 83 % · at target');
  });

  it('says when there is no GPU timer, no sample yet, or no frames', () => {
    expect(perfLines({ ...base, gpuP50: null, timer: false }).cpu).toBe('CPU 14.2 ms · GPU n/a');
    expect(perfLines({ ...base, gpuP50: null }).cpu).toBe('CPU 14.2 ms · GPU …');
    expect(perfLines({ ...base, triangles: 512_000 }).draws).toBe('1,162 draws · 512 k tris');
    expect(perfLines(null).fps).toBe('— fps');
    expect(perfLines({ ...base, frames: 0 }).cpu).toBe('measuring…');
  });
});

describe('fpsBand', () => {
  it('bands the fps', () => {
    expect(fpsBand(60)).toBe('ok');
    expect(fpsBand(54)).toBe('warn');
    expect(fpsBand(30)).toBe('low');
  });
});
