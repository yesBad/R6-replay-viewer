/**
 * Real replays (R6_REAL=1, no game needed), unit 138: every match folder under R6_REPLAY_DIR gets the same
 * format, reason and season from the desktop's identity paths (`identifySummary` on a summary without a format,
 * `fallbackSummary` from the real round headers) as from the parser's `summarizeMatch`. Prints season / build /
 * format counts only, never player names.
 */
import fs from 'node:fs';
import path from 'node:path';
import { summarizeMatch, summarizeRound } from '@r6/rec-parser';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { readMatchFolder } from './folders';
import { fallbackSummary, formatOfIdent, identifySummary, readRecIdent } from './format';

const env = testEnv();

/** Folders holding `.rec` files, up to two levels below the replay dir (season subfolders included). */
function matchFolders(root: string, depth = 2): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    if (fs.readdirSync(dir).some((f) => f.toLowerCase().endsWith('.rec'))) out.push(dir);
    else if (depth > 1) out.push(...matchFolders(dir, depth - 1));
  }
  return out.sort();
}

describe.skipIf(!env.realReplays)('real MatchReplay: desktop format == parser format (R6_REAL=1)', () => {
  it('every corpus match', { timeout: 600_000 }, async () => {
    const folders = matchFolders(env.replayDir);
    expect(folders.length).toBeGreaterThan(0);
    const counts = new Map<string, number>();
    for (const folder of folders) {
      const s = await summarizeMatch(folder, 'game');
      const name = path.basename(folder);
      const bare = { ...s, season: undefined, code: undefined, format: undefined, formatReason: undefined };
      const id = await identifySummary(bare);
      expect(id.format, name).toBe(s.format);
      expect(id.season, name).toBe(s.season);
      expect(id.code, name).toBe(s.code);
      // a match whose rounds share one profile gets the parser's reason too (matchProfile names odd rounds)
      if (!/\bround/.test(s.formatReason ?? '')) expect(id.formatReason, name).toBe(s.formatReason);
      // per round: the desktop identity gives the parser's own round profile
      for (const r of s.rounds) {
        const own = (await summarizeRound(r.file, r.roundIndex)).profile;
        expect(formatOfIdent(await readRecIdent(r.file)), `${name} ${r.roundIndex}`).toMatchObject({
          format: own.support,
          season: own.season,
        });
      }

      const mf = await readMatchFolder(folder);
      if (!mf) throw new Error(`${name}: no folder`);
      const fb = await fallbackSummary(mf, 'game', new Error('test failure'));
      expect(fb.format, name).toBe(s.format);
      expect(fb.season, name).toBe(s.season);
      expect(fb.code, name).toBe(s.code);

      const key = `${s.season ?? '?'} ${s.code ?? '-'} ${s.format}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    console.log(
      `[138] ${folders.length} matches:\n${[...counts]
        .sort()
        .map(([k, n]) => `  ${k} ×${n}`)
        .join('\n')}`,
    );
  });
});
