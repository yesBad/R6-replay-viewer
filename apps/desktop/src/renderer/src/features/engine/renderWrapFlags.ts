/**
 * Unit 121 (render wrapper) switches.
 *
 * - `wrap` (`engine.experiment({ renderWrap })`): the per-render CPU work around three's draws done more
 *   cheaply, with the same results: the opaque sort reads each item's program id once per render
 *   (./EngineSort.ts), the program gate remembers what each render item passed (./EngineProgramGate.ts), the
 *   clip warm-up skips objects it has seen (./EngineClipWarm.ts), and the post chain clears the HDR target
 *   once.
 * - `leanCanvas` (off by default; launch only: `R6_EXPERIMENT='{"leanCanvas":true}'`): the WebGL canvas is created without
 *   multisampling, depth or alpha. With the post chain on (every quality preset) only full-screen quads are
 *   drawn into it (the composite, upscale or edge smoothing, and the minimap's corner copy); the scene's
 *   multisampling and depth live in the chain's own targets. Read when the renderer is built, so
 *   `engine.experiment` reports it but cannot change it.
 */
import { invoke } from '../../bridge';

export const RENDER_WRAP_DEFAULT = true;
export const LEAN_CANVAS_DEFAULT = false;

export const renderWrapFlags = { wrap: RENDER_WRAP_DEFAULT, leanCanvas: LEAN_CANVAS_DEFAULT };

/** Launch options → `leanCanvas` (e2e A/B: it must be set before the engine creates its canvas). */
export function applyLaunchRenderWrap(launch: { e2e?: boolean; experiment?: Record<string, unknown> }): void {
  const v = launch.e2e ? launch.experiment?.leanCanvas : undefined;
  if (typeof v === 'boolean') renderWrapFlags.leanCanvas = v;
}

/** WebGL context attributes of the engine's canvas (`leanCanvas`: no MSAA, depth or alpha). */
export function canvasAttributes(lean: boolean): { antialias: boolean; depth: boolean; alpha: boolean } {
  return lean
    ? { antialias: false, depth: false, alpha: false }
    : { antialias: true, depth: true, alpha: true };
}

// the launch options arrive before the player screen (and so the engine) exists
void invoke('app:getLaunchOptions').then(applyLaunchRenderWrap, () => undefined);
