# Unit 43 — melee-complete

The goal was to find, byte-exactly, melee swings that **miss** and swings that **hit a player without killing**, beyond what unit 33 already decodes. Unit 33 decodes swings that hit a destructible (damage category 22) and melee kills from the kill feed.

**Result: the replay does not record either kind.** A swing leaves a trace only through what it hit. The evidence is below: every lead in the brief plus the FX, decal and possession channels, 272 labelled swings against 1,144 control windows over 57 rounds. No swings are synthesized.

What changed in the parser:

- **One event per swing.** Unit 33 split 6 of 272 swings into two events. The merge window is now 0.45 s from the swing's first hit, giving 266 swings.
- **A `source` field on every melee event** (`'destruction'` or `'kill'`), so consumers know how each event was derived.
- **A melee kill whose swing also hit an object** now updates that swing's event instead of adding a second event.
- The new `D354FE63` (sound) and `3D6AEEF5` (FX) layouts and the hit-indicator fields are documented in `docs/research/rec-format.md` §2.5, §5, §5.1 and §5.2.

## What the replay records for a swing

| Swing outcome                            | Recorded as                                                                 | Emitted                                    |
| ---------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------ |
| Hits a destructible (wall, barricade, …) | category-22 hits in the destructible component, instigator = swinger's pawn | `melee`, `source: 'destruction'` (unit 33) |
| Kills a player                           | kill-feed weapon hash `3099101909` + victim hp drop with no shooter         | `melee`, `source: 'kill'` (unit 33)        |
| Hits a player without killing            | only the victim's hp drop; the attacker is not recorded                     | no (see "Player hits")                     |
| Misses / hits indestructible geometry    | nothing                                                                     | no                                         |

## What was built

| Piece                                                                                 | Where                                                                    |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Swing merge: `MELEE_MERGE_S` 0.1 s (chained hit to hit) → 0.45 s from the first hit   | `packages/rec-parser/src/channels/destruction/events.ts` (`meleeEvents`) |
| `source: 'destruction'` on swing events                                               | same                                                                     |
| Kill-feed melee → `source: 'kill'`; merged into the killer's swing within 0.45 s      | `packages/rec-parser/src/match/destruction.ts` (`assembleDestruction`)   |
| Cache bump                                                                            | `ROUND_CACHE_VERSION` 4 → 5 (`serialize/codec.ts`)                       |
| `plainify`: plain-number −0 → 0 (fixes the failing `R6_REAL` cache round trip, below) | `packages/rec-parser/src/match/plain.ts` (+ test in `assemble.test.ts`)  |
| Synthetic tests (5 new / updated)                                                     | `channels/destruction/destruction.test.ts`                               |
| Real-corpus test (`R6_REAL=1`), every match folder's first and last round             | `channels/destruction/melee.real.test.ts`                                |
| Format notes: melee §2.5, sound `D354FE63` §5, FX `3D6AEEF5` §5.1, hit indicator §5.2 | `docs/research/rec-format.md`                                            |

### Decisions

- **No damage-derived melee events.** The corpus has no non-lethal melee hit to validate a detector on, and the false-positive mode is visible in it (see "Player hits"). The brief's rule is to emit only reliable events, so none are emitted.
- **Sound and FX parsers stay out of the code.** They are research findings with no consumer in this unit, so they are documented, not shipped. The probes are in the scratchpad (not committed). Unit 42 (fx) or unit 40 (sound) can build on §5 / §5.1.
- **The merge window counts from the swing's first hit, not hit to hit.** A chain of hits 0.3 s apart can no longer grow into one endless swing.

## Corpus numbers

All match folders in `MatchReplay` (30), first and last round each: 57 rounds. The output is `%TEMP%\r6-e2e\43\melee-corpus.json`, written by `melee.real.test.ts` (20 s).

| Quantity                                            | Value                                       |
| --------------------------------------------------- | ------------------------------------------- |
| Melee-category hits attributed to a player          | 318                                         |
| Swings (`source: 'destruction'`), unit 33 → unit 43 | 272 → **266** (every round has ≥ 1; max 13) |
| Melee kills (`source: 'kill'`)                      | 2                                           |
| Swing + kill merged                                 | 0 (no case in the corpus)                   |
| Damage events (all)                                 | 1,129: 971 with shooter, 158 without        |
| Non-lethal melee hits on players                    | 0 found                                     |

The real test checks, per round:

