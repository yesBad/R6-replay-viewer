# Unit 02: Weapons & ammo (`weapons`)

Owned: `packages/rec-parser/src/channels/weapons/**`. Entry point: `decodeWeapons(ps, ctx): WeaponsResult` (signature unchanged).

## What I built

| File                   | Role                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `graph.ts`             | Walks the `0BDD8FA9` static snapshot and every record with a **cursor model** (below). Collects references (parent ↔ child edges with times), ammo fields per record, slot/held-slot ints, and player/item u64 ids. Truncated trailing tokens of bad records are dropped (`safeTokens`). Out-of-range ammo values (−1 sentinels) are ignored.             |
| `ammo.ts`              | `deriveAmmo(steps)`: the magazine/reserve/total state machine. Produces shots (one per record, `count` > 1 for multi-round records, plus an `interval`), reloads (tactical `start`, shell-by-shell chains merged with `end`), and per-weapon cadence.                                                                                                     |
| `switches.ts`          | `deriveSwitches(held, itemAt, changeTimes)`: emits an event whenever the **item in hand** changes, either a new held slot or the held slot's item being re-created.                                                                                                                                                                                       |
| `index.ts`             | Resolves owners: ammo → slot → inventory → player entity → `PLAYER_ID` → header playerid. Resolves weapon hash and slot, then builds `WeaponTrack`s and `shot` / `reload` / `weaponSwitch` events (time-sorted, float32 times). Also returns `stats` and the learned `playerEntityToPlayer`.                                                              |
| `hashes.ts`            | Property hashes and slot table.                                                                                                                                                                                                                                                                                                                           |
| `types.ts`             | Additive interface augmentation (see Contract changes).                                                                                                                                                                                                                                                                                                   |
| `weapons.test.ts`      | 22 synthetic tests. A token encoder builds the snapshot and records; a duck-typed PacketStream runs them. Covers decrements, multi-round records, tactical and empty reloads, refill + shot, mag-out + shot, shell chains, resupply, split records, switches, re-created weapons, a shared launcher pool, sentinels, truncated records and garbage input. |
| `weapons.real.test.ts` | `R6_REAL=1`: all 31 corpus rounds plus the research round.                                                                                                                                                                                                                                                                                                |

Decode time is 4–14 ms per round, after the PacketStream is open.

## Key findings (corrections to rec-format.md §4 / §4.2)

1. **`0x29C80A40` is the TOTAL (magazine + reserve), not the reserve.**
   - `0x3E6D5B6D` ("loaded ammo") is the real reserve, and `0x0A44F556` is the magazine capacity without the chambered round.
   - T = M + L holds on every sample of the corpus.
2. **A shot is a drop of the total, not a magazine decrement.**
   - A tactical reload has two records. First the magazine is pulled: `M 10→1, L +9, T =`, with the chamber round staying. Then it is refilled: `M 1→16, L −15, T =`.
   - Counting magazine decrements overcounts by about 2×. For example, Villa R01 has 1219 decrements but 507 gun rounds.
   - Over 6400 shot records, the observed transitions are shot / mag-out / refill / refill+shot, with 0 unexplained steps.
3. **Cursor model** of the token stream. The tokenizer's `ent` is right only for 0x18 and 0x23.

   | Token                            | Effect                                                          |
   | -------------------------------- | --------------------------------------------------------------- |
   | `0x1b [owner][hash][child][cls]` | sets `owner.hash = child` and **moves the cursor to the owner** |
   | `0x1a [hash][child][cls]`        | sets `cursor.hash = child`; the cursor does not move            |
   | `0x1e`                           | same as `0x1a`, for an array element                            |

   Evidence: the props that follow `link slot -0x29AA7AA5-> instance` belong to the slot, because they are re-sent later with an explicit 0x23 on the slot.
