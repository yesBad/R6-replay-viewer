# 01 — Match events (`match-events`)

Branch `worktree-agent-a14447d9835cf13ef`. Owner of `packages/rec-parser/src/channels/properties/`.

## What was built

`decodeMatchEvents(ps, ctx): MatchEventsResult` decodes the property tree (`0BDD8FA9`) into:

- **Kill feed** (`kill` events): killer, victim, headshot, teamkill, `weaponHash` (decimal string of `65DD6CF8`), `weaponName` when `weaponByHash` knows it. Deduplicated and authoritative for deaths (one death per victim per round). Suicides have `killer: undefined`.
- **Operators**: `startOperators[playerIndex]` (round-start operator id + header info for the final operator) and `operatorSwap` events for prep swaps.
- **Clock**: `ClockTrack` from the ms field `18 37 46 6C 04` (falls back to whole seconds), phase 0 prep / 1 action / 2 post-plant, collinear samples dropped.
- **Phases**: `prepStart`, `actionStart`, `plantAt`, `end` plus `phase` events (`prep`, `action`, `postPlant`, `end`).
- **Bomb**: `plant` / `defuse` events with `start` / `complete` / `cancel` and the player; `detonate`; `site` (the round's objective, e.g. `2F Aviator Room / 2F Games Room`).
- **Round end**: `roundEnd` with `winnerTeam` (header scores, cross-checked with the team score rise) and `reason` (`defuse` > `detonate` > `time` > `elimination`).
- **Scoreboard** rows (`score`, `kills`, `assists`) and **messages** (feedback texts such as "P5 has found the bombs"; real names are replaced by `ctx.players[i].name`, so the CLI output is anonymised).
- `attackerTeam` (from defuser carrier / planter / defuser votes) and `playerEntityToPlayer` (property-tree player entity → player index).

Files:

| file                      | role                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------ |
| `index.ts`                | `decodeMatchEvents`, `decodeMatchEventsFrom(PropertySource)` (lets tests feed synthetic records) |
| `walk.ts`                 | section-aware record walk on top of core `tokenize`; re-derives the current entity               |
| `collect.ts`              | one pass over static + records → raw facts keyed by property hash                                |
| `resolve.ts`              | entities → player indices; kill-feed resolution; clock, phases, bomb, site, scoreboard, winner   |
| `hashes.ts`               | the property / link / class hashes below                                                         |
| `properties.test.ts`      | 27 synthetic token-stream tests                                                                  |
| `properties.real.test.ts` | `R6_REAL=1` checks on every corpus round (counts only)                                           |

The marker hashes are those r6-dissect (MIT, © 2022 Benjamin Ryan) documents; the decoding is an independent reimplementation (attribution in `index.ts`).

## Key findings

### Record layout and entity attribution

- A record (and the static snapshot) is `u8 0x04`, then **several token sections** `{u32 n, n bytes}`; `n = 0` is an empty section and the zero padding parses as empty sections. Section 0 = game state (root block `09E48417`), section 1 = kill feed and feedback messages (block `79366538`), section 3 = HUD counters (block `1A2BABC1`). Core `tokenizeRecord` reads section 0 only, so the kill feed is invisible to it.
- `0x18` block, `0x23` entity property **and `0x1b` link** set the current entity (a link makes its parent current). Core `tokenize` does not move the current entity on a link, so the walker re-derives it. Without this, the operator id and the name land on the stats entity.

### Hashes (Y11S3)

| entity (class)        | property                                          | meaning                                                                |
| --------------------- | ------------------------------------------------- | ---------------------------------------------------------------------- |
| player (`97E85927`)   | `C845D4EE` / `D09B508A` / `DC9B9407`              | header `playerid` (u64) / profile UUID / name                          |
|                       | `E40B26A9`                                        | operator id (u64). Static = round-start operator, later values = swaps |
|                       | `50161C95`                                        | team entity ref                                                        |
|                       | link `389B21EB` / `CA8DC027`                      | → stats entity (`A191A518`) / → defuser entity (`F36B21B2`)            |
| stats                 | `9DB1D21C` / `725D9CCD` / `9E7F734D` / `804FDAEC` | kills / deaths / assists / score (i32, **match totals**)               |
| team (`12C6B1D2`)     | aref `302C7AA8[i]`                                | player entities                                                        |
|                       | `804FDAEC`                                        | team score (rises at the round end)                                    |
|                       | link `895EF590`                                   | → the team's site entity                                               |
|                       | `F9FADCDD`                                        | round-result code (4, 5, 7, −1 seen; not decoded)                      |
| clock (`210073FA`)    | `C9EF071F` / `6C463718`                           | seconds / ms remaining                                                 |
|                       | `D34F09BB`                                        | round state: 3 = not running / ended, 0 = running, 1 = ≤ 10 s left     |
|                       | `CF8FF835`                                        | "red clock" (last 10 s **and** post-plant). **Not** a planted flag     |
| feed row (`47699D2B`) | `8BE53459`                                        | type: 0 = kill / notice, 1 = template, 2 = feedback text               |
|                       | `BA3C13D9` / `700F19AC`                           | killer / victim name (`""` when hidden)                                |
|                       | `37BF3E90` / `4EA45BC3` / `65DD6CF8`              | kind (1 = kill, 2 = phase notice) / headshot / weapon uid              |
|                       | `790009E3`                                        | u64 loc id + `[0]` literal text                                        |
| defuser (`F36B21B2`)  | `E9068CE5`                                        | 0 = planting, 1 = disabling, 2 = idle                                  |
|                       | `D958C8A9` / `55F8688D`                           | countdown string `"7.000"` → `"0.000"` / carries the defuser           |
| site (`426A31A4`)     | `CA9998AF`                                        | objective site pair `A<br/>B` (`""`, `RANDOM` before / without a pick) |
|                       | `F62AA42C`                                        | 1 = the current defenders' pick, 2 = the other team's stale pick       |

### Behaviour

- **Kill feed.** Each row is a new entity, re-sent whenever the feed array changes; rows are deduplicated by entity + killer + victim, then one death per victim. Some matches hide names (`""`). The scoreboard `kills` / `deaths` counters rise in the same record or the next (≤ 0.035 s), so hidden names are recovered from those rises. Named participants claim their rises first.
- **Reconnects** create a new stats entity whose counters go 0 → restored value within ~0.2 s; rises within 1 s of a stats entity appearing are ignored. Bulk stat re-sends also happen during prep.
- **Elimination** ends a round while the last enemy is only downed, so the kill count can be below the team size.
- **Clock.** Prep ms counts 45000 → 0, then jumps to ~180000 at action start; a completed plant resets it to 45 s. The clock is **zeroed** at round end, so a run-out (time / detonation) only counts when the sample before the zero is ≤ 1.5 s.
- **Plant / defuse** take 7 s. The record that ends an action writes the time left (`0.00x` on completion, e.g. `4.286` on a cancel). A plant can keep running after the round ended (Villa R08: start 181.5 s, round end 187.75 s, timer ran out at 188.6 s): countdowns after the round end do not count, so this is a cancel at the round end.
- **Site.** Each team has a site entity holding its latest pick, so after the side swap the attackers' entity still shows their old pick (Villa R04: stale `B Art Storage`, active `2F Aviator Room`). `F62AA42C = 1` marks the active one. Which of the pair's two bombs was planted is not in these fields.
- **Scoreboard rows are match totals as of the round end**, not per round. Per-round values are the counter rises within the round.
- **Operators.** Ids match header `rolename`, e.g. THERMITE `92270642760`, MUTE `92270642318`, NOMAD `161289666248`, KAID `161289666230`, SOLID SNAKE `444310693746`. `174977508808` is **GRIDLOCK** (header `rolename` GRIDLOCK whenever it is the final id) but is missing from the game-data id table, so swaps from it carry only the id. All 191 swaps over the 171 local rounds happen in prep.

## Numbers

Every corpus round (`R6_REAL=1 bun x vitest run --project rec-parser packages/rec-parser/src/channels/properties/`):

| match                  | rounds | kills (= scoreboard deaths rises) | winner = header             | plants / defuses complete | swaps | messages | site             |
| ---------------------- | ------ | --------------------------------- | --------------------------- | ------------------------- | ----- | -------- | ---------------- |
| villa                  | 8      | 53                                | 8 / 8                       | 0 / 0                     | 6     | 4        | 8                |
| clubhouse              | 5      | 35                                | 5 / 5                       | 1 / 0                     | 5     | 2        | 4 (one `RANDOM`) |
| border                 | 6      | 45                                | 6 / 6                       | 1 / 1                     | 10    | 2        | 6                |
| oregon                 | 5      | 34                                | 5 / 5                       | 1 / 0                     | 4     | 3        | 5                |
| chalet                 | 6      | 47                                | 6 / 6                       | 1 / 0                     | 9     | 2        | 6                |
| kafe (edge, abandoned) | 1      | 0                                 | no winner in header or tree | 0 / 0                     | 0     | 0        | 1                |

On every round: kills = scoreboard deaths rises; credited kills (killer known, not a team kill) = scoreboard kills rises; every killer and victim resolves to a player index; `attackerTeam` = header operator sides where both are known; a completed defuse always has a completed plant and the defenders win; all 10 start operators are known; phases are ordered and the clock is monotonic. No decoder warnings.

All 171 local rounds (scratch validation, same checks): 0 inconsistencies. The one match that hides names (6 rounds) recovers 11 hidden names from the counters, the only warnings emitted.

Round reasons in the corpus: 28 elimination, 1 defuse (border R05), 1 time (chalet R05: a plant was started and cancelled in the last seconds), 1 none (kafe). No detonation in the corpus; two local non-corpus rounds decode one (at 231 s and 221 s, reason `detonate`).

## E2E evidence

`bun run --cwd packages/rec-parser cli dump --decoder matchEvents --json "<round .rec>"` on all 31 corpus rounds, outputs in `%TEMP%\r6-e2e\01\<map>-RNN.json`. Every dump was checked: no header player name appears in any of them.

| map       | round   | header score | winner / reason          | att (decoded / header)   | kills      | bomb                                          |
| --------- | ------- | ------------ | ------------------------ | ------------------------ | ---------- | --------------------------------------------- |
| villa     | R01–R03 | 0-0 → 0-3    | 1 / elimination ×3       | 0 / 0                    | 5, 8, 5    | —                                             |
| villa     | R04–R07 | 0-3 → 4-3    | 0 / elimination ×4       | 1 / 1                    | 7, 7, 8, 7 | —                                             |
| villa     | R08     | 4-3 → 5-3    | 0 / elimination          | 0 / 0                    | 6          | plant start, cancel                           |
| clubhouse | R01–R03 | 0-0 → 3-0    | 0 / elimination ×3       | 0 / 0                    | 7, 8, 5    | —                                             |
| clubhouse | R04     | 3-0 → 3-1    | 1 / elimination          | 1 / 1                    | 7          | plant start, complete                         |
| clubhouse | R05     | 3-1 → 4-1    | 0 / elimination          | 1 / 1                    | 8          | —                                             |
| border    | R01–R04 | 0-0 → 1-3    | 1, 0, 1, 1 / elimination | 0, 0, 0, 1               | 9, 6, 5, 8 | —                                             |
| border    | R05     | 1-3 → 2-3    | 0 / defuse               | 1 / 1                    | 8          | plant start, complete; defuse start, complete |
| border    | R06     | 2-3 → 2-4    | 1 / elimination          | 1 / 1                    | 9          | —                                             |
| oregon    | R01     | 0-0 → 1-0    | 0 / elimination          | 0 / 0                    | 7          | —                                             |
| oregon    | R02     | 1-0 → 2-0    | 0 / elimination          | 0 / 0                    | 6          | plant start, cancel                           |
| oregon    | R03     | 2-0 → 3-0    | 0 / elimination          | 0 / 0                    | 7          | plant start, complete                         |
| oregon    | R04     | 3-0 → 3-1    | 1 / elimination          | 1 / 1                    | 8          | plant start, cancel                           |
| oregon    | R05     | 3-1 → 4-1    | 0 / elimination          | 1 / 1                    | 6          | —                                             |
| chalet    | R01–R02 | 0-0 → 0-2    | 1 / elimination ×2       | 0 / 0                    | 8, 8       | —                                             |
| chalet    | R03     | 0-2 → 1-2    | 0 / elimination          | 0 / (header sides mixed) | 8          | plant start, complete                         |
| chalet    | R04     | 1-2 → 2-2    | 0 / elimination          | 1 / 1                    | 7          | —                                             |
| chalet    | R05     | 2-2 → 3-2    | 0 / time                 | 1 / 1                    | 8          | plant start, cancel                           |
| chalet    | R06     | 3-2 → 4-2    | 0 / elimination          | 1 / 1                    | 8          | —                                             |
| kafe      | R01     | 0-0 → 0-0    | none                     | 0 / 0                    | 0          | —                                             |

31 / 31 winners agree with the header team scores, 214 kills in total, 12–20 ms per round. The CLI's only warning comes from the scaffold possession decoder that runs before this one. Without `--json` the CLI prints arrays cut to 12 items (`brief()`), so verification must use `--json`.

## Contract changes

None. `contracts.ts` and `packages/shared/src/contracts/**` are untouched.

## Integration needs

- **Core (`core/propertyTree.ts`)**: `tokenizeRecord` reads section 0 only, and `tokenize` keeps the previous entity current after a `0x1b` link. Both are handled locally in `walk.ts`; `recordSections` / `walkRecord` are exported from `channels/properties` for any other property-tree decoder. Unit 02 found the same attribution rule.
- **Unit 05 (assembly)**: phase and round-end events, `phases`, `clock`, `attackerTeam`, `startOperators`, `site` and `scoreboard` come from here, so do not emit them a second time. Scoreboard rows are match totals. `attackerTeam` is undefined when nobody touched the defuser; `match/index.ts` already falls back to `attackerTeamOf(players)`. `PlantEvent.pos` is not set: fill it from the planter's track at the plant time if wanted. `site` is the objective pair, not the bomb that was planted.
- **Unit 02 (weapons)**: `KillEvent.weaponHash` is the decimal item-definition uid (`65DD6CF8`), the same value as `WeaponTrack.weaponHash`.
- **Unit 06 (game data)**: `weaponName` is filled from `weaponByHash` when it knows the hash, otherwise left empty. Weapon hashes seen in the feed include `1366019628` and `161289761794`. Please add operator id `174977508808` = GRIDLOCK (`resolveOperator` does not know it; `heroName` `161356251753`, `roleImage` `183220539159` from the header).
- `playerEntityToPlayer` holds player entities only, as the contract says. The decoder also resolves their child entities (stats via `389B21EB`, defuser via `CA8DC027`, other direct links and decls); these can be exposed through a new optional field if a later decoder needs them.

## Dependencies needed

None.

## Known gaps

- Which bomb of the site pair was planted is not decoded (no position on the plant event).
- Downs and revives are not produced; the property-tree feed only carries kills. Kills recovered from the scoreboard without a feed row (none in the corpus) have no weapon or headshot.
- Assists are only in the scoreboard rows, not attached to kill events.
- `F9FADCDD` (team round-result code) is not decoded; the reason is derived, so there is no surrender or forfeit reason (the abandoned kafe round has no winner or reason).
- Localised notices (feed type 0 kind 2, type 1 templates) are skipped; only literal feedback texts become messages.
- If two hidden-name kills land in the same record, they are paired with the counter rises by nearest time, so the two killers could be swapped.
- Detonation is verified on two local non-corpus rounds only.