- every melee event has a player, `hit: true` and a `source`;
- each destruction swing starts on a recorded melee hit by the same player at the same time;
- every melee hit belongs to a swing that started at most 0.45 s earlier;
- no player has two swings closer than 0.45 s;
- every kill-feed melee kill appears exactly once.

### Swing merge

These are the intervals between consecutive swings of one player under unit 33's rule: 150 intervals.

| Interval           | Count | Same target   | Distance between holes |
| ------------------ | ----- | ------------- | ---------------------- |
| 0.104 s            | 1     | yes (map uid) | 2.04 m                 |
| 0.135 / 0.136 s    | 2     | yes           | 0.93 m                 |
| 0.309 / 0.318 s    | 2     | yes           | 0.57 m                 |
| 0.384 s            | 1     | yes           | 0.94 m                 |
| 0.4 – 0.66 s       | 0     |               |                        |
| 0.661 s and longer | 144   | mixed         | —                      |

The short pairs are replication of one swing, not two swings:

- they repeat across matches on the same wall, with the same hole positions and timings within 10 ms (Villa 53.9, −32.0: 0.318 / 0.309 s in two matches; Oregon −20.9, −35.8: 0.135 / 0.136 s in rounds 1 and 5);
- 0.1 s is far shorter than any swing animation.

The 0.45 s window sits in the empty gap.

## Evidence that misses and non-lethal player hits are not recorded

**Method.** Each labelled swing (unit 33 destruction swings) gives a window of −0.6 … +0.3 s around it, about the hit. Each swing also gives control windows for the same player at ±1.5, ±2.5 and ±4 s, dropping any within 1.2 s of another melee event. Each feature is scored as the fraction of swing windows containing it against the fraction of control windows containing it.

A swing marker would show near 1.0 in swing windows and near 0 in controls, since every labelled swing is a real swing whether or not it hit. Nothing does, except the destructible hit itself.

272 swing windows, 1,144 controls, 57 rounds.

| Lead (brief and extra)                                                                                    | Best feature: swing vs control                                                                                                                | Verdict                                                                       |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Other entities whose payload names the swinger (pawn, weapons, comps uids) as u64                         | destructibles 1.000 / 0.133; weapon attachment entities 0.022 / 0.066; nothing else                                                           | only the hit itself                                                           |
| Pawn payload, every u32 at every offset                                                                   | aim-offset floats of the 722-byte anim block (f32 @224 ≈ −46°) and IK structure bytes                                                         | aim / standing confounds                                                      |
| 722-byte anim block, per offset and value; time series of several swings                                  | constant through the swing (e.g. 16-04-10 R01, p4 at 11.16 / 12.44 s)                                                                         | no swing state                                                                |
| Hand IK targets and the other IK chains                                                                   | unchanged during swings; hands never switch to a melee item                                                                                   | none                                                                          |
| Camera-block flags 0x10 / 0x40 / 0x80 / 0x200 / 0x40000                                                   | 0x80 0.004 / 0.002; 0x200 0.000 / 0.001; 0x40000 0.290 / 0.274; 0x10 and 0x40 below their control rate or absent; speed 0x80000 0.713 / 0.494 | movement confound only                                                        |
| Component mask bits                                                                                       | 0x438 (standing) 0.713 / 0.399; bit 0x400 0.765 / 0.531 against standing-matched controls                                                     | standing confound                                                             |
| Transform props 0x04 / 0x08 / 0x10                                                                        | ≤ 0.001 in both                                                                                                                               | never present                                                                 |
| Weapon entities (attachments, anim state)                                                                 | no updates at swings; attachment changes are holster / unholster only                                                                         | none                                                                          |
| Property tree `0BDD8FA9` (op:hash keys)                                                                   | 0.585 / 0.461                                                                                                                                 | generic                                                                       |
| Same, recording player's own 28 swings, keys + small values                                               | `A374F4B6=20` 0.179 / 0.041; held slot `EB28D56F` 0.679 / 0.537                                                                               | none near 1 / 0                                                               |
| `D354FE63` sound: param event ids, events, switches, RTPCs, keyed by the swinger's entities or by any key | param id 0.151 / 0.128; RTPC `A644FE30` (speed) 0.699 / 0.497                                                                                 | no swing sound replicated                                                     |
| `3D6AEEF5` FX created on the swinger's entities                                                           | ≤ 0.000 / 0.003                                                                                                                               | none                                                                          |
| `3D6AEEF5` FX anywhere                                                                                    | `734A6381` 0.165 / 0.010, `4D55E0E9` 0.301 / 0.133, `5F23EA5D4` 0.085 / 0.009, `3084C833B2` 0.081 / 0.016                                     | effects of the destructible hit (target 0, no position) or barricade build-up |
| `6F97875F` decals, `35C4A4AC` possession, `C1C2B926` pings (any packet in window)                         | 0.246 / 0.330; 0.298 / 0.274; 0.048 / 0.038                                                                                                   | none                                                                          |
| Hit indicator `86BA476F` (victim)                                                                         | no damage-type field: `C1406A0D` angle, `DA242EFC` 0, `1850F906` 1, `F734528F` 1. The melee kill has no node                                  | directional indicator only                                                    |

