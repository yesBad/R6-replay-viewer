/** Settings screen navigation state (which section is open) + deep-link helper for other screens. */
import { create } from 'zustand';
import { navigate } from '../../screens';

export type SettingsSectionId =
  | 'game'
  | 'builds'
  | 'assets'
  | 'teams'
  | 'camera'
  | 'audio'
  | 'graphics'
  | 'hud'
  | 'playback'
  | 'storage'
  | 'diagnostics';

export const SETTINGS_SECTIONS: readonly { id: SettingsSectionId; label: string }[] = [
  { id: 'game', label: 'Game & replays' },
  { id: 'builds', label: 'Game files' },
  { id: 'assets', label: 'Assets' },
  { id: 'teams', label: 'Team colours' },
  { id: 'camera', label: 'Camera' },
  { id: 'audio', label: 'Audio' },
  { id: 'graphics', label: 'Graphics' },
  { id: 'hud', label: 'HUD & interface' },
  { id: 'playback', label: 'Playback' },
  { id: 'storage', label: 'Storage' },
  { id: 'diagnostics', label: 'Diagnostics' },
];

export const useSettingsSection = create<{ section: SettingsSectionId }>(() => ({ section: 'game' }));

export function setSettingsSection(section: SettingsSectionId): void {
  useSettingsSection.setState({ section });
}

/** Open Settings (optionally at a section). */
export function openSettings(section?: SettingsSectionId): void {
  if (section) setSettingsSection(section);
  navigate('settings');
}
