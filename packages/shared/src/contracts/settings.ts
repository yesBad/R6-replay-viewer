import type { CameraMode } from './camera';
import { DEFAULT_FREE_CAM_SLOW_KEY } from './hotkeys';
import type { SoundBus } from './sound';

export type HudElementKey =
  | 'topBar'
  | 'killFeed'
  | 'casterCards'
  | 'minimap'
  | 'fpvHud'
  | 'controlBar'
  | 'aimIndicators'
  | 'nameTags'
  | 'crosshair';

/** Unit 107: the hardware class the first-run detection puts a PC in. */
export type HardwareTier = 'low' | 'medium' | 'high';

/** Unit 107: the hardware detection's decision for this PC (`Settings.render.autoQuality`). */
export interface AutoQualityRecord {
  tier: HardwareTier;
  /** GPU the decision was made for (the WebGL renderer string); another GPU runs the detection again. */
  gpu: string;
  /** Epoch ms of the decision. */
  at: number;
  /** Why, in short words ("integrated GPU", "4 GB memory"); empty when nothing held it back. */
  reasons: string[];
  /** The values it set. A setting changed since then is the user's and is never touched again. */
  applied: { quality: Settings['render']['quality']; maxDrawDistance?: number; reducedTextures?: boolean };
}

export interface Settings {
  core: {
    /** Siege install dir; auto-detected when undefined. */
    gameDir?: string;
    /** Extra replay folders (besides <gameDir>/MatchReplay and the archive). */
    replayDirs: string[];
  };
  library: {
    /**
     * Copy new matches to the archive (the game keeps only 30). Opt-in: off by default, and only effective
     * together with `archiveDir` (the settings store turns a stored `true` without a folder off on load).
     */
    archiveEnabled: boolean;
    archiveDir?: string;
    watch: boolean;
  };
  assets: {
    oodlePath?: string;
    cacheDir?: string;
    /** Max texture tier for map scenes (0 = 128 px … 4 = 4096 px). */
    textureTier: 0 | 1 | 2 | 3 | 4;
    autoExtract: boolean;
  };
  ui: {
    /** CSS colours by team index. Defaults: blue / orange. */
    teamColors: [string, string];
    scale: number;
    reducedMotion: boolean;
    showIntroVideo: boolean;
    /** Set by the first-run flow when the user finishes (or skips) setup. Undefined = never ran. */
    firstRunCompleted?: boolean;
    /**
     * Streamer mode: show neutral labels ("Blue 1" … "Orange 5") instead of the players' account names
     * everywhere in the app. Undefined = off.
     */
    hidePlayerNames?: boolean;
  };
  hud: { elements: Record<HudElementKey, boolean> };
  playback: {
    defaultSpeed: number;
    autoplay: boolean;
    followRecordingPlayer: boolean;
    defaultView: CameraMode;
    /** Continue with the next round of the match when a round ends (unit 22; default false). */
    autoAdvance?: boolean;
  };
  camera: {
    /** Vertical FOV in degrees (imported from GameSettings.ini DefaultFOV when available). */
    fovDeg: number;
    freeCamSpeed: number;
    /**
     * (additive) Held key (KeyboardEvent.code) for the free cam's "move slow" (×0.25), the game's
     * remappable move-slow input from Y11S1. Default `CapsLock`; see `freeCamSlowKeyAllowed`.
     */
    freeCamSlowKey?: string;
    mouseSensitivity: number;
    invertY: boolean;
    eyeSmoothingMs: number;
  };
  render: {
    quality: 'low' | 'medium' | 'high' | 'ultra';
    shadows: boolean;
    maxDrawDistance: number;
    showBreakables: boolean;
    outlines: boolean;
    trails: boolean;
    /**
     * "Target 60 fps" (unit 46): scale the 3D render resolution (not the HUD) between 0.67 and 1 from the
     * measured GPU frame time. Off by default: full resolution.
     * Unit 102: the same switch drives the adaptive quality ladder (render scale, MSAA, SSAO, GI for a frame
     * bound by the GPU; minimap refresh, depth pre-pass, draw distance for one bound by the CPU).
     */
    dynamicResolution: boolean;
    /**
     * (additive, unit 102) Performance overlay in the player: fps, frame / CPU / GPU ms, draws, triangles, the
     * render scale and the Target 60 fps steps. Undefined = off.
     */
    perfOverlay?: boolean;
    /**
     * (additive, unit 102) The answer to the one-time "Enable Target 60 fps?" prompt that playback below 55 fps
     * may show: 'enabled' (Enable) or 'never' (Don't ask again). Undefined = not answered ("Not now" lasts for
     * the session only).
     */
    targetFpsPrompt?: 'enabled' | 'never';
    /**
     * Unit 107: skip each map texture's largest mip level at upload (about a quarter of the map's texture
     * memory, slightly softer surfaces up close). Undefined = off; the hardware detection turns it on for
     * devices with little video memory (integrated GPUs).
     */
    reducedTextures?: boolean;
    /**
     * Unit 107: the user picked a render quality in Settings. The hardware detection never changes the
     * quality (or anything else it set) after that. Undefined = never picked.
     */
    qualityChosen?: boolean;
    /** Unit 107: what the hardware detection chose for this PC (Settings › Graphics shows it). */
    autoQuality?: AutoQualityRecord;
    /**
     * Unit 99: keep the 3D view (WebGL context, shader programs, the last map and the last round's operators)
     * loaded while the library is shown, so opening another round of the same map is near instant.
     * `auto` (default when missing): kept unless the machine has 8 GB of RAM or less or memory runs low.
     */
    keepLoaded?: 'auto' | 'on' | 'off';
  };
  audio: {
    master: number; // 0..1
    buses: Record<SoundBus, number>;
    hrtf: boolean;
    occlusion: boolean;
    muteWhenScrubbing: boolean;
    perspective: 'spectator' | 'player';
  };
}