### Player hits

The health decoder's damage events with no shooter are the only place a non-lethal melee hit could appear: no magazine drop by any enemy within −0.15 … +0.1 s.

For each such event, the probe takes the nearest living enemy, its distance and the angle between its view and the victim:

| No-shooter damage (158) | Nearest enemy                                 | What it is                                                                                                            |
| ----------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| 31 hp, kill             | 0.69 m, 2° in front                           | the melee kill (kill feed `3099101909`)                                                                               |
| 44 hp                   | 1.97 m, 10° in front                          | a gunfight: the same enemy's next hits 0.14 s later are shooter-attributed, and the kill weapon is not the melee hash |
| 3 hp                    | 2.42 m, 19° in front, with devices within 6 m | gadget                                                                                                                |
| 3 × 5 hp ticks          | 2.5 – 2.7 m, the enemy facing away (124–143°) | gas                                                                                                                   |
| 152 others              | > 3 m                                         | explosives, gadgets, unattributed shots                                                                               |

- **No non-lethal melee hit occurs in the corpus.** The melee kill's damage equals the victim's remaining hp.
- **A reach-and-facing detector would be unreliable.** At ≤ 1.5 m it fires only on the melee kill, already emitted from the kill feed. At 2 m it also fires on the gunfight hit.
- **Geometry cannot separate the cases either.** Four shooter-attributed hits have an enemy 0.6–1.1 m away facing the victim (≤ 9°), so close gunfights look the same as a melee. Only the magazine drop tells them apart, and the 44 hp case shows that the drop is sometimes missed.

So no damage-derived melee events are emitted.

Ubisoft's patch notes cut **shield** melee damage to 0 ([Operation Collision Point](https://www.ubisoft.com/en-gb/game/rainbow-six/siege/game-info/seasons/collisionpoint)). A shield bash therefore leaves no hp trace at all.

## Contract changes (additive)

`packages/shared/src/contracts/destruction.ts` gains `MeleeEvent.source?: 'destruction' | 'kill'`. The doc comment says which swings the replay cannot give.

Unit 33's existing fields are unchanged: `t`, `player`, `victim`, `target`, `pos`, `hit`. Six events disappear: they were second halves of swings.

## Integration needs

- **Unit 39 (characters, melee swing on the rig) and unit 40 (melee sound).** Real `melee` events now cover every swing the replay can give.
  - `t` is the impact time: the first destructible hit, or the kill-feed time.
  - Misses and non-lethal player hits will never arrive, so do not wait for `hit: false`.
  - `mockMelee` can stay for mock rounds only.
- **Unit 42 (fx).** §5.1 documents the FX create / param / position / rotation / remove layout. Destruction debris FX ids are listed there.

## Known gaps

- **A melee that downs a player who later bleeds out.** The kill-feed event would carry the death time, not the swing time. The swing would be the victim's no-shooter hp drop to DBNO. There is no corpus case, so this is not implemented.
- **`3D6AEEF5` bits 6 and 7** (variable length) are not decoded. 29 % of records carry them; creates (bit 0) always parse because they come first.
- **`D354FE63`** has 0.7 % of records that do not parse to their exact length.

## Gates

`bun run typecheck && bun run lint && R6_WORKER=1 bun run test` and `bun run check-owned 43 --base phase4-melee`. Results are in the commit message.

Real-data tests run with `R6_REAL=1`: `melee.real.test.ts`, unit 33's destruction tests, and the match and serialize real tests. All pass.

**The cache round trip was already failing at `phase4-melee`.** `match/real.test.ts` "cache round trip on the primary round" failed before this unit's changes. Two sources put −0 into plain-number event fields:

- unit 33's destruction `normal` / `dir`;
- unit 04's decal `nx` / `ny` / `nz`.

The JSON cache turns −0 into 0, so a cached round differed from a fresh parse. `plainify`, which every assembled round goes through, now maps −0 → 0 for plain numbers. Typed arrays are stored binary and are untouched. With that change the test passes.
