/**
 * Real-data checks for the legacy parser (unit 79), gated:
 *  - R6_REAL=1 + the MatchReplay folder: `isLegacyFormat` claims the pre-Y11S3 rounds (Y9S3, Y10S4, Y11S1) and
 *    no Y11S3+ round; `formatSupport` still sends the seasons measured with an older full layout (Y9S3, Y10S4,
 *    Y11S1) to the full parser.
 *  - R6_REAL=1 + r6-dissect's test replays (R6_LEGACY_REPLAYS, default %TEMP%/r6-e2e/79/replays/valid, each
 *    `x.rec` next to r6-dissect's golden `x.rec.json`): players, kills, headshots and the winner match.
 *  - R6_REAL=1 + the MatchReplay folder, matches before Y9S4 (no `startingteamscore`; locally Y9S3, unit 142):
 *    the header scores chain (one point per round), every winner follows the chain and comes from the team
 *    score in the body, the library summary agrees, the scoreboard covers every player and its per-round
 *    kills / deaths follow the kill feed, plants and defuses name a player of the right side. With
 *    R6_DISSECT_OUT (a folder of the patched r6-dissect's `<round>.json`), its winners are counted too.
 * The replays are never committed (docs/units/79-rec-legacy.md says where to get them).
 */
import fs from 'node:fs';
import path from 'node:path';
import { operatorKeyFromName } from '@r6/game-data';
import type { KillEvent } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { readHeader } from '../core/container';
import { FULL_SINCE, formatSupport, layoutForSeason } from '../core/formatSupport';
import { summarizeMatch } from '../core/summary';
import { compareGameVersions, parseGameVersion } from '../core/version';
import { CODES } from './eras';
import { isLegacyFormat, parseLegacyRound, readLegacyHeader, scoreWinner } from './index';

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

