/**
 * Settings domain. OWNER: unit 18.
 * SCAFFOLD: JSON file at <userData>/settings.json (in-memory only under R6_MOCK), deep-merged patches,
 * `settings:changed` broadcast.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type DeepPartial, defaultSettings, mergeSettings, type Settings } from '@r6/shared';
import type { MainContext } from '../context';

export function registerSettings(ctx: MainContext): void {
  const file = path.join(ctx.paths.userData, 'settings.json');
  let current = defaultSettings();
  if (!ctx.mock) {
    try {
      current = mergeSettings(current, JSON.parse(fs.readFileSync(file, 'utf8')) as DeepPartial<Settings>);
    } catch {
      /* first run */
    }
  }
  const update = async (patch: DeepPartial<Settings>): Promise<Settings> => {
    current = mergeSettings(current, patch);
    if (!ctx.mock) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(current, null, 2));
    }
    ctx.emit('settings:changed', current);
    return current;
  };
  ctx.provide('settings', { get: () => current, update });
  ctx.handle('settings', {
    'settings:get': () => current,
    'settings:update': (patch) => update(patch),
  });
}