4. **Object graph**:
   - `player entity (0xC845D4EE playerid) -0x39E5D1E8-> inventory`
   - `inventory -<slot hash>-> slot`. Slot hashes: `0xBCACE5ED` = 1 drone, `0x2BA12793` = 2 primary, `0x83409903` = 3 secondary, `0xC7A0D64C` = 4 gadget, `0xF7B590D8` = 5 second gadget. The slot also stores its index in `0x2477AC66`.
   - `slot -0xD67FD11E-> ammo` (main pool) and `slot -0x7B6E4C2F-> ammo` (alt pool).
   - `slot -0x16579CD1-> holder -0x29AA7AA5-> item definition`, where the definition's `0x88BE9E0E` u64 is the weapon uid.
   - `slot -0x29AA7AA5-> item instance` (class `0x85CC855F`).
   - The research's "player→inventory `0xBCACE5ED`" is really the drone slot, and `0x29AA7AA5` is a generic "value" reference.
5. **Weapon hash = item definition uid = kill-feed weapon hash `0x65DD6CF8`.**
   - Of 234 gun kills on the corpus, 224 had a shot from the same `weaponHash` in the 4 s before the kill.
   - The remaining 4 % are most likely DBNO finishes long after the shots.
6. **Inventory `0xEB28D56F` = held slot**, including gadgets; 0 means a transition such as reinforcing, vaulting or a swap. `0x2477AC66` on the inventory is the equipped gun slot (0 while a gadget is held).
   - **11 024 of 11 025** corpus shots come from the item of the latest `weaponSwitch.to`.
7. **Timing**:
   - Property records arrive at about 28.6 Hz (gap p50 35 ms).
   - The `0x6C463718` ms countdown in each record equals the record time to ±0.5 ms (`t + ms/1000` is constant), so the record time already is the ms timing.
   - About 15 % of shot events are multi-round (count 2, sometimes 3). Measured cadence matches the weapons: 986 rpm F2-class, 1087 rpm 40-round SMG, 398 rpm DMRs.
8. **Weapons are re-created** (new ammo objects) at t ≈ 0.03 s for everyone, at ≈ 42.2 s for attackers (spawn), and on later inventory re-sends. Each instance gets its own track. A switch is emitted when the held weapon is re-created.
9. **Gadget-slot pools also have magazines**: Maverick's torch fuel (cap 160), Buck's Skeleton Key, launchers, Doc's stim pistol and others.
   - These are tracked as WeaponTracks (slot 4/5, `stats.gadgetRounds`) but are **not** emitted as `shot` / `reload` events, so the torch does not trigger about 1000 gunshots.
   - One ammo object can hang off both a gadget's main pool and a gun's alt pool (under-barrel launchers); the main reference decides.
10. **Property-tree ids are not referenced in the entity channel.** The IK hand targets use a different id space, so `weaponSwitch.to` is a property-tree id, not an IK held entity.
11. **The "628 shots" round is Chalet**, `Match-2026-11-25_20-06-26-22976-R04`, as rec-format.md says. It is not Villa R04 as `test-corpus.json` notes. Results:
    - Chalet R04: **664** gun rounds (+5.7 %).
    - Villa R04 (`Match-2026-11-26_21-21-48-3440-R04`): **381** gun rounds.
    - The researcher's 628 most likely came from a slightly different counting rule. The invariant checks below are what hold exactly.

## E2E evidence

- Recipe: `bun run --cwd packages/rec-parser cli dump --decoder weapons "<round>.rec"` was run on the last round of each corpus match and the edge case. Outputs are in `%TEMP%\r6-e2e\02\cli-<match>.txt`; the `stats` block holds shots and reloads per player.
- Full per-round summary over all 39 rounds of the corpus plus the research match: `%TEMP%\r6-e2e\02\summary.txt`. On every round there were **0 unattributed shots, 0 inconsistent steps, 0 magazine violations, 0 over-magazine bursts and no warnings**.
- Weapon hash table (game data only): `%TEMP%\r6-e2e\02\weapon-hashes.md`, also in the appendix below.
- `R6_REAL=1 bunx vitest run packages/rec-parser/src/channels/weapons` passes (2 real tests).

