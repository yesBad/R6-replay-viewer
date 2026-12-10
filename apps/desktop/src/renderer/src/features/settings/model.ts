/** Pure settings-screen model: labels, option lists, per-section defaults (unit-tested). */
import {
  type CameraMode,
  type DeepPartial,
  defaultSettings,
  type HudElementKey,
  type Settings,
  type SoundBus,
} from '@r6/shared';
import type { SettingsSectionId } from './store';

export const SECTION_INTRO: Record<SettingsSectionId, string> = {
  game: 'Where the game and its Match Replay folders live. The game keeps only its last 30 matches; the archive keeps a copy of every new one.',
  builds:
    'Replays are rendered with the files of the game build they were recorded on. A local install serves its own build; for any other build the viewer can download the core files and the needed maps from Steam with DepotDownloader, as a fallback only.',
  assets:
    'Maps, characters, icons, fonts and sounds are extracted from your own installation into a local cache. Reading the forge archives needs an Oodle oo2core DLL found on this PC.',
  teams:
    'Colours used for each team on the HUD, kill feed, outlines and the tactical map. Defaults are Siege blue and orange.',
  camera: 'First-person, follow and free camera behaviour.',
  audio:
    'Game sound mixing. Each bus scales one family of game sounds; spatial options affect positional playback.',
  graphics: '3D map rendering quality. Higher texture tiers extract and upload larger textures.',
  hud: 'Choose which replay HUD elements are shown, and tune the interface itself.',
  playback: 'What happens when a round opens.',
  storage: 'Extracted assets are cached on disk and rebuilt on demand when cleared.',
  diagnostics:
    'When something looks wrong (a placeholder gun, odd animations, missing sounds), copy the diagnostics or save a debug report and attach it to a bug report. Nothing here contains player or account names.',
};

export const HUD_LABELS: Record<HudElementKey, { label: string; description: string }> = {
  topBar: { label: 'Top bar', description: 'Score, round timer / defuser countdown and operator portraits.' },
  killFeed: { label: 'Kill feed', description: 'Top-right feed of eliminations, headshots and knock-downs.' },
  casterCards: {
    label: 'Player cards',
    description: 'Caster cards along the bottom with health and gadget.',
  },
  minimap: { label: 'Minimap', description: 'Tactical minimap with player positions.' },
  fpvHud: {
    label: 'First-person HUD',
    description: 'Ammo, weapon, health and stance of the followed player.',
  },
  controlBar: { label: 'Control bar', description: 'Play / pause, speed, timeline and camera modes.' },
  aimIndicators: { label: 'Aim indicators', description: 'Where each operator is aiming.' },
  nameTags: { label: 'Name tags', description: 'Player names above operators in the 3D view.' },
  crosshair: { label: 'Crosshair', description: 'Centre dot in first- and third-person views.' },
};

export const HUD_ORDER: readonly HudElementKey[] = [
  'topBar',
  'killFeed',
  'casterCards',
  'minimap',
  'fpvHud',
  'crosshair',
  'aimIndicators',
  'nameTags',
  'controlBar',
];

export const BUS_LABELS: Record<SoundBus, { label: string; description: string }> = {
  weapons: { label: 'Weapons', description: 'Gunshots, tails and reloads.' },
  foley: { label: 'Footsteps & foley', description: 'Footsteps, movement, impacts.' },
  gadgets: { label: 'Gadgets & explosions', description: 'Drones, breaches, grenades, defuser.' },
  ui: { label: 'Interface', description: 'Menu clicks and HUD stingers.' },
  ambience: { label: 'Ambience', description: 'Map ambience beds.' },
  voice: { label: 'Voice', description: 'Operator voice lines.' },
  music: { label: 'Music', description: 'Round music and the launch intro.' },
};

export const BUS_ORDER: readonly SoundBus[] = [
  'weapons',
  'foley',
  'gadgets',
  'ambience',
  'voice',
  'ui',
  'music',
];

export const CAMERA_MODE_LABELS: Record<CameraMode, string> = {
  fpv: 'First person',
  device: 'Device (drone / cam)',
  follow3p: 'Third person',
  overhead: 'Overhead',
  free: 'Free cam',
};

export const SPEED_OPTIONS = [0.5, 1, 1.5, 2] as const;

export const QUALITY_OPTIONS: readonly { value: Settings['render']['quality']; label: string }[] = [
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Medium' },
  { value: 'high', label: 'High' },
  { value: 'ultra', label: 'Ultra' },
];

export const TEXTURE_TIERS: readonly { value: Settings['assets']['textureTier']; label: string }[] = [
  { value: 0, label: 'Lowest · 128 px' },
  { value: 1, label: 'Low' },
  { value: 2, label: 'Medium' },
  { value: 3, label: 'High' },
  { value: 4, label: 'Ultra · 4096 px' },
];

export const CLEAR_TARGETS: readonly {
  value: 'ui' | 'mapscene' | 'characters' | 'sound' | 'all';
  label: string;
}[] = [
  { value: 'ui', label: 'Interface art' },
  { value: 'mapscene', label: 'Map scenes' },
  { value: 'characters', label: 'Characters' },
  { value: 'sound', label: 'Sound index' },
  { value: 'all', label: 'Everything' },
];

export const pct = (v: number) => `${Math.round(v * 100)}`;

/**
 * Patch value that clears an optional path (gameDir, archiveDir, cacheDir…) in `settings:update`: main
 * deletes keys sent as `null`. Typed as `undefined` because DeepPartial has no null.
 */
export const CLEARED = null as unknown as undefined;

/** An optional path setting that is actually set ('' from older builds and null both mean "unset"). */
export function pathOrUnset(p: string | null | undefined): string | undefined {
  return typeof p === 'string' && p.trim() ? p : undefined;
}

/** Patch that restores the defaults of one settings section (optional paths are cleared with null). */
export function sectionDefaults(section: SettingsSectionId): DeepPartial<Settings> {
  const d = defaultSettings();
  switch (section) {
    case 'game':
      return {
        core: { gameDir: CLEARED, replayDirs: [] },
        library: { ...d.library, archiveDir: CLEARED },
      };
    case 'builds':
      // Only the download options: the tool path, the Steam login and downloaded builds are not "defaults".
      return { depot: { autoDownload: false, maxDownloads: CLEARED } };
    case 'assets':
      return { assets: { autoExtract: d.assets.autoExtract } };
    case 'teams':
      return { ui: { teamColors: d.ui.teamColors } };
    case 'camera':
      return { camera: d.camera };
    case 'audio':
      return { audio: d.audio };
    case 'graphics':
      // unit 107: also forget the hardware detection's record and any own quality pick, so the detection
      // chooses again (SettingsScreen runs it right after)
      return {
        render: { ...d.render, reducedTextures: CLEARED, qualityChosen: CLEARED, autoQuality: CLEARED },
        assets: { textureTier: d.assets.textureTier },
      };
    case 'hud':
      return {
        hud: d.hud,
        ui: {
          reducedMotion: d.ui.reducedMotion,
          showIntroVideo: d.ui.showIntroVideo,
          scale: d.ui.scale,
          hidePlayerNames: d.ui.hidePlayerNames,
        },
      };
    case 'playback':
      return { playback: d.playback };
    case 'storage':
      return { assets: { cacheDir: CLEARED } };
    case 'diagnostics':
      return {}; // unit 124: no options of its own
  }
}

/** Add a folder to a replay-dir list (dedupe, case-insensitive on Windows paths). */
export function addDir(list: readonly string[], dir: string): string[] {
  const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
  return list.some((d) => norm(d) === norm(dir)) ? [...list] : [...list, dir];
}
