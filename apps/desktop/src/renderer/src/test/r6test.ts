/**
 * `window.__r6test` (FROZEN; installed when launch.e2e or in dev). E2E helpers poll it.
 * Features mark readiness with `markReady('<feature>')` (and set `data-ready="true"` on their root) and
 * may expose extra data with `registerTestHook(name, fn)`.
 */
export interface AudioGraphStats {
  contextState: string;
  voicesActive: number;
  voicesStarted: number;
  buffersLoaded: number;
  cuesScheduled: number;
  lastCueT?: number;
  masterGain: number;
}

export interface EngineStats {
  cameraMode: string;
  drawCalls: number;
  triangles: number;
  fps: number;
  mapLoaded: boolean;
  camera: { position: [number, number, number]; quaternion: [number, number, number, number] };
}

export interface R6TestApi {
  ready: Record<string, boolean>;
  isReady(feature: string): boolean;
  hooks: Record<string, () => unknown>;
  call(name: string): unknown;
  /** Decode audio bytes with WebAudio (proves Chromium can play it). */
  decodeAudio(
    bytes: number[] | ArrayBuffer | Uint8Array,
  ): Promise<{ duration: number; channels: number; rms: number; nan: boolean; sampleRate: number }>;
}

const api: R6TestApi = {
  ready: {},
  isReady: (f) => !!api.ready[f],
  hooks: {},
  call: (name) => api.hooks[name]?.(),
  decodeAudio: async (bytes) => {
    const ab =
      bytes instanceof ArrayBuffer
        ? bytes
        : bytes instanceof Uint8Array
          ? bytes.slice().buffer
          : Uint8Array.from(bytes).buffer;
    const ctx = new OfflineAudioContext(2, 48000, 48000);
    const buf = await ctx.decodeAudioData(ab);
    let sum = 0;
    let n = 0;
    let nan = false;
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) {
        const v = d[i];
        if (Number.isNaN(v)) nan = true;
        else {
          sum += v * v;
          n++;
        }
      }
    }
    return {
      duration: buf.duration,
      channels: buf.numberOfChannels,
      rms: Math.sqrt(sum / Math.max(1, n)),
      nan,
      sampleRate: buf.sampleRate,
    };
  },
};

export function installTestApi(): void {
  if (typeof window !== 'undefined') window.__r6test = api;
}

export function markReady(feature: string, ready = true): void {
  api.ready[feature] = ready;
}

export function registerTestHook(name: string, fn: () => unknown): () => void {
  api.hooks[name] = fn;
  return () => {
    if (api.hooks[name] === fn) delete api.hooks[name];
  };
}
