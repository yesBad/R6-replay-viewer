/**
 * Unit 124: build the `assets:diagnostics` / `app:saveDebugReport` query from what the renderer knows now: the
 * round last opened (or the one given), the fallback registry, the GPU and the switches.
 */
import type { AssetDiagnosticsQuery, Settings } from '@r6/shared';
import { getEngine } from '../engine';
import { clientDiagnostics, gpuDiagnostics, lastDiagnosticsRound } from './client';
import { fallbacks } from './fallbacks';

function adaptiveState(): string | undefined {
  try {
    const p = getEngine()?.perf();
    if (!p || p.frames === 0) return undefined;
    const steps = p.steps.length ? ` · steps ${p.steps.join(', ')}` : '';
    return `3D ${Math.round(p.renderScale * 100)} %${p.target ? ' · Target 60 on' : ''}${steps}`;
  } catch {
    return undefined;
  }
}

export function diagnosticsRequest(
  settings: Settings,
  o: { round?: AssetDiagnosticsQuery; copy?: boolean } = {},
): AssetDiagnosticsQuery {
  const engine = getEngine();
  let gl: WebGL2RenderingContext | null = null;
  let restores = 0;
  try {
    gl = (engine?.ctx.renderer.getContext() as WebGL2RenderingContext | undefined) ?? null;
    restores = engine?.stats().contextRestores ?? 0;
  } catch {
    gl = null;
  }
  const q: AssetDiagnosticsQuery = {
    ...(o.round ?? lastDiagnosticsRound() ?? {}),
    client: clientDiagnostics({
      settings,
      fallbacks: fallbacks.list(),
      gpu: gpuDiagnostics(gl, restores),
      adaptive: adaptiveState(),
    }),
  };
  if (o.copy) q.copy = true;
  return q;
}
