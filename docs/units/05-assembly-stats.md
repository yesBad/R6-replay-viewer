# Unit 05: assembly, stats and CLI (`assembly-stats`)

## What I built

### Round assembly (`packages/rec-parser/src/match/`)

- **`decoders.ts`**: `runDecoders(ps, ctx, opts, table?)` runs the 8 decoders in contract order. The context is extended between steps:
  - `possession.pawnToPlayer` goes into `ctx.pawnToPlayer`;
  - pawn presence spans go into `ctx.pawnToPlayer`;
  - `matchEvents.playerEntityToPlayer` goes into `ctx.playerEntityToPlayer`.

  Each decoder is isolated:
  - A throw, a non-object result or a field of the wrong type gives `diagnostics.decoders[name] = { ok: false, note: "<Error: msg> (<frame>)" }` and an empty result.
  - The context entity maps are rolled back to their state before the decoder ran.
  - Missing arrays are filled in, with a warning.
  - Disabled decoders are reported as `note: 'disabled'`.
- **`assemble.ts`**: `assembleRound(input)` is the pure join of decoder outputs into `RoundData`.
  - **Tracks:** exactly one `PlayerTrack` per player, in index order. Column lengths are made consistent (truncated, with a warning). Possession viewing, look angles and presence are merged in. A presence span is synthesised from `pawnToPlayer` when missing.
  - **Joins:**
    - weapons get their owner from the IK hand targets (`ik.held`);
    - shot and reload events get their player from the weapon owner;
    - health tracks are joined through pawn and player entity ids;
    - loadouts are joined through `playerId` or entity id.
  - **Events:**
    - Times must be finite; they are clamped to the round.
    - Player indices are validated. An event whose required index is invalid is dropped; an invalid optional index is removed.
    - One `kill` / `death` per victim, and exact duplicates are dropped.
    - A suicide (killer === victim) becomes an environment kill (no killer). `teamkill` is recomputed from the teams.
    - Events are sorted stably by `t`.
  - **Inference**, with the source recorded in `diagnostics.decoders.assembly.note`:
    - `attackerTeam`: matchEvents → spawn times (two teams, or one team's tracks; defenders exist from t≈0 and attackers appear at prep end) → header operator sides → plant / defuse player.
    - `phases`: matchEvents → phase events → clock → attacker spawn (for `actionStart`) / plant complete (for `plantAt`).
    - Round end: the winner comes from the header score delta, which is authoritative and overrides a disagreeing decoder (with a warning). Win reason order: defuse → detonate (plant and attackers win) → elimination (all of the losing team dead) → surrender message → time (defenders win with no plant, and the clock hits 0, or without a clock the action phase lasted 177–190 s) → `other` when a kill feed exists.
    - `phase` events are synthesised when the decoders give none. `mapKey` comes from `@r6/game-data`; `site` from matchEvents or the plant event.
- **`plain.ts`**: `plainify` makes the output structured-clone safe.
  - Typed-array views into the 30–90 MB frame stream are **compacted** into their own buffers.
  - Map, Set, Date, bigint, class instances and getters are converted; functions and cycles are dropped. Shared references stay shared.
  - `isPlainData` checks the result.
- **`outcome.ts`**: `matchOutcome(headers, recordingTeam)` and `decidedWinner(score, rpm, rpmOT)`.
- **`index.ts`**:
  - `parseRound`: header-only fast path when every decoder is disabled. When the frame stream can't be read it returns a header-only round with `container.ok = false`; only an unreadable KV header throws.
  - `parseRoundFromStream(ps, opts, decoders?)`: decoders are injectable.
  - `parseRoundCached(file, { cache })`.
  - `parseMatchFolder(folder, opts)`: sequential, cache-aware, with an `onRound` progress callback. It returns `{ summary, rounds, stats, outcome, timings }`. The summary result is corrected from `matchresult`, and missing round attacker teams are filled from the assembly.

### Stats (`packages/shared/src/stats/`)

`computeRoundStats` and `computeMatchStats` compute, purely from events:

- K/D/A, teamkills, headshots and HS rate;
- opening kill and death;
- trades within 5 s (`TRADE_WINDOW_S`), with traded deaths;
- KOST;
- plants and defuses.

The definitions are in the file header. Notes:

- Assists come from enemy `damage` / `dbno` on the victim by anyone other than the killer.
- KOST's **S** requires kill-feed data. A round with no kill or death events gives nobody S, so header-only rounds don't inflate KOST.
- At match level, KOST is the share of rounds played that meet KOST.

### Disk cache (`packages/rec-parser/src/serialize/`)

- **`codec.ts`**: a portable format `"R6RD" | u32 version | meta JSON | body JSON | 8-aligned typed-array blob`.
  - It replaces `node:v8`, whose bytes differ between Bun's JSC (the CLI) and Electron's V8.
  - Shared typed arrays are stored once and decode as one instance. NaN and ±Infinity are preserved.
  - `ROUND_CACHE_VERSION` is bumped **1 → 2**.
  - It checks the magic, the version and truncation, and has a fast meta-only read.
- **`cache.ts`**: `createRoundCache(dir, { parserId? })`, one file per `.rec`.
  - An entry is valid only when the version, the parser id and the source **size and mtime** all match. Stale or corrupt entries are deleted.
  - Writes are atomic (temp file + rename). It also provides `prune(maxBytes)` and `invalidate`.
  - Default parser id = `rec-parser/v2+<sha1 of the rec-parser and game-data sources>` (or of the bundle file when built), so any code change invalidates the cache.

### CLI (`packages/rec-parser/src/cli/`)

- `cli match <folder> [--json] [--names] [--cache <dir>] [--header-only]` prints:
  - the map, mode, playlist and version;
  - the final score, winner and result (with `matchresult`);
  - a per-round table: attackers, winner, reason, score, duration, action start, site, players, tracks, kills, events, parse time and failed decoders;
  - per-player match stats;
  - decoder timings.
- `cli export <round.rec | folder> [out.json] [--names] [--pretty] [--cache <dir>]` writes JSON:
  - typed arrays become arrays, with float32 values as the shortest round-tripping decimals;
  - a folder is streamed round by round.
- Names are replaced by `P<index>` unless `--names` is given. This covers players, the raw `playername` KV entries and any event or misc text, with one stable label per player across a match.

## Key findings and numbers (30 local matches, Y11S3)

- **`matchresult`** appears only in the final-round file and is from the **recording player's** point of view: `1` = loss, `2` = win, `7` = abandoned (0–0 single rounds, 9 players).
  - One match (`…24_21-34-14-8824`, 4–4) has no final file. It is reported as incomplete with no winner and result `unknown`. Under the scaffold logic it was reported as a `draw`.
  - Win target with `roundspermatch` 6 / overtime 3: 4 in regulation, 5 after 3–3.
- **Attackers:** with the stub decoders, the scaffold possession decoder maps only the **attacking** team's pawns (4–5 tracks per round).
  - Their first samples sit at 41.9–43.3 s (median; one round at 39.2 s), which gives `actionStart`.
  - The single-team spawn rule (`spawn1`) agrees with the header operator sides on every corpus round where those sides decide. It also fills Chalet R3, where the operator table can't decide.
  - Side pattern: T0 attacks rounds 1–3, T1 attacks rounds 4–6; overtime alternates.
- **Timing** (warm OS cache, Bun):
  - `parseRound` 100–400 ms per round: container about 82 ms, scaffold possession about 76 ms, scaffold pawns about 93 ms, assembly 1–2 ms.
  - Whole match: 1.3–2.6 s.
  - Cache hit: about 1–2 ms per round (8 rounds in 23 ms, against 2.57 s cold).
- **Export size:** about 0.4–0.8 MB per round with the scaffold decoders; 4.6 MB for the 8-round Villa folder.

## E2E evidence (`%TEMP%\r6-e2e\05\`)

- `match-<MatchId>.txt`: `cli match` output for all 6 corpus matches (including the Kafe edge case). Exit code 0 for each; wall times 2.36 / 1.26 / 1.39 / 1.31 / 1.82 / 0.15 s.
  - **Villa:** 5–3, winner T0, recording team T1, LOSS (mr 1).
  - **Clubhouse:** 4–1, winner T0, WIN (mr 2).
  - **Border:** 2–4, winner T1, WIN (mr 2).
  - **Oregon:** 4–1, winner T0, LOSS (mr 1).
  - **Chalet:** 4–2, winner T0, WIN (mr 2).
  - **Kafe:** 0–0, ABANDONED (mr 7).
  - Every round's winner equals the header score delta, and the scores progress consistently. This is asserted in `match/real.test.ts`.
- `round-<MatchId>-R01.json` for every corpus match, `round.json` (Villa R01), and `match-villa.json` (folder export, 8 rounds). All parse back as JSON, with 10 tracks and anonymised names.
- `R6_REAL=1 vitest run packages/rec-parser`: 54 tests pass. `parseMatchFolder` runs on all 6 corpus matches without throwing, and the cache round-trips (190 ms parse, 2 ms hit).

## Contract changes (additive only)

- `PlayerStats.teamkills?`, `PlayerStats.tradedDeaths?`, `RoundStats.attackerTeam?` and `RoundStats.site?`. These are added by **declaration merging** in `packages/shared/src/stats/index.ts`; no file under `contracts/` was edited.
- `diagnostics.decoders` gains the keys `container` and `assembly` (the field is a `Record<string, …>`).
- Owned API, additive:
  - `ParsedMatch` gains `stats?`, `outcome?` and `timings?`.
  - `parseMatchFolder` accepts `MatchParseOptions`, a superset of `ParseOptions`.
  - `encodeRound(round, meta?)` gains the optional `meta`.
  - New exports: `parseRoundCached`, `parseRoundFromStream`, `assembleRound`, `runDecoders`, `matchOutcome`, `createRoundCache`, `defaultParserId`, `readRoundCacheMeta`, `plainify` and `isPlainData`.
- `ROUND_CACHE_VERSION` 1 → 2 (format change; v1 files are rejected as stale).

## Integration needs

- **Coordinator (`packages/rec-parser/src/index.ts`, not owned):** add `export * from './match'` and `export * from './serialize'` so the new APIs are importable from `@r6/rec-parser`. Today only `parseRound`, `parseMatchFolder`, `ParsedMatch`, `encodeRound`, `decodeRound` and `ROUND_CACHE_VERSION` are re-exported.
- **Coordinator / unit 18 (`core/summary.ts` `summarizeMatch`, used by the library):** derive `result` with `matchOutcome` (mr 1/2/7; incomplete or abandoned = `unknown`, not `draw`). `parseMatchFolder` already does this.
- **Unit 18 parse worker:** optionally add `parseRoundCached(file, { cache: <userData>/cache/rounds })`.
- **Unit 01:**
  - Return `attackerTeam`, `phases`, `clock` and a `roundEnd` with `reason`, plus `startOperators`. The assembly de-duplicates kills per victim, but emitting each kill once is cleaner.
  - Please document whether `scoreboard` rows are per round or match-cumulative. Stats don't use them yet.
- **Unit 02:** set `ownerPlayerIndex`, or make the IK hand-target entity equal `WeaponTrack.entityId`; shots are joined through it.
- **Unit 03:** possession currently maps only one team's pawns. The assembly copes, but every player needs a track.
- **Unit 04:** set `HealthTrack.playerIndex`, or key the entries by pawn or player entity id so the join can work. Emit `damage` / `dbno` events with `by` so assists can be computed.
- **UI (units 21 and 23):** `summary.result` can be `unknown` (abandoned or incomplete). `RoundStats` now carries `attackerTeam` and `site`.

## Dependencies needed

None.

## Known gaps

- With decoders 01–04 still stubs, win reasons are mostly unknown. Only `time` (by duration) is inferred; K/D/A are 0 and KOST is 0 (no kill feed).
- The `time` rule without a clock is a heuristic: a 177–190 s action phase, defenders win, no plant event.
- Assists use only damage and DBNO events; the game's scoreboard assists are not used yet.
- The cache format assumes a little-endian host (x64 / arm64).
