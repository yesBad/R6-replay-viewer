/**
 * Real Y9S3 replays (R6_REAL=1, the Y9S3 matches in R6_REPLAY_DIR; skipped when there are none): the full
 * decoders with the Y9S3 profile (docs/units/137-y9s3-full.md). The Y9S3 header lists one team; the profile
 * adds the players the legacy reader finds in the body. Per round: the Y9S3 profile, every decoder `ok`, as
 * many players as the legacy reader, a position and view track for every player with a player id (one body
 * player of the corpus has a profile id the property tree does not know, so no id and no track: at most one
 * per round), camera blocks that parse in at least 80 % of updates, and the same kills (killer → victim by
 * profile id, headshot, time) and winner as the legacy reader. Prints counts only, never names.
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
/** Matches checked (each round is decoded twice: full and legacy). */
const MAX_MATCHES = 4;
/** Lowest share of camera blocks a round may parse (the 21 corpus rounds: 81.8–94.9 %). */
const MIN_CAMERA = 80;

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

const matches = env.realReplays
  ? fs
      .readdirSync(env.replayDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('Match-'))
      .map((d) => path.join(env.replayDir, d.name))
      .filter((dir) => {
        const f = roundFiles(dir)[0];
        return !!f && inspectHeader(head(f)).version.startsWith('Y9S3');
      })
      .slice(0, MAX_MATCHES)
  : [];

/** Kills keyed by profile id (the legacy reader's body players carry placeholder player ids). */
const kills = (r: RoundData) => {
  const who = (i: number | undefined) =>
    i === undefined ? '-' : r.players[i]?.profileId.toLowerCase() || `#${i}`;
  return r.events
    .filter((e): e is KillEvent => e.kind === 'kill')
    .map((e) => `${who(e.killer)}>${who(e.victim)}${e.headshot ? ' hs' : ''} @${e.t.toFixed(3)}`)
    .sort();
};
const winner = (r: RoundData) => r.events.find((e): e is RoundEndEvent => e.kind === 'roundEnd')?.winnerTeam;

describe.skipIf(!matches.length)(
  'Y9S3 replays: full decode with the Y9S3 profile and the body players',
  () => {
    for (const dir of matches) {
      it(path.basename(dir), { timeout: 600_000 }, async () => {
        for (const file of roundFiles(dir)) {
          const name = path.basename(file);
          const bytes = new Uint8Array(fs.readFileSync(file));
          const r = await parseRound(bytes);
          expect(r.diagnostics, name).toMatchObject({ profile: 'Y9S3', format: 'full' });
          for (const [k, d] of Object.entries(r.diagnostics.decoders))
            expect(d.ok, `${name} ${k}: ${d.note}`).toBe(true);
          const lg = await parseLegacyRound(bytes);

          // every body player, header players first (their indices unchanged)
          expect(r.players.length, name).toBe(lg.players.length);
          expect(r.players.length, name).toBeGreaterThan(5);
          const headerCount = r.header.raw.filter(([k]) => k === 'playerid').length;
          expect(r.players.slice(0, headerCount).map((p) => p.playerId)).toEqual(
            r.header.raw.filter(([k]) => k === 'playerid').map(([, v]) => v),
          );
          expect(new Set(r.players.map((p) => p.teamIndex)).size, name).toBe(2);

          // positions and view for every player with a player id
          expect(
            r.tracks.map((t) => t.playerIndex),
            name,
          ).toEqual(r.players.map((p) => p.index));
          const noId = r.players.filter((p) => p.playerId === '0');
          expect(noId.length, `${name}: players without an id`).toBeLessThanOrEqual(1);
          for (const t of r.tracks) {
            if (r.players[t.playerIndex].playerId === '0') continue;
            expect(t.t.length, `${name} P${t.playerIndex} positions`).toBeGreaterThan(100);
            expect(t.view?.t.length ?? 0, `${name} P${t.playerIndex} view`).toBeGreaterThan(10);
            for (let i = 0; i < t.pos.length; i += 3) {
              expect(Math.abs(t.pos[i])).toBeLessThan(2000);
              expect(Math.abs(t.pos[i + 2])).toBeLessThan(500);
            }
          }
          const w = r.diagnostics.warnings;
          expect(
            w.filter((x) => /did not parse exactly|fallback|did not read/.test(x)),
            name,
          ).toEqual([]);
          for (const x of w) {
            const cam = /camera block parsed in ([\d.]+)%/.exec(x);
            if (cam) expect(Number(cam[1]), name).toBeGreaterThanOrEqual(MIN_CAMERA);
            const none = /no position samples for player\(s\) ([\d, ]+)/.exec(x);
            if (none) expect(none[1].split(', ').map(Number), name).toEqual(noId.map((p) => p.index));
          }

          // kill feed and winner parity with the legacy reader
          expect(kills(r), name).toEqual(kills(lg));
          expect(winner(r), name).toBe(winner(lg));
        }
      });
    }
  },
);
