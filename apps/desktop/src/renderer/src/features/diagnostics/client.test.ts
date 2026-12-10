import { defaultSettings } from '@r6/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  changedSettings,
  clientDiagnostics,
  lastDiagnosticsRound,
  noteDiagnosticsRound,
  readGpu,
} from './client';
import { noteExperiment } from './switches';

afterEach(() => noteExperiment({ reset: true }));

describe('client diagnostics (unit 124)', () => {
  it('lists only the settings that differ from the defaults', () => {
    const d = defaultSettings();
    expect(changedSettings(d, d)).toEqual([]);
    const s = structuredClone(d);
    s.render.quality = d.render.quality === 'low' ? 'high' : 'low';
    s.ui.hidePlayerNames = true;
    s.ui.teamColors = ['#000000', '#ffffff']; // colours are not reported
    expect(changedSettings(s, d)).toEqual([`render.quality=${s.render.quality}`, 'ui.hidePlayerNames=true']);
  });

  it('builds the client part with the experiment switches set since the last reset', () => {
    const settings = defaultSettings();
    noteExperiment({ gi: 0, label: 'x'.repeat(80) });
    const c = clientDiagnostics({ settings, fallbacks: [], adaptive: '3D 85 %', extra: ['launch.flag=1'] });
    expect(c.quality).toBe(`${settings.render.quality} (3D 85 %)`);
    expect(c.switches).toEqual(['experiment.gi=0', `experiment.label=${'x'.repeat(59)}…`, 'launch.flag=1']);
    expect(c.gpu).toBeUndefined();
    noteExperiment({ reset: true });
    expect(clientDiagnostics({ settings, fallbacks: [] }).switches).toEqual([]);
  });

  it('remembers the ids of the round last opened (as a copy)', () => {
    noteDiagnosticsRound({});
    noteDiagnosticsRound({ worldId: '42', version: 'Y11S4' });
    const r = lastDiagnosticsRound();
    expect(r).toEqual({ worldId: '42', version: 'Y11S4' });
    if (r) r.worldId = '7';
    expect(lastDiagnosticsRound()?.worldId).toBe('42');
  });

  it('reads a WebGL context, and never throws on a lost one', () => {
    const params: Record<number, unknown> = {
      1: 'ANGLE (Test GPU)',
      2: 'Test Vendor',
      3: 'WebGL 2.0',
      10: 16384,
    };
    const gl = {
      RENDERER: 1,
      VENDOR: 2,
      VERSION: 3,
      MAX_TEXTURE_SIZE: 10,
      getExtension: () => null,
      getParameter: (p: number) => params[p],
      getSupportedExtensions: () => ['EXT_color_buffer_float'],
    } as unknown as WebGL2RenderingContext;
    const g = readGpu(gl);
    expect(g.renderer).toBe('ANGLE (Test GPU)');
    expect(g.vendor).toBe('Test Vendor');
    expect(g.limits).toEqual({ MAX_TEXTURE_SIZE: 16384 });
    expect(g.extensions?.EXT_color_buffer_float).toBe(true);
    expect(g.extensions?.WEBGL_multi_draw).toBe(false);
    const lost = {
      getExtension: () => {
        throw new Error('lost');
      },
    } as unknown as WebGL2RenderingContext;
    expect(readGpu(lost)).toEqual({});
  });
});