describe.skipIf(!env.realReplays)('legacy: claims follow the season', () => {
  it('isLegacyFormat claims every pre-Y11S3 MatchReplay round and no Y11S3+ round', () => {
    expect(matchDirs.length).toBeGreaterThan(0);
    let rounds = 0;
    for (const dir of matchDirs) {
      for (const f of fs.readdirSync(dir).filter((x) => x.toLowerCase().endsWith('.rec'))) {
        const bytes = head(path.join(dir, f));
        const h = readHeader(bytes);
        const kv = new Map(h.kv);
        const version = kv.get('version') ?? '';
        const code = Number(kv.get('code'));
        const v = parseGameVersion(version);
        expect(v, `${f}: version`).toBeDefined();
        if (!v) continue;
        const current = compareGameVersions(v, FULL_SINCE) >= 0;
        const identity = { version, code, containerVersion: h.containerVersion };
        expect(isLegacyFormat(identity), `${f} (${v.id})`).toBe(!current);
        const lh = readLegacyHeader(bytes);
        expect(lh.form, f).toBe('chunked');
        expect(lh.era.legacy, `${f}: ${lh.era.reason}`).toBe(!current);
        // the dispatch: Y11S3+ and the seasons measured with an older full layout (Y9S3, Y10S4, Y11S1) are
        // full, the rest legacy
        const s = formatSupport(identity);
        const layout = layoutForSeason(v);
        if (current) expect(s.support, f).toBe('full');
        else if (layout) expect(s, f).toMatchObject({ id: layout.since.id, support: 'full' });
        else expect(s, f).toMatchObject({ id: `legacy:${v.id}`, support: 'legacy' });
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

/** Matches whose headers have no starting scores (before Y9S4) and that the legacy parser reads. */
const noStartMatches = matchDirs.filter((dir) => {
  const f = fs.readdirSync(dir).find((x) => x.toLowerCase().endsWith('.rec'));
  if (!f) return false;
  const h = readLegacyHeader(head(path.join(dir, f)));
  return h.era.legacy && h.era.code < CODES.Y9S4 && !h.kv.some(([k]) => k === 'startingteamscore0');
});

describe.skipIf(!noStartMatches.length)('legacy: outcome and scoreboard before Y9S4 (unit 142)', () => {
  const dissectOut = process.env.R6_DISSECT_OUT;
  it.each(noStartMatches.map((d) => [path.basename(d).slice(0, 25), d]))('%s', async (_name, dir) => {
    const files = fs
      .readdirSync(dir)
      .filter((x) => x.toLowerCase().endsWith('.rec'))
      .sort();
    const summary = await summarizeMatch(dir);
    let before: [number, number] = [0, 0];
    let feedKills = 0;
    let killsAgree = 0;
    let deathsAgree = 0;
    let dissectRight = 0;
    let dissectRounds = 0;
    const totals = new Map<string, { k: number; d: number }>();
    for (const [i, f] of files.entries()) {
      const r = await parseLegacyRound(new Uint8Array(fs.readFileSync(path.join(dir, f))), { file: f });
      const after = r.header.finalScores as [number, number];
      // the header score chain: one point per round, for one team
      const truth = scoreWinner(before, after);
      expect(truth, `${f}: ${before.join('-')} to ${after.join('-')}`).toBeDefined();
      before = after;
      const end = r.events.find((e) => e.kind === 'roundEnd') as { winnerTeam?: number } | undefined;
      expect(end?.winnerTeam, f).toBe(truth);
      expect(r.header.startingScores, f).toEqual([
        after[0] - (truth === 0 ? 1 : 0),
        after[1] - (truth === 1 ? 1 : 0),
      ]);
      expect(r.diagnostics.decoders.matchEvents.note, f).toMatch(/winner from the team score in the body/);
      expect(summary.rounds[i].winnerTeam, `${f}: library`).toBe(truth);

      // scoreboard: match totals for every player; per round, the rises follow the kill feed
      expect(r.scoreboard?.length, f).toBe(r.players.length);
      const fk = new Map<number, number>();
      const fd = new Map<number, number>();
      for (const e of r.events) {
        if (e.kind !== 'kill') continue;
        if (e.killer !== undefined && !e.teamkill) fk.set(e.killer, (fk.get(e.killer) ?? 0) + 1);
        fd.set(e.victim, (fd.get(e.victim) ?? 0) + 1);
      }
      for (const row of r.scoreboard ?? []) {
        const p = r.players[row.playerIndex];
        const key = p.profileId || p.name;
        const prev = totals.get(key) ?? { k: 0, d: 0 };
        if (row.kills - prev.k === (fk.get(row.playerIndex) ?? 0)) killsAgree++;
        if ((row.deaths ?? 0) - prev.d === (fd.get(row.playerIndex) ?? 0)) deathsAgree++;
        feedKills++;
        totals.set(key, { k: row.kills, d: row.deaths ?? 0 });
      }

      // plants by an attacker, defuses by a defender
      for (const e of r.events) {
        if ((e.kind !== 'plant' && e.kind !== 'defuse') || e.phase !== 'complete') continue;
        expect(e.player, `${f}: ${e.kind} player`).toBeDefined();
        const team = r.players[e.player as number].teamIndex;
        expect(team === r.attackerTeam, `${f}: ${e.kind} side`).toBe(e.kind === 'plant');
      }

      const dj = dissectOut && path.join(dissectOut, f.replace(/\.rec$/i, '.json'));
      if (dj && fs.existsSync(dj)) {
        const j = JSON.parse(fs.readFileSync(dj, 'utf8').replace(/:\s*(\d{16,})/g, ': "$1"')) as {
          teams: { won?: boolean }[];
        };
        dissectRounds++;
        if (j.teams.findIndex((t) => t.won) === truth) dissectRight++;
      }
    }
    expect(summary.finalScore).toEqual(before);
    // measured 203/209 kills and 206/209 deaths over the 21 Y9S3 rounds: the stats credit whoever downed
    // the victim, the feed whoever finished them (docs/units/142-legacy-accuracy.md)
    expect(killsAgree / feedKills).toBeGreaterThanOrEqual(0.9);
    expect(deathsAgree / feedKills).toBeGreaterThanOrEqual(0.9);
    if (dissectRounds)
      console.log(
        `${path.basename(dir).slice(0, 25)}: r6-dissect winners ${dissectRight}/${dissectRounds}, ours ${files.length}/${files.length}`,
      );
  });
});
