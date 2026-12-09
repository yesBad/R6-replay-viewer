/**
 * Unit 99: the app's one engine host (EngineHost.ts): an `Engine` on a canvas the host creates, the keep policy
 * from Settings › Graphics › "Keep 3D view loaded" and the main process's memory figures.
 *
 * Test hook `engineHost` (installed by App): `{ mode: 'auto' | 'on' | 'off' | null }` overrides the setting
 * (and applies to a kept engine at once),
 * `{ simulate: MemoryFacts | null }` replaces the memory facts, `{ check: true }` re-runs the policy for a kept
 * engine, `{ release: true }` gives a kept engine's memory back now; returns the host state.
 */
import { invoke } from '../../bridge';
import { getSettings, useSettingsStore } from '../../data';
import { registerTestHook } from '../../test/r6test';
import { Engine } from './Engine';
import { EngineHost, type EngineHostState } from './EngineHost';
import { heapFacts, type KeepLoadedMode, keepMode, type MemoryFacts } from './engineKeep';
import { applyMemoryDefaults, awaitMemoryFacts } from './memoryDefaults';

let modeOverride: KeepLoadedMode | null = null;
let simulated: MemoryFacts | null = null;

function settingMode(): KeepLoadedMode {
  try {
    return keepMode(getSettings().render?.keepLoaded);
  } catch {
    return 'auto';
  }
}

async function memoryFacts(): Promise<MemoryFacts> {
  if (simulated) return { ...simulated };
  const heap = heapFacts();
  try {
    const m = await invoke('app:getMemoryInfo');
    return { ...heap, totalBytes: m.totalBytes, freeBytes: m.freeBytes };
  } catch {
    return heap; // mock bridge / older main: what the renderer knows
  }
}

export const engineHost = new EngineHost<Engine>({
  create: (canvas) => new Engine(canvas),
  createCanvas: () => {
    const c = document.createElement('canvas');
    c.className = 'block h-full w-full';
    c.dataset.testid = 'engine-canvas';
    return c;
  },
  mode: () => modeOverride ?? settingMode(),
  facts: memoryFacts,
  // the GL context's memory comes back now, not when the canvas is collected
  loseContext: (e) => e.ctx.renderer.forceContextLoss(),
});

/** The engine a viewport shows (null when no viewport is mounted). For HUD / minimap / loading that need it. */
export function getEngine(): Engine | null {
  return engineHost.current;
}

interface HostHookOptions {
  mode?: KeepLoadedMode | null;
  simulate?: MemoryFacts | null;
  check?: boolean;
  release?: boolean;
}

/**
 * App start: the test hook; a kept engine is freed when the page goes away, and the keep setting applies to a
 * kept engine at once (Off frees it).
 */
export function installEngineHost(): () => void {
  const offHook = registerTestHook('engineHost', (async (o?: HostHookOptions) => {
    if (o && 'mode' in o) modeOverride = o.mode ?? null;
    if (o && 'simulate' in o) simulated = o.simulate ?? null;
    // like a settings change, a new mode applies to a kept engine at once
    if (o?.check || (o && 'mode' in o)) await engineHost.checkNow();
    if (o?.release) engineHost.releaseKept('test');
    return engineHost.state();
  }) as unknown as () => EngineHostState);
  // memory-tight PCs: the map worker and the pre-pass batch start off (./memoryDefaults.ts); the RAM now, the
  // hardware tier now and whenever the detection decides
  const tierOf = () => {
    try {
      return getSettings().render?.autoQuality?.tier;
    } catch {
      return undefined;
    }
  };
  applyMemoryDefaults({ tier: tierOf() });
  void awaitMemoryFacts(memoryFacts().then((m) => ({ totalBytes: m.totalBytes })));
  const onHide = () => void engineHost.releaseKept('page-hide');
  window.addEventListener('pagehide', onHide);
  const offSettings = useSettingsStore.subscribe((s, prev) => {
    if (s.settings.render?.keepLoaded !== prev.settings.render?.keepLoaded) void engineHost.checkNow();
    const tier = s.settings.render?.autoQuality?.tier;
    if (tier !== prev.settings.render?.autoQuality?.tier) applyMemoryDefaults({ tier });
  });
  return () => {
    offHook();
    offSettings();
    window.removeEventListener('pagehide', onHide);
  };
}
