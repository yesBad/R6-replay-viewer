/**
 * Settings persistence (unit 18). File `<userData>/settings.json`:
 *   { "schemaVersion": 1, "settings": DeepPartial<Settings>, "meta": SettingsMeta }
 * Schema v0 (the scaffold) stored a bare Settings object; `migrateSettingsFile` upgrades it.
 * Loading merges the file over `defaultSettings()` (new keys get defaults), sanitises every leaf and
 * normalises a stored `archiveEnabled: true` without an `archiveDir` to false (`normalizeLoadedSettings`).
 * Writes are atomic and coalesced; a corrupt file is moved aside to `settings.json.corrupt-<ts>`.
 * Without a file (R6_MOCK) everything stays in memory.
 *
 * Patch semantics (`applySettingsPatch`): deep merge via `mergeSettings` (arrays replace); a key whose
 * value is explicitly `null` or `undefined` is reset (optional paths are cleared, required ones fall
 * back to their default).
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  CAMERA_MODES,
  type DeepPartial,
  defaultSettings,
  freeCamSlowKeyAllowed,
  mergeSettings,
  type Settings,
} from '@r6/shared';
import { CoalescingWriter } from './atomicWrite';

export const SETTINGS_SCHEMA_VERSION = 1;

export interface SettingsMeta {
  /** Epoch ms of the first run (file creation). */
  createdAt?: number;
  /** App version that last wrote the file. */
  appVersion?: string;
  /** Schema version the file had when it was loaded, if it was migrated. */
  migratedFrom?: number;
  /** Result of the one-time FOV import from GameSettings.ini. */
  fovImport?: { at: number; fovDeg?: number; from?: string; skipped?: 'userChanged' };
}

export interface SettingsFile {
  schemaVersion: number;
  settings: DeepPartial<Settings>;
  meta: SettingsMeta;
}

type RawFile = Record<string, unknown>;

/** MIGRATIONS[n] upgrades a schema-n file to schema n+1. */
const MIGRATIONS: Record<number, (raw: RawFile) => RawFile> = {
  // v0 → v1: the scaffold wrote the bare Settings object.
  0: (raw) => ({ schemaVersion: 1, settings: raw, meta: {} }),
};

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface MigratedSettingsFile {
  file: SettingsFile;
  fromVersion: number;
  /** Unknown top-level keys of the envelope (kept on write, e.g. from a newer app). */
  extra: Record<string, unknown>;
}

export function migrateSettingsFile(raw: unknown): MigratedSettingsFile {
  if (!isPlainObject(raw)) throw new Error('settings file is not a JSON object');
  const fromVersion =
    typeof raw.schemaVersion === 'number' && Number.isInteger(raw.schemaVersion) ? raw.schemaVersion : 0;
  let cur: RawFile = raw;
  for (let v = fromVersion; v < SETTINGS_SCHEMA_VERSION; v++) {
    const m = MIGRATIONS[v];
    if (!m) throw new Error(`no settings migration from schema ${v}`);
    cur = m(cur);
  }
  const extra: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(cur))
    if (k !== 'schemaVersion' && k !== 'settings' && k !== 'meta' && !FORBIDDEN_KEYS.has(k)) extra[k] = v;
  return {
    file: {
      // A newer file (downgraded app) is read best-effort and keeps its version label on write.
      schemaVersion: Math.max(SETTINGS_SCHEMA_VERSION, fromVersion),
      settings: (isPlainObject(cur.settings) ? cur.settings : {}) as DeepPartial<Settings>,
      meta: (isPlainObject(cur.meta) ? cur.meta : {}) as SettingsMeta,
    },
    fromVersion,
    extra,
  };
}

/** Synchronous short sleep (startup only) for retrying transient file locks. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const TRANSIENT = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE']);

/** Read the settings file, retrying transient lock errors (antivirus / indexer). */
function readWithRetry(file: string): { text?: string; code?: string; error?: unknown } {
  for (let i = 0; ; i++) {
    try {
      return { text: fs.readFileSync(file, 'utf8') };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || !code || !TRANSIENT.has(code) || i >= 5) return { code, error: e };
      sleepSync(40 * (i + 1));
    }
  }
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const OPTIONAL_PATHS: [keyof Settings, string][] = [
  ['core', 'gameDir'],
  ['library', 'archiveDir'],
  ['assets', 'oodlePath'],
  ['assets', 'cacheDir'],
];

function sanitizeAgainst(value: unknown, def: unknown): unknown {
  if (Array.isArray(def)) return Array.isArray(value) ? value : def;
  if (isPlainObject(def)) {
    const src = isPlainObject(value) ? value : {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src)) if (!FORBIDDEN_KEYS.has(k)) out[k] = v;
    for (const [k, d] of Object.entries(def)) out[k] = sanitizeAgainst(src[k], d);
    return out;
  }
  if (typeof def === 'number') return typeof value === 'number' && Number.isFinite(value) ? value : def;
  if (typeof def === 'boolean') return typeof value === 'boolean' ? value : def;
  if (typeof def === 'string') return typeof value === 'string' ? value : def;
  return value;
}