| Match (map)                            | Rounds | Gun rounds | Shot events (multi) | Reloads | Switches | Gun kills with a matching shot |
| -------------------------------------- | -----: | ---------: | ------------------: | ------: | -------: | -----------------------------: |
| 2026-11-26_21-21-48 (Villa)            |      8 |       3885 |          3352 (527) |     339 |      832 |                          55/60 |
| 2026-11-26_20-57-31 (Clubhouse)        |      5 |       1766 |          1511 (255) |     134 |      454 |                          35/39 |
| 2026-11-24_19-09-07 (Border)           |      6 |       2551 |          2205 (346) |     212 |      475 |                          49/49 |
| 2026-11-26_19-44-10 (Oregon)           |      5 |       1501 |          1319 (182) |     130 |      439 |                          34/35 |
| 2026-11-25_21-44-36 (Chalet)           |      6 |       2974 |          2515 (459) |     212 |      552 |                          51/51 |
| 2026-11-26_19-40-42 (Kafe, 1 round)    |      1 |        137 |            123 (14) |      17 |       34 |                            0/0 |
| 2026-11-25_20-06-26 (Chalet, research) |      8 |       3334 |          2823 (511) |     238 |      659 |                          53/55 |

Per-player shots and reloads in Villa R04 (player index 0–9): shots `48,44,5,66,39,18,75,10,17,59`, reloads `6,4,4,7,3,1,4,1,0,4`.

Invariants checked on every corpus round (`weapons.real.test.ts`):

- every shot has a player
- rounds fired between reloads ≤ capacity + 1
- the magazine is never negative and never above capacity + 1
- totals are 50–3000 rounds per round
- at least 6 players fire
- kill-hash match > 80 %
- held-item match > 97 %

## Contract changes

There are no edits to `packages/shared/src/contracts/**`. Everything is **additive interface augmentation** in `packages/rec-parser/src/channels/weapons/types.ts`, which is visible to the whole program through the root tsconfig. All fields are optional:

