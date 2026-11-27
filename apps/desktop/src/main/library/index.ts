/**
 * Replay library. OWNER: unit 18 (scan + chokidar watch ignoring DissectTmp, summaries in the parse
 * worker + cache, opt-in archive, extra dirs, R6_OPEN_REPLAY).
 * SCAFFOLD: mock library under R6_MOCK; otherwise header-only summaries of <replayDir>/Match-* via the
 * parse worker and parseRound in the parse worker.
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  createMockLibrary,
  createMockMatchDetail,
  createMockRound,
  type MatchDetail,
  type MatchSummary,
  type RoundData,
  type RoundRef,
} from '@r6/shared';
import type { MainContext } from '../context';

export function registerLibrary(ctx: MainContext): void {
  let cache: MatchSummary[] | undefined;

  const replayDirs = async (): Promise<string[]> => {
    const s = ctx.use('settings').get();
    const inst = await ctx.use('install').detect();
    return [...new Set([...(inst.replayDir ? [inst.replayDir] : []), ...s.core.replayDirs])];
  };

  const scan = async (): Promise<MatchSummary[]> => {
    if (ctx.mock) return createMockLibrary();
    const out: MatchSummary[] = [];
    for (const dir of await replayDirs()) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(dir).filter((d) => d.startsWith('Match-'));
      } catch {
        continue;
      }
      let done = 0;
      for (const d of entries) {
        try {
          out.push(await ctx.workers.parse.call<MatchSummary>('summarizeMatch', [path.join(dir, d), 'game']));
        } catch (e) {
          ctx.log('library', `skip ${d}: ${String(e)}`);
        }
        ctx.emit('library:scanProgress', { done: ++done, total: entries.length });
      }
    }
    return out.sort((a, b) => b.startTime - a.startTime);
  };

  const list = async () => {
    cache ??= await scan();
    return cache;
  };

  const getRound = async (ref: RoundRef | { mock: number }): Promise<RoundData> => {
    if ('mock' in ref) return createMockRound(ref.mock);
    if ('file' in ref) {
      if (ref.file.startsWith('mock://') || ctx.mock) {
        const m = /mock:\/\/(.+?)\/R(\d+)\.rec$/.exec(ref.file);
        return createMockRound({ matchId: m?.[1], roundIndex: m ? Number(m[2]) - 1 : 0 });
      }
      return ctx.workers.parse.call<RoundData>('parseRound', [ref.file]);
    }
    if (ctx.mock) return createMockRound({ matchId: ref.matchId, roundIndex: ref.roundIndex });
    const m = (await list()).find((x) => x.matchId === ref.matchId);
    const r = m?.rounds[ref.roundIndex];
    if (!r) throw new Error(`round not found: ${ref.matchId} #${ref.roundIndex}`);
    return ctx.workers.parse.call<RoundData>('parseRound', [r.file]);
  };

  ctx.provide('library', { getRound });
  ctx.handle('library', {
    'library:list': list,
    'library:getMatch': async (matchId): Promise<MatchDetail | null> => {
      if (ctx.mock) return createMockMatchDetail(matchId) ?? null;
      return (await list()).find((m) => m.matchId === matchId) ?? null;
    },
    'library:getRound': (ref) => getRound(ref),
    'library:rescan': async () => {
      cache = await scan();
      ctx.emit('library:changed', cache);
    },
    'library:addReplayDir': async (dir) => {
      const s = ctx.use('settings');
      await s.update({ core: { replayDirs: [...new Set([...s.get().core.replayDirs, dir])] } });
      cache = await scan();
      ctx.emit('library:changed', cache);
    },
    'library:archiveMatch': async () => {
      throw new Error('archive: not implemented yet (unit 18)');
    },
  });
}