const clampN = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
function oneOf<T>(v: T, allowed: readonly T[], d: T): T {
  return allowed.includes(v) ? v : d;
}

/** Type-check every leaf against the defaults, clamp ranges, drop invalid optional paths. */
export function sanitizeSettings(input: unknown): Settings {
  const d = defaultSettings();
  const s = sanitizeAgainst(input, d) as Settings;
  for (const [section, key] of OPTIONAL_PATHS) {
    const sec = s[section] as unknown as Record<string, unknown>;
    const v = sec[key];
    if (typeof v !== 'string' || !v.trim()) delete sec[key];
  }
  const dirs = new Set<string>();
  for (const x of s.core.replayDirs) if (typeof x === 'string' && x.trim()) dirs.add(x.trim());
  s.core.replayDirs = [...dirs];
  s.assets.textureTier = clampN(Math.round(s.assets.textureTier), 0, 4) as Settings['assets']['textureTier'];
  if (s.ui.teamColors.length !== 2 || !s.ui.teamColors.every((c) => typeof c === 'string' && c))
    s.ui.teamColors = d.ui.teamColors;
  s.ui.scale = clampN(s.ui.scale, 0.5, 3);
  s.playback.defaultSpeed = clampN(s.playback.defaultSpeed, 0.05, 16);
  s.playback.defaultView = oneOf(s.playback.defaultView, CAMERA_MODES, d.playback.defaultView);
  s.camera.fovDeg = clampN(s.camera.fovDeg, 20, 150);
  s.camera.freeCamSpeed = clampN(s.camera.freeCamSpeed, 0.1, 200);
  s.camera.eyeSmoothingMs = clampN(s.camera.eyeSmoothingMs, 0, 2000);
  if (!freeCamSlowKeyAllowed(s.camera.freeCamSlowKey)) s.camera.freeCamSlowKey = d.camera.freeCamSlowKey;
  s.render.quality = oneOf(s.render.quality, ['low', 'medium', 'high', 'ultra'] as const, d.render.quality);
  s.render.maxDrawDistance = clampN(s.render.maxDrawDistance, 10, 100_000);
  s.audio.master = clampN(s.audio.master, 0, 1);
  for (const k of Object.keys(s.audio.buses) as (keyof Settings['audio']['buses'])[]) {
    const v = s.audio.buses[k];
    s.audio.buses[k] = typeof v === 'number' && Number.isFinite(v) ? clampN(v, 0, 1) : 1;
  }
  s.audio.perspective = oneOf(s.audio.perspective, ['spectator', 'player'] as const, d.audio.perspective);
  return s;
}

/** Split a patch into (merge part, paths to reset). Arrays are leaves. */
function splitPatch(patch: unknown, at: string[], resets: string[][]): unknown {
  if (!isPlainObject(patch)) return patch;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(patch)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const v = patch[k];
    if (v === null || v === undefined) resets.push([...at, k]);
    else out[k] = splitPatch(v, [...at, k], resets);
  }
  return out;
}

function deleteAt<T>(obj: T, p: string[]): T {
  if (!p.length || !isPlainObject(obj)) return obj;
  const [head, ...rest] = p;
  const copy: Record<string, unknown> = { ...obj };
  if (!rest.length) delete copy[head];
  else if (isPlainObject(copy[head])) copy[head] = deleteAt(copy[head], rest);
  return copy as T;
}

/**
 * Load-time normalisation of stored settings. Archiving is opt-in and only effective with a folder
 * (`library/service.ts` `autoArchiveEnabled`), but before the default became `false` every written file
 * stored `archiveEnabled: true`: without an `archiveDir` that is turned off so the stored value matches
 * the Settings toggle. Conversely a file that names an `archiveDir` but omits `archiveEnabled` (v0 / hand
 * edited) archived under the old default and keeps doing so. Not part of `sanitizeSettings`, so a patch may
 * still set the flag before the folder. `stored` is the file's raw settings; returns true when `s` changed.
 */
export function normalizeLoadedSettings(s: Settings, stored?: unknown): boolean {
  const lib = isPlainObject(stored) && isPlainObject(stored.library) ? stored.library : {};
  if (s.library.archiveDir && typeof lib.archiveEnabled !== 'boolean' && !s.library.archiveEnabled) {
    s.library.archiveEnabled = true;
    return true;
  }
  if (s.library.archiveEnabled && !s.library.archiveDir) {
    s.library.archiveEnabled = false;
    return true;
  }
  return false;
}

export function applySettingsPatch(base: Settings, patch: unknown): Settings {
  const resets: string[][] = [];
  const merge = splitPatch(patch, [], resets);
  let next = mergeSettings(base, merge);
  for (const p of resets) next = deleteAt(next, p);
  return sanitizeSettings(next);
}

