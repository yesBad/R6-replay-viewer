import { describe, expect, it } from 'vitest';
import { DYNRES_STEPS, GpuFrameTimer } from './DynamicResolution';

/** A WebGL2 context with the timer extension: queries finish `lag` polls after they end. */
function fakeGl(opts: { ext?: boolean; lag?: number; ns?: number; disjoint?: () => boolean } = {}) {
  const ext = { TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb };
  let open: object | null = null;
  const ended = new Map<object, number>();
  let polls = 0;
  const log: string[] = [];
  const gl = {
    QUERY_RESULT_AVAILABLE: 0x8867,
    QUERY_RESULT: 0x8866,
    getExtension: () => (opts.ext === false ? null : ext),
    createQuery: () => ({}),
    deleteQuery: () => {},
    beginQuery: (_t: number, q: object) => {
      if (open) throw new Error('nested query');
      open = q;
      log.push('begin');
    },
    endQuery: () => {
      if (open) ended.set(open, polls);
      open = null;
      log.push('end');
    },
    getParameter: (p: number) => {
      polls++;
      return p === ext.GPU_DISJOINT_EXT ? !!opts.disjoint?.() : 0;
    },
    getQueryParameter: (q: object, p: number) => {
      if (p === 0x8867) return polls - (ended.get(q) ?? polls) >= (opts.lag ?? 2);
      return opts.ns ?? 12e6;
    },
  };
  return { gl: gl as unknown as WebGL2RenderingContext, log };
}

describe('DYNRES_STEPS', () => {
  it('runs from full resolution down to 2/3 in twelfths', () => {
    expect(DYNRES_STEPS[0]).toBe(1);
    expect(DYNRES_STEPS.at(-1)).toBeCloseTo(2 / 3);
    for (let i = 1; i < DYNRES_STEPS.length; i++)
      expect(DYNRES_STEPS[i - 1] - DYNRES_STEPS[i]).toBeCloseTo(1 / 12);
  });
});

describe('GpuFrameTimer', () => {
  it('reports one GPU ms per tick, a few frames late', () => {
    const { gl } = fakeGl({ lag: 2, ns: 12.5e6 });
    const got: number[] = [];
    const t = new GpuFrameTimer(gl, (ms) => got.push(ms));
    expect(t.available).toBe(true);
    for (let i = 0; i < 10; i++) {
      t.begin(true);
      t.end();
    }
    expect(got.length).toBeGreaterThan(5);
    expect(got.length).toBeLessThan(10);
    expect(got.every((ms) => ms === 12.5)).toBe(true);
    expect(t.inFlight).toBe(10 - got.length);
  });

  it('stands aside while another timer user runs, and never nests', () => {
    const { gl, log } = fakeGl();
    const t = new GpuFrameTimer(gl, () => {});
    t.begin(false);
    t.end();
    expect(log).toEqual([]);
    t.begin(true);
    t.begin(true);
    t.end();
    expect(log).toEqual(['begin', 'end']);
  });

  it('drops the results of a disjoint period', () => {
    let disjoint = true;
    const { gl } = fakeGl({ lag: 0, disjoint: () => disjoint });
    const got: number[] = [];
    const t = new GpuFrameTimer(gl, (ms) => got.push(ms));
    t.begin(true);
    t.end();
    t.begin(true);
    t.end();
    // the first query was dropped with the disjoint period; the second one reads once it is over
    expect(got).toEqual([]);
    disjoint = false;
    t.begin(true);
    expect(got.length).toBe(1);
    t.end();
  });

  it('does nothing without the extension', () => {
    const { gl, log } = fakeGl({ ext: false });
    const t = new GpuFrameTimer(gl, () => {});
    expect(t.available).toBe(false);
    t.begin(true);
    t.end();
    expect(log).toEqual([]);
    expect(t.inFlight).toBe(0);
  });
});
