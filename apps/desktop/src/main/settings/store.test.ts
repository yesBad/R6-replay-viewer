import fs from 'node:fs';
import path from 'node:path';
import { defaultSettings, type Settings } from '@r6/shared';
import { scratchDir } from '@r6/shared/node';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CoalescingWriter, writeFileAtomic } from './atomicWrite';
import {
  applySettingsPatch,
  migrateSettingsFile,
  normalizeLoadedSettings,
  SETTINGS_SCHEMA_VERSION,
  SettingsStore,
  sanitizeSettings,
} from './store';

let root: string;
let n = 0;
const fresh = () => {
  const d = path.join(root, `case-${n++}`);
  fs.mkdirSync(d, { recursive: true });
  return path.join(d, 'settings.json');
};
const readJson = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8'));

beforeAll(() => {
  root = scratchDir(`18/settings-${process.pid}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('atomic writes', () => {
  it('replaces the file and leaves no temp files', async () => {
    const f = fresh();
    await writeFileAtomic(f, 'one');
    await writeFileAtomic(f, 'two');
    expect(fs.readFileSync(f, 'utf8')).toBe('two');
    expect(fs.readdirSync(path.dirname(f))).toEqual(['settings.json']);
  });

  it('coalesces bursts into few writes and always ends with the latest state', async () => {
    const f = fresh();
    let state = 0;
    let writes = 0;
    const w = new CoalescingWriter(f, () => {
      writes++;
      return String(state);
    });
    const ps: Promise<void>[] = [];
    for (let i = 1; i <= 20; i++) {
      state = i;
      ps.push(w.schedule());
    }
    await Promise.all(ps);
    await w.flush();
    expect(fs.readFileSync(f, 'utf8')).toBe('20');
    expect(writes).toBeLessThanOrEqual(2);
  });
});

describe('settings schema', () => {
  it('migrates the scaffold (v0 bare object) format', () => {
    const { file, fromVersion } = migrateSettingsFile({
      camera: { fovDeg: 77 },
      core: { replayDirs: ['X:/r'] },
    });
    expect(fromVersion).toBe(0);
    expect(file.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(file.settings.camera?.fovDeg).toBe(77);
    expect(file.meta).toEqual({});
    expect(() => migrateSettingsFile([1, 2])).toThrow();
    expect(() => migrateSettingsFile('x')).toThrow();
  });

  it('reads newer files best-effort', () => {
    const { file } = migrateSettingsFile({
      schemaVersion: 99,
      settings: { ui: { scale: 2 } },
      meta: { x: 1 },
    });
    expect(file.settings.ui?.scale).toBe(2);
  });

  it('keeps an allowed move-slow key and adds the default to old files', () => {
    const d = defaultSettings();
    expect(
      sanitizeSettings({ ...d, camera: { ...d.camera, freeCamSlowKey: 'KeyG' } }).camera.freeCamSlowKey,
    ).toBe('KeyG');
    const { freeCamSlowKey: _, ...old } = d.camera;
    expect(sanitizeSettings({ ...d, camera: old }).camera.freeCamSlowKey).toBe('CapsLock');
    for (const bad of ['ControlLeft', 'AltRight', 'Space', 'KeyQ', 'ShiftLeft', 42])
      expect(
        sanitizeSettings({ ...d, camera: { ...d.camera, freeCamSlowKey: bad } }).camera.freeCamSlowKey,
      ).toBe('CapsLock');
  });

  it('sanitises wrong types, ranges and enums back to defaults', () => {
    const d = defaultSettings();
    const s = sanitizeSettings({
      ...d,
      core: { gameDir: '', replayDirs: ['a', 'a', '', 5] },
      camera: { ...d.camera, fovDeg: 'wide', freeCamSpeed: Number.NaN, freeCamSlowKey: 'KeyW' },
      assets: { ...d.assets, textureTier: 9, oodlePath: 42 },
      playback: { ...d.playback, defaultView: 'cinematic' },
      render: { ...d.render, quality: 'insane' },
      audio: { ...d.audio, master: 7, buses: { ...d.audio.buses, music: -1 } },
      ui: { ...d.ui, teamColors: ['#fff'] },
      extra: { kept: true },
    });
    expect(s.core.gameDir).toBeUndefined();
    expect('gameDir' in s.core).toBe(false);
    expect(s.core.replayDirs).toEqual(['a']);
    expect(s.camera.fovDeg).toBe(d.camera.fovDeg);
    expect(s.camera.freeCamSpeed).toBe(d.camera.freeCamSpeed);
    expect(s.camera.freeCamSlowKey).toBe('CapsLock');
    expect(s.assets.textureTier).toBe(4);
    expect('oodlePath' in s.assets).toBe(false);
    expect(s.playback.defaultView).toBe(d.playback.defaultView);
    expect(s.render.quality).toBe(d.render.quality);
    expect(s.audio.master).toBe(1);
    expect(s.audio.buses.music).toBe(0);
    expect(s.ui.teamColors).toEqual(d.ui.teamColors);
    expect((s as unknown as Record<string, unknown>).extra).toEqual({ kept: true });
  });

  it('patches deep-merge, replace arrays, and null/undefined reset a key', () => {
    let s: Settings = defaultSettings();
    s = applySettingsPatch(s, { core: { gameDir: 'G:/R6', replayDirs: ['a', 'b'] }, camera: { fovDeg: 90 } });
    expect(s.core).toEqual({ gameDir: 'G:/R6', replayDirs: ['a', 'b'] });
    expect(s.camera.mouseSensitivity).toBe(1);
    s = applySettingsPatch(s, { core: { replayDirs: ['c'] } });
    expect(s.core.replayDirs).toEqual(['c']);
    expect(s.core.gameDir).toBe('G:/R6');
    s = applySettingsPatch(s, { core: { gameDir: null }, camera: { fovDeg: undefined } });
    expect('gameDir' in s.core).toBe(false);
    expect(s.camera.fovDeg).toBe(defaultSettings().camera.fovDeg);
    // Prototype keys are dropped.
    s = applySettingsPatch(s, JSON.parse('{"ui":{"__proto__":{"polluted":true}}}'));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect((s.ui as unknown as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('SettingsStore', () => {
  it('first run: defaults, file created with schema + meta', async () => {
    const f = fresh();
    const s = new SettingsStore({ file: f, appVersion: '1.2.3', now: () => 1000 });
    expect(s.firstRun).toBe(true);
    expect(s.get()).toEqual(defaultSettings());
    await s.flush();
    const j = readJson(f);
    expect(j.schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
    expect(j.meta).toMatchObject({ createdAt: 1000, appVersion: '1.2.3' });
    expect(j.settings).toEqual(defaultSettings());
  });

  it('persists updates, emits only real changes, reloads them', async () => {
    const f = fresh();
    const s = new SettingsStore({ file: f });
    const seen: [number, number][] = [];
    s.onChange((next, prev) => seen.push([prev.camera.fovDeg, next.camera.fovDeg]));
    const r = await s.update({ camera: { fovDeg: 88 } });
    expect(r.camera.fovDeg).toBe(88);
    await s.update({ camera: { fovDeg: 88 } }); // no-op
    expect(seen).toEqual([[60, 88]]);
    const again = new SettingsStore({ file: f });
    expect(again.firstRun).toBe(false);
    expect(again.get().camera.fovDeg).toBe(88);
  });

  it('applies updates synchronously and serialises concurrent writes (last wins)', async () => {
    const f = fresh();
    const s = new SettingsStore({ file: f });
    const ps = [];
    for (let i = 0; i < 30; i++) {
      ps.push(s.update({ ui: { scale: 1 + i / 100 } }));
      expect(s.get().ui.scale).toBeCloseTo(1 + i / 100);
    }
    await Promise.all(ps);
    expect(readJson(f).settings.ui.scale).toBeCloseTo(1.29);
    expect(fs.readdirSync(path.dirname(f)).filter((x) => x.endsWith('.tmp'))).toEqual([]);
  });

  it('migrates a scaffold v0 file on load and rewrites it as v1', async () => {
    const f = fresh();
    fs.writeFileSync(f, JSON.stringify({ camera: { fovDeg: 81 }, library: { archiveEnabled: false } }));
    const s = new SettingsStore({ file: f });
    expect(s.loadedSchema).toBe(0);
    expect(s.get().camera.fovDeg).toBe(81);
    expect(s.get().library.archiveEnabled).toBe(false);
    expect(s.get().library.watch).toBe(true); // new keys get defaults
    await s.flush();
    const j = readJson(f);
    expect(j.schemaVersion).toBe(1);
    expect(j.meta.migratedFrom).toBe(0);
    expect(j.settings.camera.fovDeg).toBe(81);
  });

  it('archiving is opt-in: off by default and on first run', async () => {
    expect(defaultSettings().library.archiveEnabled).toBe(false);
    const f = fresh();
    const s = new SettingsStore({ file: f });
    expect(s.get().library.archiveEnabled).toBe(false);
    await s.flush();
    expect(readJson(f).settings.library.archiveEnabled).toBe(false);
  });

  it('a stored archiveEnabled without an archive folder loads (and is rewritten) as off', async () => {
    const f = fresh();
    // What every file written while the default was `true` contains.
    fs.writeFileSync(
      f,
      JSON.stringify({
        schemaVersion: 1,
        settings: { library: { archiveEnabled: true, watch: true } },
        meta: {},
      }),
    );
    const s = new SettingsStore({ file: f });
    expect(s.get().library.archiveEnabled).toBe(false);
    await s.flush();
    expect(readJson(f).settings.library.archiveEnabled).toBe(false);
    expect(readJson(f).schemaVersion).toBe(SETTINGS_SCHEMA_VERSION);
  });

  it('a stored archiveEnabled with an archive folder stays on (file untouched)', async () => {
    const f = fresh();
    const raw = JSON.stringify({
      schemaVersion: 1,
      settings: { library: { archiveEnabled: true, archiveDir: 'G:/Archive', watch: true } },
      meta: {},
    });
    fs.writeFileSync(f, raw);
    const s = new SettingsStore({ file: f });
    expect(s.get().library).toMatchObject({ archiveEnabled: true, archiveDir: 'G:/Archive' });
    await s.flush();
    expect(fs.readFileSync(f, 'utf8')).toBe(raw); // nothing to normalise → not rewritten
  });

  it('patches may still enable archiving before the folder arrives (normalised on load only)', () => {
    const s = applySettingsPatch(defaultSettings(), { library: { archiveEnabled: true } });
    expect(s.library.archiveEnabled).toBe(true);
    expect(normalizeLoadedSettings(s)).toBe(true);
    expect(s.library.archiveEnabled).toBe(false);
    expect(normalizeLoadedSettings(s)).toBe(false);
  });

  it('a stored archive folder without the flag keeps archiving (old default), an explicit false stays off', () => {
    const load = (library: object) => {
      const f = fresh();
      fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, settings: { library }, meta: {} }));
      return new SettingsStore({ file: f }).get().library;
    };
    expect(load({ archiveDir: 'G:/Archive' }).archiveEnabled).toBe(true);
    expect(load({ archiveDir: 'G:/Archive', archiveEnabled: false }).archiveEnabled).toBe(false);
  });

  it('does not normalise a newer-schema file (downgraded app)', () => {
    const f = fresh();
    fs.writeFileSync(
      f,
      JSON.stringify({ schemaVersion: 99, settings: { library: { archiveEnabled: true } }, meta: {} }),
    );
    expect(new SettingsStore({ file: f }).get().library.archiveEnabled).toBe(true);
  });

  it('moves a corrupt file aside and starts from defaults', async () => {
    const f = fresh();
    fs.writeFileSync(f, '{ not json');
    const logs: string[] = [];
    const s = new SettingsStore({ file: f, log: (m) => logs.push(m), now: () => 42 });
    expect(s.get()).toEqual(defaultSettings());
    expect(fs.existsSync(`${f}.corrupt-42`)).toBe(true);
    expect(logs.join()).toContain('unreadable');
    await s.flush();
    expect(readJson(f).schemaVersion).toBe(1);
  });

  it('never overwrites a settings file it could not read', async () => {
    const f = fresh();
    fs.mkdirSync(f); // reading a directory fails with a non-ENOENT error
    const logs: string[] = [];
    const s = new SettingsStore({ file: f, log: (m) => logs.push(m) });
    expect(s.readFailed).toBe(true);
    expect(s.firstRun).toBe(false);
    await s.update({ camera: { fovDeg: 99 } });
    expect(s.get().camera.fovDeg).toBe(99); // in memory only
    await s.flush();
    expect(fs.statSync(f).isDirectory()).toBe(true);
    expect(fs.readdirSync(path.dirname(f))).toEqual(['settings.json']);
    expect(logs.join()).toContain('not writing');
  });

  it('keeps a newer schema label and unknown envelope keys (downgraded app)', async () => {
    const f = fresh();
    fs.writeFileSync(
      f,
      JSON.stringify({
        schemaVersion: 7,
        settings: { ui: { scale: 2 }, futureKey: 1 },
        meta: {},
        profiles: [1],
      }),
    );
    const s = new SettingsStore({ file: f });
    expect(s.loadedSchema).toBe(7);
    expect(s.get().ui.scale).toBe(2);
    await s.flush();
    expect(readJson(f).schemaVersion).toBe(7); // not rewritten on load
    await s.update({ ui: { scale: 1.5 } });
    const j = readJson(f);
    expect(j.schemaVersion).toBe(7);
    expect(j.profiles).toEqual([1]);
    expect(j.settings.futureKey).toBe(1);
    expect(j.meta.migratedFrom).toBeUndefined();
  });

  it('stays in memory without a file (mock mode)', async () => {
    const s = new SettingsStore();
    let events = 0;
    s.onChange(() => events++);
    await s.update({ audio: { master: 0.5 } });
    expect(s.get().audio.master).toBe(0.5);
    expect(events).toBe(1);
    expect(s.firstRun).toBe(false);
  });

  it('keeps meta across updates', async () => {
    const f = fresh();
    const s = new SettingsStore({ file: f });
    await s.setMeta({ fovImport: { at: 1, fovDeg: 90 } });
    await s.update({ ui: { scale: 1.5 } });
    expect(readJson(f).meta.fovImport).toEqual({ at: 1, fovDeg: 90 });
    expect(new SettingsStore({ file: f }).getMeta().fovImport?.fovDeg).toBe(90);
  });
});