export interface SettingsStoreOptions {
  /** Settings file; undefined → in-memory only (mock mode). */
  file?: string;
  appVersion?: string;
  log?: (msg: string) => void;
  now?: () => number;
}

export type SettingsListener = (next: Settings, prev: Settings) => void;

export class SettingsStore {
  readonly file: string | undefined;
  /** True when no settings file existed at startup. */
  readonly firstRun: boolean;
  /** Schema version found on disk (undefined on first run / in memory). */
  readonly loadedSchema: number | undefined;
  /**
   * True when the file exists but could not be read (persistent lock / permissions): the store then
   * runs in memory and never writes, so the user's real file is not replaced by defaults.
   */
  readonly readFailed: boolean;
  private current: Settings;
  private meta: SettingsMeta;
  private fileVersion = SETTINGS_SCHEMA_VERSION;
  private extra: Record<string, unknown> = {};
  private readonly listeners = new Set<SettingsListener>();
  private readonly writer: CoalescingWriter | undefined;
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: SettingsStoreOptions = {}) {
    this.file = opts.file;
    this.log = opts.log ?? (() => undefined);
    const now = opts.now ?? Date.now;
    let settings = defaultSettings();
    let meta: SettingsMeta = {};
    let firstRun = false;
    let readFailed = false;
    let loadedSchema: number | undefined;
    let needsWrite = false;
    if (this.file) {
      const r = readWithRetry(this.file);
      const text = r.text;
      if (text === undefined) {
        firstRun = r.code === 'ENOENT';
        readFailed = !firstRun;
        if (readFailed) this.log(`cannot read settings (${String(r.error)}); not writing this session`);
      }
      if (text !== undefined) {
        try {
          const { file, fromVersion, extra } = migrateSettingsFile(JSON.parse(text.replace(/^﻿/, '')));
          loadedSchema = fromVersion;
          settings = sanitizeSettings(mergeSettings(settings, file.settings));
          // Normalise and write back, but leave a newer file's semantics alone (a downgraded app reads it
          // best-effort and its later writes would carry the change); the service still needs a folder.
          if (fromVersion <= SETTINGS_SCHEMA_VERSION && normalizeLoadedSettings(settings, file.settings))
            needsWrite = true;
          meta = file.meta;
          this.fileVersion = file.schemaVersion;
          this.extra = extra;
          if (fromVersion < SETTINGS_SCHEMA_VERSION) {
            meta = { ...meta, migratedFrom: fromVersion };
            needsWrite = true;
          } else if (fromVersion > SETTINGS_SCHEMA_VERSION) {
            this.log(
              `settings schema ${fromVersion} is newer than ${SETTINGS_SCHEMA_VERSION}; reading best-effort`,
            );
          }
        } catch (e) {
          const aside = `${this.file}.corrupt-${now()}`;
          this.log(`settings file unreadable (${String(e)}); moved to ${path.basename(aside)}`);
          try {
            fs.renameSync(this.file, aside);
          } catch {
            /* keep going with defaults */
          }
          needsWrite = true;
        }
      }
      if (firstRun) {
        meta = { createdAt: now() };
        needsWrite = true;
      }
      if (!readFailed)
        this.writer = new CoalescingWriter(
          this.file,
          () => this.serialize(),
          (e) => this.log(`settings write failed: ${String(e)}`),
        );
    }
    this.current = settings;
    this.meta = meta;
    this.firstRun = firstRun;
    this.readFailed = readFailed;
    this.loadedSchema = loadedSchema;
    if (needsWrite) void this.persist();
  }

  get(): Settings {
    return this.current;
  }

  getMeta(): SettingsMeta {
    return this.meta;
  }

  /** Apply a patch. `current` changes synchronously; the promise resolves once it is on disk. */
  update(patch: DeepPartial<Settings>): Promise<Settings> {
    const prev = this.current;
    const next = applySettingsPatch(prev, patch);
    if (JSON.stringify(next) === JSON.stringify(prev)) return Promise.resolve(prev);
    this.current = next;
    for (const l of this.listeners) {
      try {
        l(next, prev);
      } catch (e) {
        this.log(`settings listener failed: ${String(e)}`);
      }
    }
    return this.persist().then(() => next);
  }

  setMeta(patch: Partial<SettingsMeta>): Promise<void> {
    this.meta = { ...this.meta, ...patch };
    return this.persist();
  }

  onChange(cb: SettingsListener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  flush(): Promise<void> {
    return this.writer?.flush() ?? Promise.resolve();
  }

  private persist(): Promise<void> {
    return this.writer?.schedule() ?? Promise.resolve();
  }

  private serialize(): string {
    const file: SettingsFile = {
      schemaVersion: this.fileVersion,
      settings: this.current,
      meta: { ...this.meta, ...(this.opts.appVersion ? { appVersion: this.opts.appVersion } : {}) },
    };
    return `${JSON.stringify({ ...this.extra, ...file }, null, 2)}\n`;
  }
}