export function defaultSettings(): Settings {
  return {
    core: { replayDirs: [] },
    library: { archiveEnabled: false, watch: true },
    assets: { textureTier: 2, autoExtract: true },
    ui: {
      teamColors: ['#2499FF', '#F58223'],
      scale: 1,
      reducedMotion: false,
      showIntroVideo: true,
      hidePlayerNames: false,
    },
    hud: {
      elements: {
        topBar: true,
        killFeed: true,
        casterCards: true,
        minimap: true,
        fpvHud: true,
        controlBar: true,
        aimIndicators: true,
        nameTags: true,
        crosshair: true,
      },
    },
    playback: { defaultSpeed: 1, autoplay: true, followRecordingPlayer: true, defaultView: 'fpv' },
    camera: {
      fovDeg: 60,
      freeCamSpeed: 6,
      freeCamSlowKey: DEFAULT_FREE_CAM_SLOW_KEY,
      mouseSensitivity: 1,
      invertY: false,
      eyeSmoothingMs: 120,
    },
    render: {
      quality: 'high',
      shadows: true,
      maxDrawDistance: 600,
      showBreakables: true,
      outlines: true,
      trails: false,
      dynamicResolution: false,
      perfOverlay: false,
    },
    audio: {
      master: 0.8,
      buses: { weapons: 1, foley: 0.9, gadgets: 1, ui: 0.7, ambience: 0.6, voice: 0.9, music: 0.5 },
      hrtf: true,
      occlusion: true,
      muteWhenScrubbing: true,
      perspective: 'spectator',
    },
  };
}

/** Deep-merge a partial settings patch (arrays replace). */
export function mergeSettings<T>(base: T, patch: unknown): T {
  if (patch === undefined || patch === null) return base;
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return patch as T;
  if (typeof patch !== 'object' || Array.isArray(patch)) return patch as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(patch as Record<string, unknown>)) {
    if (v === undefined) continue;
    out[k] = mergeSettings((base as Record<string, unknown>)[k], v);
  }
  return out as T;
}
