/**
 * Test-only helpers (imported by *.test.ts only): fake match folders on disk and a fake
 * `summarizeMatch` / `parseRound` pair so the library can be tested without real replays.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  createMockLibrary,
  createMockRound,
  defaultSettings,
  type InstallInfo,
  type IpcEvent,
  type IpcEventMap,
  type MatchSummary,
  type RoundData,
  type Settings,
} from '@r6/shared';
import { applySettingsPatch } from '../settings/store';
import type { LibraryDeps } from './service';

/** Write `<dir>/<matchId>/<matchId>-Rxx.rec` files with deterministic bytes; returns the folder. */
export function makeMatch(dir: string, matchId: string, rounds: number, bytes = 1000): string {
  const folder = path.join(dir, matchId);
  fs.mkdirSync(folder, { recursive: true });
  const old = Date.now() / 1000 - 3600;
  for (let i = 1; i <= rounds; i++) {
    const f = path.join(folder, `${matchId}-R${String(i).padStart(2, '0')}.rec`);
    fs.writeFileSync(f, Buffer.alloc(bytes + i, i));
    fs.utimesSync(f, old, old);
  }
  return folder;
}

/** Fake summary: shape of the mock library, ids/paths/rounds from the folder. */
export function fakeSummarize(calls: string[] = []) {
  return async (folder: string, source: MatchSummary['source']): Promise<MatchSummary> => {
    calls.push(folder);
    const recs = fs
      .readdirSync(folder)
      .filter((f) => f.toLowerCase().endsWith('.rec'))
      .sort();
    if (!recs.length) throw new Error(`no .rec files in ${folder}`);
    const tpl = createMockLibrary()[0];
    const matchId = path.basename(folder);
    const m = /Match-(\d{4})-(\d\d)-(\d\d)_(\d\d)-(\d\d)-(\d\d)/.exec(matchId);
    const start = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : 0;
    const rounds = recs.map((r, i) => {
      const file = path.join(folder, r);
      return {
        ...tpl.rounds[0],
        roundIndex: i,
        roundNumber: i,
        file,
        size: fs.statSync(file).size,
        scoresAfter: [i + 1, 0] as [number, number],
      };
    });
    return {
      ...tpl,
      matchId,
      folder,
      startTime: start,
      date: new Date(start).toISOString(),
      rounds,
      finalScore: [rounds.length, 0],
      totalBytes: rounds.reduce((s, r) => s + r.size, 0),
      archived: source === 'archive',
      source,
    };
  };
}

export function fakeParse(calls: string[] = []) {
  return async (file: string): Promise<RoundData> => {
    calls.push(file);
    const base = path.basename(file);
    const m = /^(Match-.+?)-R(\d+)\.rec$/i.exec(base);
    const r = createMockRound({ matchId: m?.[1], roundIndex: m ? Number(m[2]) - 1 : 0 });
    return { ...r, file, ref: { file } };
  };
}

export interface TestDeps extends LibraryDeps {
  events: { event: IpcEvent; payload: unknown }[];
  logs: string[];
  settings: Settings;
  summarizeCalls: string[];
  parseCalls: string[];
}

export function testDeps(o: {
  replayDir?: string;
  dataCache?: string;
  archiveDir: string;
  settings?: Partial<Settings['library']>;
  extra?: Partial<LibraryDeps>;
}): TestDeps {
  const events: TestDeps['events'] = [];
  const logs: string[] = [];
  const summarizeCalls: string[] = [];
  const parseCalls: string[] = [];
  const listeners = new Set<(n: Settings, p: Settings) => void>();
  const d: TestDeps = {
    events,
    logs,
    summarizeCalls,
    parseCalls,
    settings: applySettingsPatch(defaultSettings(), {
      library: { archiveEnabled: false, watch: false, ...o.settings },
    }),
    mock: false,
    autoArchiveDefault: true,
    dataCache: o.dataCache,
    defaultArchiveDir: o.archiveDir,
    buildId: 'test',
    getSettings: () => d.settings,
    updateSettings: async (patch) => {
      const prev = d.settings;
      d.settings = applySettingsPatch(prev, patch);
      for (const l of listeners) l(d.settings, prev);
      return d.settings;
    },
    onSettingsChange: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    detectInstall: async (): Promise<InstallInfo> =>
      o.replayDir
        ? { exists: true, gameDir: path.dirname(o.replayDir), replayDir: o.replayDir }
        : { exists: false },
    summarize: fakeSummarize(summarizeCalls),
    parse: fakeParse(parseCalls),
    emit: <E extends IpcEvent>(event: E, payload: IpcEventMap[E]) => {
      events.push({ event, payload });
    },
    log: (m) => logs.push(m),
    watch: false,
    warmStats: false,
    archiveMinAgeMs: 0,
    ...o.extra,
  };
  return d;
}

export async function waitFor(cond: () => boolean, timeoutMs = 10_000, stepMs = 25): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor: timed out');
    await new Promise((r) => setTimeout(r, stepMs));
  }
}
