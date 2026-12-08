/**
 * Real-data checks for the legacy parser (unit 79), gated:
 *  - R6_REAL=1 + the MatchReplay folder: no current (Y11S3+) round is claimed by `isLegacyFormat`.
 *  - R6_REAL=1 + r6-dissect's test replays (R6_LEGACY_REPLAYS, default %TEMP%/r6-e2e/79/replays/valid, each
 *    `x.rec` next to r6-dissect's golden `x.rec.json`): players, kills, headshots and the winner match.
 * The replays are never committed (docs/units/79-rec-legacy.md says where to get them).
 */
import fs from 'node:fs';
import path from 'node:path';
import { operatorKeyFromName } from '@r6/game-data';
import type { KillEvent } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { readHeader } from '../core/container';
import { isLegacyFormat, parseLegacyRound, readLegacyHeader } from './index';

const env = testEnv();

function head(file: string, n = 1 << 20): Uint8Array {
  const fd = fs.openSync(file, 'r');
  try {
    const b = new Uint8Array(n);
    const got = fs.readSync(fd, b, 0, n, 0);
    return b.subarray(0, got);
  } finally {
    fs.closeSync(fd);
  }
}

const matchDirs = env.realReplays
  ? fs
      .readdirSync(env.replayDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('Match-'))
      .map((d) => path.join(env.replayDir, d.name))
  : [];

describe.skipIf(!env.realReplays)('legacy: current replays are not claimed', () => {
  it('isLegacyFormat is false for every MatchReplay round header', () => {
    expect(matchDirs.length).toBeGreaterThan(0);
    let rounds = 0;
    for (const dir of matchDirs) {
      for (const f of fs.readdirSync(dir).filter((x) => x.toLowerCase().endsWith('.rec'))) {
        const bytes = head(path.join(dir, f));
        const h = readHeader(bytes);
        const kv = new Map(h.kv);
        const code = Number(kv.get('code'));
        expect(
          isLegacyFormat({ version: kv.get('version') ?? '', code, containerVersion: h.containerVersion }),
          f,
        ).toBe(false);
        const lh = readLegacyHeader(bytes);
        expect(lh.form, f).toBe('chunked');
        expect(lh.era.legacy, `${f}: ${lh.era.reason}`).toBe(false);
        rounds++;
      }
    }
    expect(rounds).toBeGreaterThanOrEqual(matchDirs.length);
  });
});

const goldenDir =
  process.env.R6_LEGACY_REPLAYS ||
  path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'r6-e2e', '79', 'replays', 'valid');
const goldenFiles: string[] = [];
if (process.env.R6_REAL === '1' && fs.existsSync(goldenDir)) {
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.rec') && fs.existsSync(`${p}.json`)) goldenFiles.push(p);
    }
  };
  walk(goldenDir);
}

interface Golden {
  header: {
    players: { username: string; teamIndex: number; operator: { name: string } }[];
    teams: { won: boolean }[];
  };
  matchFeedback: { type: { name: string }; username: string; target: string; headshot?: boolean }[];
}

describe.skipIf(!goldenFiles.length)('legacy: r6-dissect golden output', () => {
  it.each(goldenFiles.map((f) => [path.relative(goldenDir, f), f]))('%s', async (_name, file) => {
    const r = await parseLegacyRound(new Uint8Array(fs.readFileSync(file)), { file });
    // 64-bit ids in the golden JSON lose precision as numbers: keep them as strings
    const g = JSON.parse(
      fs.readFileSync(`${file}.json`, 'utf8').replace(/:\s*(\d{16,})/g, ': "$1"'),
    ) as Golden;
    const players = (rr: typeof r) =>
      rr.players.map((p) => `${p.name}:${p.teamIndex}:${p.operator.key}`).sort();
    expect(players(r)).toEqual(
      g.header.players
        .map((p) => `${p.username}:${p.teamIndex}:${operatorKeyFromName(p.operator.name)}`)
        .sort(),
    );
    const name = (i?: number) => (i === undefined ? '' : r.players[i]?.name);
    const mine = r.events
      .filter((e): e is KillEvent => e.kind === 'kill')
      .map((k) => `${name(k.killer)}>${name(k.victim)}${k.headshot ? ' hs' : ''}`)
      .sort();
    const gold = g.matchFeedback
      .filter((u) => u.type.name === 'Kill')
      .map((u) => `${u.username}>${u.target}${u.headshot ? ' hs' : ''}`)
      .sort();
    expect(mine).toEqual(gold);
    const end = r.events.find((e) => e.kind === 'roundEnd') as { winnerTeam?: number } | undefined;
    expect(end?.winnerTeam).toBe(g.header.teams.findIndex((t) => t.won));
  });
});
