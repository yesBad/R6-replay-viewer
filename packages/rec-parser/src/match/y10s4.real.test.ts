/**
 * Real replays of the Y10S4 layout (R6_REAL=1, the Y10S4 and Y11S1 matches in R6_REPLAY_DIR; skipped when
 * there are none): the full decoders with the Y10S4 profile (docs/research/rec-y10s4.md). Per round: the
 * Y10S4 profile, a position and view track for every header player, exact possession records, camera blocks
 * that parse (Y10S4: no warning; Y11S1: at least 90 %, one round measured 91.9 %), and the same kills
 * (killer → victim, headshot, time) and winner as the legacy reader. Prints counts only, never names.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { KillEvent, RoundData, RoundEndEvent } from '@r6/shared';
import { testEnv } from '@r6/shared/node';
import { describe, expect, it } from 'vitest';
import { inspectHeader } from '../core/container';
import { parseLegacyRound } from '../legacy';
import { parseRound } from './index';

const env = testEnv();
/** Matches checked per season (each round is decoded twice: full and legacy). */
const MAX_MATCHES = 3;

function head(file: string, n = 1 << 20): Uint8Array {
  const fd = fs.openSync(file, 'r');
  try {
    const b = new Uint8Array(n);
    return b.subarray(0, fs.readSync(fd, b, 0, n, 0));
  } finally {
    fs.closeSync(fd);
  }
}

const roundFiles = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.toLowerCase().endsWith('.rec'))
    .sort()
    .map((f) => path.join(dir, f));

const matchesOf = (season: string) =>
  env.realReplays
    ? fs
        .readdirSync(env.replayDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && d.name.startsWith('Match-'))
        .map((d) => path.join(env.replayDir, d.name))
        .filter((dir) => {
          const f = roundFiles(dir)[0];
          return !!f && inspectHeader(head(f)).version.startsWith(season);
        })
        .slice(0, MAX_MATCHES)
    : [];

/** Matches per season, with the lowest share of camera blocks a round may parse without failing. */
const seasons = [
  { season: 'Y10S4', minCamera: 98, matches: matchesOf('Y10S4') },
  { season: 'Y11S1', minCamera: 90, matches: matchesOf('Y11S1') },
];

const kills = (r: RoundData) =>
  r.events
    .filter((e): e is KillEvent => e.kind === 'kill')
    .map((e) => `${e.killer ?? '-'}>${e.victim}${e.headshot ? ' hs' : ''} @${e.t.toFixed(3)}`)
    .sort();
const winner = (r: RoundData) => r.events.find((e): e is RoundEndEvent => e.kind === 'roundEnd')?.winnerTeam;

for (const { season, minCamera, matches } of seasons)
  describe.skipIf(!matches.length)(`${season} replays: full decode with the Y10S4 profile`, () => {
    for (const dir of matches) {
      it(path.basename(dir), { timeout: 600_000 }, async () => {
        for (const file of roundFiles(dir)) {
          const name = path.basename(file);
          const bytes = new Uint8Array(fs.readFileSync(file));
          const r = await parseRound(bytes);
          expect(r.diagnostics, name).toMatchObject({ profile: 'Y10S4', format: 'full' });
          for (const [k, d] of Object.entries(r.diagnostics.decoders))
            expect(d.ok, `${name} ${k}: ${d.note}`).toBe(true);

          // positions and view for every header player
          expect(
            r.tracks.map((t) => t.playerIndex),
            name,
          ).toEqual(r.players.map((p) => p.index));
          for (const t of r.tracks) {
            expect(t.t.length, `${name} P${t.playerIndex} positions`).toBeGreaterThan(100);
            expect(t.view?.t.length ?? 0, `${name} P${t.playerIndex} view`).toBeGreaterThan(10);
            for (let i = 0; i < t.pos.length; i += 3) {
              expect(Math.abs(t.pos[i])).toBeLessThan(2000);
              expect(Math.abs(t.pos[i + 2])).toBeLessThan(500);
            }
          }
          const w = r.diagnostics.warnings;
          expect(
            w.filter((x) => /did not parse exactly|no position samples|fallback|pawn trailer/.test(x)),
            name,
          ).toEqual([]);
          for (const x of w) {
            const cam = /camera block parsed in ([\d.]+)%/.exec(x);
            if (cam) expect(Number(cam[1]), name).toBeGreaterThanOrEqual(minCamera);
          }

          // kill feed and winner parity with the legacy reader
          const lg = await parseLegacyRound(bytes);
          expect(kills(r), name).toEqual(kills(lg));
          expect(winner(r), name).toBe(winner(lg));
        }
      });
    }
  });
