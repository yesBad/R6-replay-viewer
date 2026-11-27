/**
 * Settings domain (unit 18): `<userData>/settings.json` with schema migrations, sanitising, atomic
 * coalesced writes and `settings:changed` broadcasts (see ./store.ts). In-memory only under R6_MOCK.
 * Also provides `settingsStore` (change subscription + meta) to the other unit-18 domains.
 */
import path from 'node:path';
import { app } from 'electron';
import type { MainContext } from '../context';
import { flushOnQuit } from './quit';
import { SettingsStore } from './store';

export { flushOnQuit } from './quit';
export type { SettingsListener, SettingsMeta } from './store';
export { applySettingsPatch, migrateSettingsFile, SETTINGS_SCHEMA_VERSION, sanitizeSettings } from './store';

declare module '../context' {
  interface MainServices {
    /** Full settings store (unit 18): change subscription, first-run flag, meta (FOV import…). */
    settingsStore: SettingsStore;
  }
}

function appVersion(): string | undefined {
  try {
    return app.getVersion();
  } catch {
    return undefined;
  }
}

export function registerSettings(ctx: MainContext): void {
  const store = new SettingsStore({
    file: ctx.mock ? undefined : path.join(ctx.paths.userData, 'settings.json'),
    appVersion: appVersion(),
    log: (m) => ctx.log('settings', m),
  });
  store.onChange((next) => ctx.emit('settings:changed', next));
  ctx.provide('settings', { get: () => store.get(), update: (patch) => store.update(patch) });
  ctx.provide('settingsStore', store);
  ctx.handle('settings', {
    'settings:get': () => store.get(),
    'settings:update': (patch) => store.update(patch),
  });
  if (!ctx.mock) flushOnQuit(() => store.flush());
}
