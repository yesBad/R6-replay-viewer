/**
 * Unit 124: the renderer's part of a diagnostics report (`AssetDiagnosticsQuery.client`): the fallback registry,
 * the WebGL context (renderer string, limits, extensions), the quality preset and every setting or engine switch
 * that differs from its default; plus the ids of the round last opened, so Settings › Diagnostics can report on
 * it without a failure. Built only when a report is asked for.
 */
import {
  type AssetDiagnosticsQuery,
  type ClientDiagnostics,
  defaultSettings,
  type GpuDiagnostics,
  type Settings,
} from '@r6/shared';
import { experimentOverrides } from './switches';

/** Settings groups whose changes matter for a report (paths, names and colours are left out). */
const SETTING_GROUPS = ['render', 'playback'] as const;
const SETTING_KEYS: readonly [keyof Settings, string][] = [
  ['assets', 'textureTier'],
  ['assets', 'autoExtract'],
  ['ui', 'reducedMotion'],
  ['ui', 'scale'],
  ['ui', 'hidePlayerNames'],
];

function show(v: unknown): string {
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** `group.key=value` for each setting that differs from the defaults (pure; unit-tested). */
export function changedSettings(s: Settings, d: Settings = defaultSettings()): string[] {
  const out: string[] = [];
  const cmp = (label: string, a: unknown, b: unknown) => {
    if (show(a) !== show(b)) out.push(`${label}=${show(a)}`);
  };
  for (const g of SETTING_GROUPS) {
    const cur = (s[g] ?? {}) as unknown as Record<string, unknown>;
    const def = (d[g] ?? {}) as unknown as Record<string, unknown>;
    for (const k of new Set([...Object.keys(cur), ...Object.keys(def)])) cmp(`${g}.${k}`, cur[k], def[k]);
  }
  for (const [g, k] of SETTING_KEYS) {
    const cur = (s[g] ?? {}) as unknown as Record<string, unknown>;
    const def = (d[g] ?? {}) as unknown as Record<string, unknown>;
    cmp(`${g}.${k}`, cur[k], def[k]);
  }
  return out;
}

/** Extensions the engine relies on or uses when present. */
const EXTENSIONS = [
  'EXT_color_buffer_float',
  'EXT_color_buffer_half_float',
  'OES_texture_float_linear',
  'EXT_texture_filter_anisotropic',
  'WEBGL_compressed_texture_s3tc',
  'EXT_texture_compression_bptc',
  'EXT_disjoint_timer_query_webgl2',
  'WEBGL_multi_draw',
  'KHR_parallel_shader_compile',
] as const;

/** WebGL2 limits worth knowing on another PC (pname → name). */
const LIMITS: readonly string[] = [
  'MAX_TEXTURE_SIZE',
  'MAX_RENDERBUFFER_SIZE',
  'MAX_3D_TEXTURE_SIZE',
  'MAX_ARRAY_TEXTURE_LAYERS',
  'MAX_TEXTURE_IMAGE_UNITS',
  'MAX_COMBINED_TEXTURE_IMAGE_UNITS',
  'MAX_VERTEX_UNIFORM_VECTORS',
  'MAX_FRAGMENT_UNIFORM_VECTORS',
  'MAX_UNIFORM_BLOCK_SIZE',
  'MAX_DRAW_BUFFERS',
  'MAX_SAMPLES',
];

/** Read a WebGL context's identity, limits and extensions (never throws). */
export function readGpu(gl: WebGLRenderingContext | WebGL2RenderingContext): GpuDiagnostics {
  const out: GpuDiagnostics = {};
  try {
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    out.renderer = String(gl.getParameter(dbg ? dbg.UNMASKED_RENDERER_WEBGL : gl.RENDERER) ?? '');
    out.vendor = String(gl.getParameter(dbg ? dbg.UNMASKED_VENDOR_WEBGL : gl.VENDOR) ?? '');
    out.version = String(gl.getParameter(gl.VERSION) ?? '');
    const limits: Record<string, number> = {};
    const g = gl as unknown as Record<string, number>;
    for (const name of LIMITS) {
      const pname = g[name];
      if (typeof pname !== 'number') continue;
      const v = gl.getParameter(pname);
      if (typeof v === 'number') limits[name] = v;
    }
    out.limits = limits;
    const have = new Set(gl.getSupportedExtensions() ?? []);
    out.extensions = Object.fromEntries(EXTENSIONS.map((e) => [e, have.has(e)]));
  } catch {
    /* a lost context: whatever was read */
  }
  return out;
}

/**
 * The GPU of the 3D view when it exists, else a throwaway WebGL2 context (released at once) so the report works
 * from Settings before any round was opened.
 */
export function gpuDiagnostics(
  engineGl?: WebGL2RenderingContext | null,
  contextLost?: number,
): GpuDiagnostics {
  if (engineGl) return { ...readGpu(engineGl), ...(contextLost ? { contextLost } : {}) };
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return { renderer: 'WebGL2 unavailable' };
    const out = readGpu(gl);
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return out;
  } catch (e) {
    return { renderer: `WebGL2 unavailable (${e instanceof Error ? e.message : String(e)})` };
  }
}

let lastRound: AssetDiagnosticsQuery | undefined;

/** Remember the ids of the round being opened (no player data: world, version, code, build). */
export function noteDiagnosticsRound(q: AssetDiagnosticsQuery): void {
  if (Object.keys(q).length) lastRound = { ...q };
}

/** The ids of the round last opened, if any. */
export function lastDiagnosticsRound(): AssetDiagnosticsQuery | undefined {
  return lastRound ? { ...lastRound } : undefined;
}

export interface ClientInputs {
  settings: Settings;
  fallbacks: ClientDiagnostics['fallbacks'];
  gpu?: GpuDiagnostics;
  /** What the adaptive quality runs at (`3D 85 % · shadows off`). */
  adaptive?: string;
  /** Extra switches (launch overrides). */
  extra?: string[];
}

/** The `client` part of a diagnostics query (pure apart from the experiment overrides). */
export function clientDiagnostics(i: ClientInputs): ClientDiagnostics {
  const out: ClientDiagnostics = {
    fallbacks: i.fallbacks ?? [],
    quality: `${i.settings.render.quality}${i.adaptive ? ` (${i.adaptive})` : ''}`,
    switches: [...changedSettings(i.settings), ...experimentOverrides(), ...(i.extra ?? [])],
  };
  if (i.gpu) out.gpu = i.gpu;
  return out;
}