| Interface                              | Added fields                                                                                                                                     |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ShotEvent`                            | `interval` (s between rounds when `count` > 1; `t` is the last round, round k is at `t − (count−1−k)·interval`), `slot`, `weaponHash`, `reserve` |
| `ReloadEvent`                          | `start` (mag pulled, tactical), `end` (last shell), `reserve`, `rounds`, `tactical`, `slot`, `weaponHash`, `weaponName`                          |
| `WeaponSwitchEvent`                    | `slot`, `fromSlot`, `initial` (first item of the round; `from` undefined)                                                                        |
| `WeaponTrack`                          | `capacity`, `cadence`, `pool` (`'main' \| 'alt'`), `slotEntity`, `shots`                                                                         |
| `WeaponsResult` (rec-parser contracts) | `stats?: WeaponsStats`, `playerEntityToPlayer?: Record<string, number>`                                                                          |

Recommendation: promote the `ShotEvent.interval` / `slot` / `weaponHash` and `ReloadEvent.start` fields into `replay.ts` at merge.

Semantics of existing fields:

- `WeaponTrack.entityId` = the ammo object (one per weapon instance).
- `reserve` = the true reserve; `magazine` includes the chambered round.
- `ShotEvent.weaponEntity`, `ReloadEvent.weaponEntity` and `WeaponSwitchEvent.to` / `from` all use that same id for guns. For gadgets, `to` / `from` are the item instance.

## Integration needs

- **Unit 05 (`parseRound`)**:
  - Take `weapons` and `events` as they are.
  - Optionally merge `result.playerEntityToPlayer` into the context the way MatchEventsResult's is merged. The decoder no longer mutates `ctx` apart from `warnings`.
  - `stats` can go into `diagnostics`.
- **Unit 06 (game-data)**:
  - Key `WEAPONS[].hash` by the **item definition uid** (decimal string, the same as the kill-feed weapon hash). `WeaponTrack.name`, `ShotEvent.weaponName` and the reload `weaponName` fill in automatically through `weaponByHash`.
  - The appendix lists every uid seen, with slot, capacity, cadence and the operators who carried it.
- **Sound (cue builder, unit 28; units 14–17)**:
  - Spread `count` > 1 using `interval`.
  - Choose the bank by `weaponHash`, with `WeaponTrack.cadence` for auto-fire slicing.
  - Reload parts: `start` (mag out, tactical), `t` (mag in or first shell), `end`.
  - Gadget-slot pools are tracks only: derive gadget cues from WeaponTracks with `slot` ≥ 4 if wanted (Buck's Skeleton Key is a shotgun on slot 4).
- **Unit 03 / FPV viewmodel**: the weapon in hand at time t is the latest `weaponSwitch.to` for that player. Its slot is `slot` (2 primary, 3 secondary, 4/5 gadget, 1 drone). The ammo HUD is `sampleStep(track.t, track.magazine, t)`.
- **Unit 01**: `KillEvent.weaponHash` (`0x65DD6CF8`) can be joined to `WeaponTrack.weaponHash`.

## Dependencies needed

None. The decoder uses `@r6/game-data` (`weaponByHash`) and `@r6/shared` (`clamp`), which are already dependencies.

## Known gaps

- **Weapon names** stay empty until unit 06 fills `WEAPONS`.
- **Reload start for empty reloads is unknown.** Only the refill is observable; `t` is when the magazine goes in.
- **Spreading multi-round shots is an estimate** from the per-weapon cadence. Rounds can only be placed within the record interval, about 35 ms.
- **No gadget "fire" events.** These would duplicate unit 04's gadget and projectile events; the data is in the slot-4/5 tracks.
- **The `0xEB28D56F` / `0x2477AC66` semantics are inferred** from behaviour. The held-item match is 99.99 %, and the 0 values are treated as transitions.
- **Lint gate:** `bun run lint` currently fails only on `docs/units/BRIEF.md`. That is formatting in the coordinator-owned brief that predates this unit; my files are clean.

## Appendix: weapon uids seen in local replays

Columns: uid (`weaponHash`) | slot | capacity (+1 chambered) | median burst cadence | rounds fired across all local replays | operators carrying it.

| uid          | slot |   cap | cadence          | rounds | operators                                                   |
| ------------ | ---: | ----: | ---------------- | -----: | ----------------------------------------------------------- |
| 1366019244   |    2 |    25 | 61 ms (986 rpm)  |   6093 | SOLID SNAKE, TWITCH                                         |
| 68967567508  |    2 |    40 | 55 ms (1087 rpm) |   3876 | DENARI, ELA                                                 |
| 161289761794 |    2 |    10 | 151 ms (398 rpm) |   3188 | GOYO, KAID, SENTRY                                          |
| 1366019316   |    2 |    25 | 70 ms (854 rpm)  |   3042 | ASH, RAM                                                    |
| 1366019652   |    2 |    30 | 79 ms (758 rpm)  |   2901 | AZAMI, KAPKAN, TACHANKA                                     |
| 34160268747  |    2 |    30 | 71 ms (847 rpm)  |   2523 | TUBARÃO, VALKYRIE, WARDEN                                   |
| 1366019340   |    2 |    30 | 87 ms (693 rpm)  |   2445 | OSA, THERMITE                                               |
| 1366019220   |    2 |    30 | 70 ms (857 rpm)  |   2434 | ACE, FUZE                                                   |
| 1366019616   |    2 |    30 | 67 ms (898 rpm)  |   2002 | BANDIT, FENRIR, ZERO                                        |
| 68967567352  |    2 |    30 | 83 ms (725 rpm)  |   1970 | ZOFIA                                                       |
| 1366019628   |    2 |    50 | 60 ms (1005 rpm) |   1665 | DOC, ROOK, SOLIS                                            |
| 1366019328   |    2 |    30 | 88 ms (685 rpm)  |   1491 | GRIM, IQ                                                    |
| 437464101745 |    2 |    35 | 88 ms (678 rpm)  |   1295 | DOKKAEBI, RAUORA                                            |
| 161289761740 |    2 |    40 | 90 ms (666 rpm)  |   1292 | DEIMOS, NOMAD                                               |
| 372271879863 |    2 |    22 | 86 ms (699 rpm)  |   1280 | THORN                                                       |
| 53995319912  |    2 |    30 | 68 ms (883 rpm)  |   1252 | LESION, ORYX                                                |
| 139558931671 |    2 |    30 | 79 ms (756 rpm)  |   1201 | MAVERICK, STRIKER                                           |
| 13333481726  |    2 |    30 | 70 ms (856 rpm)  |   1095 | BUCK                                                        |
| 1366019592   |    2 |    30 | 72 ms (838 rpm)  |   1088 | MUTE, WAMAI                                                 |
| 1366019508   |    2 |     7 | —                |   1082 | DEIMOS, MUTE, SLEDGE, SMOKE, WARDEN                         |
| 1366019352   |    2 |    50 | 70 ms (856 rpm)  |   1009 | AMARU, IQ                                                   |
| 38581443640  |    2 |    30 | 91 ms (658 rpm)  |    952 | BRAVA, CAPITÃO                                              |
| 1366019604   |    2 |    30 | 72 ms (839 rpm)  |    815 | DOC, MELUSI, ROOK                                           |
| 78526932091  |    2 |    20 | 153 ms (393 rpm) |    804 | ARUNI, DOKKAEBI                                             |
| 1366019364   |    2 |   100 | 86 ms (694 rpm)  |    757 | FINKA                                                       |
| 1366019208   |    2 |    25 | 81 ms (743 rpm)  |    746 | JÄGER                                                       |
| 161289761758 |    2 |    20 | 87 ms (690 rpm)  |    707 | NOMAD                                                       |
| 1366019268   |    2 |    25 | 81 ms (740 rpm)  |    700 | FLORES, THATCHER                                            |
| 1366019304   |    2 |    30 | 88 ms (685 rpm)  |    660 | SLEDGE, THATCHER                                            |
| 1366019292   |    2 |    20 | 148 ms (406 rpm) |    632 | LION, RAUORA, SENS, TWITCH                                  |
| 1366019640   |    2 |    25 | 100 ms (602 rpm) |    623 | CASTLE, PULSE                                               |
| 44316587819  |    2 |    25 | 50 ms (1191 rpm) |    548 | GOYO, MIRA                                                  |
| 39149214704  |    2 |    20 | 70 ms (860 rpm)  |    502 | HIBANA                                                      |
| 55586802503  |    2 |    30 | 87 ms (690 rpm)  |    463 | FINKA, THUNDERBIRD                                          |
| 127174503954 |    2 |    80 | 67 ms (901 rpm)  |    442 | MAESTRO, NOOR                                               |
| 9817293379   |    2 |    15 | 167 ms (360 rpm) |    439 | GLAZ                                                        |
| 1366019256   |    2 |    30 | 75 ms (805 rpm)  |    436 | ASH, IANA                                                   |
| 55586802030  |    2 |    50 | 84 ms (711 rpm)  |    435 | LION                                                        |
| 78526932247  |    2 |    30 | 83 ms (723 rpm)  |    397 | VIGIL                                                       |
| 127174504008 |    2 |    30 | 63 ms (955 rpm)  |    365 | ALIBI                                                       |
| 168013421941 |    2 |    25 | 73 ms (822 rpm)  |    359 | MOZZIE, NOOR                                                |
| 168013421995 |    2 |    15 | 62 ms (969 rpm)  |    314 | ARUNI, MOZZIE                                               |
| 53995319813  |    2 |    80 | 89 ms (672 rpm)  |    296 | YING                                                        |
| 13333481354  |    2 |    34 | 103 ms (584 rpm) |    280 | FROST                                                       |
| 168013421923 |    2 |    30 | 76 ms (791 rpm)  |    208 | GRIDLOCK                                                    |
| 1366019232   |    2 |    30 | 90 ms (668 rpm)  |    181 | WAMAI                                                       |
| 55586802095  |    2 |    30 | 192 ms (313 rpm) |    173 | AZAMI, MAESTRO                                              |
| 282404990418 |    2 |    70 | 99 ms (609 rpm)  |    164 | TACHANKA                                                    |
| 39149214650  |    2 |    30 | 73 ms (822 rpm)  |    150 | ECHO                                                        |
| 1366019988   |    2 |    30 | 76 ms (784 rpm)  |    136 | NØKK                                                        |
| 44316587774  |    2 |     8 | —                |    125 | SOLIS                                                       |
| 13333480638  |    2 |    20 | 159 ms (379 rpm) |    119 | BUCK                                                        |
| 409707105529 |    2 |    31 | 83 ms (719 rpm)  |    113 | SKOPÓS                                                      |
| 38581443658  |    2 |   100 | 78 ms (766 rpm)  |    104 | CAPITÃO, RAUORA                                             |
| 1366019532   |    2 |     7 | —                |     94 | JÄGER, THORN                                                |
| 202492079847 |    2 |     5 | —                |     91 | KALI                                                        |
| 291191166795 |    2 |    25 | 76 ms (794 rpm)  |     87 | ZERO                                                        |
| 1366019520   |    2 |     8 | 281 ms (214 rpm) |     78 | PULSE                                                       |
| 44316587837  |    2 |    50 | 76 ms (791 rpm)  |     69 | JACKAL, OSA                                                 |
| 431308949290 |    2 |    20 | 144 ms (417 rpm) |     43 | CAPITÃO, HIBANA                                             |
| 39149214686  |    2 |     7 | —                |     40 | AMARU, ECHO                                                 |
| 161289761812 |    2 |    31 | 83 ms (721 rpm)  |     35 | KAID                                                        |
| 78526932208  |    2 |     2 | —                |     25 | DOKKAEBI, VIGIL                                             |
| 38581443694  |    2 |     6 | 205 ms (293 rpm) |     21 | CAVEIRA                                                     |
| 1366019556   |    2 |     7 | —                |     13 | ROOK                                                        |
| 387336878940 |    2 |    20 | 155 ms (387 rpm) |     12 | BRAVA                                                       |
| 13333481738  |    2 |     7 | —                |      8 | VALKYRIE                                                    |
| 38581443712  |    2 |    30 | 78 ms (770 rpm)  |      5 | CAVEIRA                                                     |
| 13333481762  |    2 |    20 | —                |      4 | STRIKER                                                     |
| 168013421959 |    2 |    60 | —                |      1 | GRIDLOCK                                                    |
| 1366019400   |    3 |    16 | 47 ms (1267 rpm) |   2590 | AMARU, MUTE, SMOKE, SOLIS                                   |
| 139558931725 |    3 |     3 | —                |    680 | BRAVA, CASTLE, GRIDLOCK, MOZZIE, SENTRY, WAMAI              |
| 34160268720  |    3 |     7 | 148 ms (405 rpm) |    642 | AZAMI, NØKK, VALKYRIE                                       |
| 127174503972 |    3 |     5 | 152 ms (394 rpm) |    565 | ALIBI, DOC, GRIM, MAESTRO, NOOR                             |
| 78526932130  |    3 |    22 | 47 ms (1275 rpm) |    547 | DOKKAEBI, VIGIL, WARDEN                                     |
| 78526932169  |    3 |    26 | 60 ms (995 rpm)  |    387 | DOKKAEBI, SENTRY, THORN, VIGIL                              |
| 39149216440  |    3 |     5 | —                |    351 | FROST, JACKAL, MELUSI, MIRA, STRIKER, THERMITE, THUNDERBIRD |
| 424122423516 |    3 |     4 | 153 ms (391 rpm) |    347 | DENARI, VALKYRIE                                            |
| 1366019496   |    3 |    15 | 146 ms (411 rpm) |    339 | BANDIT, BLITZ, IQ, JÄGER, WAMAI                             |
| 127174503990 |    3 |     6 | 139 ms (431 rpm) |    287 | BANDIT, WAMAI                                               |
| 39149214668  |    3 |    25 | 54 ms (1118 rpm) |    248 | ECHO, GLAZ, HIBANA, TACHANKA, THUNDERBIRD                   |
| 410903041523 |    3 |    33 | 79 ms (762 rpm)  |    232 | MAVERICK, ORYX, PULSE, RAUORA, ROOK, SLEDGE, YING           |
| 68967567430  |    3 |    15 | 139 ms (430 rpm) |    227 | ELA, ZOFIA                                                  |
| 139558932060 |    3 |    20 | 59 ms (1023 rpm) |    181 | CLASH, KALI                                                 |
| 1366019472   |    3 |    16 | 145 ms (413 rpm) |    170 | ACE, LION, MONTAGNE, ROOK, TWITCH                           |
| 10929932395  |    3 |    20 | 106 ms (567 rpm) |    148 | BLACKBEARD                                                  |
| 1366019412   |    3 |    20 | 153 ms (392 rpm) |    129 | ASH, FENRIR, NØKK, PULSE, STRIKER, THERMITE                 |
| 1366019484   |    3 |    15 | 152 ms (395 rpm) |    112 | MUTE, SLEDGE, THATCHER, TUBARÃO                             |
| 1366019460   |    3 |     8 | 127 ms (473 rpm) |     98 | FINKA, FUZE, KAPKAN, OSA                                    |
| 405866692215 |    3 |     6 | 157 ms (382 rpm) |     92 | DEIMOS                                                      |
| 53995319945  |    3 |    10 | 159 ms (377 rpm) |     89 | LESION, YING                                                |
| 39149214734  |    3 |    12 | 126 ms (476 rpm) |     87 | GOYO, GRIM, SKOPÓS                                          |
| 139558931689 |    3 |    15 | 171 ms (351 rpm) |     70 | JÄGER, WARDEN                                               |
| 38581443676  |    3 |    15 | 136 ms (440 rpm) |     57 | ARUNI, CAPITÃO, NOMAD                                       |
| 139558931707 |    3 |     8 | 133 ms (453 rpm) |     53 | MAVERICK, THORN                                             |
| 1366019436   |    3 |    18 | 191 ms (315 rpm) |     53 | FINKA, FLORES, FUZE, KAPKAN, TACHANKA                       |
| 1366019424   |    3 |     6 | 143 ms (419 rpm) |     41 | KAID, LION, ROOK, TWITCH                                    |
| 39404979943  |    3 |    12 | 152 ms (394 rpm) |     28 | CAVEIRA                                                     |
| 441691679238 |    3 |     8 | 145 ms (415 rpm) |     27 | SOLID SNAKE                                                 |
| 1366019448   |    3 |     7 | 142 ms (424 rpm) |     17 | ASH, CASTLE, THERMITE                                       |
| 161289761776 |    3 |     7 | 177 ms (339 rpm) |     17 | KAID, NOMAD                                                 |
| 13333481774  |    3 |    13 | 150 ms (401 rpm) |      9 | BUCK, IANA, RAM                                             |
| 168013421977 |    3 |    16 | 159 ms (378 rpm) |      9 | GRIDLOCK, MOZZIE, SENS                                      |
| 350658628377 |    3 |     1 | —                |      4 | CAPITÃO                                                     |
| 263048049828 |    3 |    20 | —                |      1 | ZERO                                                        |
| 145723339854 |    4 |   160 | 86 ms (701 rpm)  |    995 | MAVERICK                                                    |
| 133651069204 |    4 | 30/20 | 277 ms (217 rpm) |    222 | BUCK                                                        |
| 133651069408 |    4 |     3 | —                |    117 | ZOFIA                                                       |
| 374667788026 |    4 |     5 | —                |    115 | GRIM                                                        |
| 133651069276 |    4 |     6 | —                |    102 | HIBANA                                                      |
| 161289666146 |    4 | 40/20 | —                |     74 | NOMAD                                                       |
| 184227273319 |    4 |     1 | —                |     57 | MOZZIE                                                      |
| 133651069180 |    4 |     1 | —                |     53 | ASH                                                         |
| 291437347555 |    4 |     5 | —                |     49 | TACHANKA                                                    |
| 428908289098 |    4 |     1 | —                |     29 | THATCHER                                                    |
| 201523838458 |    4 |     5 | —                |     24 | KALI                                                        |
| 420075303436 |    4 |     4 | —                |     24 | RAUORA                                                      |
| 133651069228 |    4 |     1 | —                |     18 | DOC                                                         |
| 456757349435 |    4 |     2 | —                |     13 | NOOR                                                        |
| 133651069210 |    4 |     2 | —                |     12 | CAPITÃO                                                     |
| 201523838446 |    4 |     0 | —                |      5 | AMARU                                                       |
| 291191140237 |    4 |     1 | —                |      1 | ZERO                                                        |
