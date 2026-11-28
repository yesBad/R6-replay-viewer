# Unit 51: actions (`actions`)

Unit 51 replaces more of the procedural character animation with the game's own clips, as far as the
replay's data allows:

- **Deaths** are now chosen the way the game's death machine `0xBD168A539` chooses them. Its branch
  structure, transition conditions and variable names are decoded. The kill feeds it the cause, stance,
  speed, travel direction, the side the shot came from (from the killer's position) and the headshot
  flag.
- **DBNO** plays the game's down entry for the stance the player was in, the lying idle, and the four
  crawl states. They switch at the game's ±45° / ±135° thresholds.
- **Revive** plays the revived player's get-up clip, aligned on the replay's `revive` event.
- **Lying and DBNO deaths** use the `Prone` / `Prone_Back` and `Incapacitated` clips.

Some goals stayed open because the data stops there. In each case the unit-49 behaviour stays, and the
reasons are below:

- the blend-tree speed mapping;
- aim from the pitch sweep;
- reload, throw and vault;
- first-person melee;
- turn in place.

Live locomotion is unchanged. Foot drift and the in-app cost per character match the base.

## What was built

### Forge: state-machine records and the v3 library (`packages/forge/src/animation/`)

- **`actions.ts`** (new): the state-machine record reader and the death / DBNO / revive classifiers.
  - **Reading the records.**
    - `stateNames` and `stateGroups` read the post-order state names (a state's clips, then its name,
      then its parents' names) and group the clips under the name that closes them. `scopeOf` finds a
      group's branch among its later names.
    - `machineVariables` reads the variable table. Each hash is the CRC32 of the name and is checked.
    - `floatConditions` reads the float compare conditions on one variable.
    - `deathParams` returns the death machine's speed and direction thresholds.
  - **Death clips.** `classifyDeaths` maps every death clip to its fields:
    - cause: bullet / shotgun / explosion / melee;
    - posture: stand / crouch / prone / proneBack / dbno;
    - hit side; zone (head / upperBody / chest / legs / arms); motion (still / slow / fast / backward);
    - the state path.

    It drops the branches the replay cannot trigger (bear trap, seated, ladders, rope, freeze, ragdoll,
    `Aussie`) and the `Reorient_*` turn transitions.
  - **DBNO and revive clips.** `classifyDbno` maps the DBNO machine `0x28C22BBC6B` and the revive machine
    `0x28C22BBC6A` to library actions:
    - the `Entry_Oriented` entry by posture;
    - `Idle_BackLt`;
    - the four `Nav_BackLt` crawl states with their directions;
    - the `Back_Pose` `Incapacitated_Revive_Slave` get-up.
  - **Landing measurement.** `measureFall` measures each death clip on the reference rig:
    - `fall`: the heading of the head's final position from the start Hips;
    - `travel`: the Hips' horizontal travel;
    - `rest`: the final Hips height.
  - **Finding the machines.** `findMachines` takes the known uids and checks them by state names. When a
    uid has moved, one scan over all state machines finds every missing machine.
- **`library.ts`.**
  - `ANIM_LIBRARY_VERSION` = 3. The build packs:
    - `deaths[]` with the measured landings;
    - `deathParams`;
    - the DBNO / revive actions (`dbnoEntry`, `dbnoIdle`, `dbnoCrawl`, `revive`).
  - Clips of the leg and arm zones are classified but not packed. The replay can only say "headshot",
    so nothing can select them.
  - The build stats gain `deaths`, `dbnoActions` and `deathMachine`.
- **Build size.** 207 clips, 9,792,828 bytes, 0.7 s from the forge index (v2: 46 clips, 1.67 MB). There
  are 139 death entries and 27 DBNO / revive actions.

### Renderer (`apps/desktop/src/renderer/src/features/characters/`)

- **`animActions.ts`** (new): the kill → clip selection, the DBNO state and the poses.
  - **`deathInfo(round, tl, victim)`.** The game's death-machine inputs, read from the replay (cached per
    kill):

    | Game variable                                                             | From the replay                                                                                                                                                                            |
    | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
    | `HitReaction_Context` / `_DamageType` (bullet, shotgun, explosion, melee) | the kill weapon's class (`@r6/game-data`: shotgun), an explosive gadget name (`NITRO`, `IMPACT`, `FRAG`, `C4`, `CLAYMORE`, `BREACH` … but not gas), a melee hit by the killer within 0.5 s |
    | `PawnPosture_Posture_Type`                                                | the view track's stance 0.05 s before the kill                                                                                                                                             |
    | `PawnSpeed_CachedHighSpeed`, `PawnRotation_Move_yaw`                      | `velocityAt` at the kill (speed, and the travel heading relative to the body)                                                                                                              |
    | `HitReaction_HitSide`                                                     | the killer's position at the kill relative to the victim's body yaw (`attackerDirection`), split into quadrants at ±45° / ±135°                                                            |
    | `HitReaction_HitZone`                                                     | `headshot` only (head; otherwise the standing UpperBody / crouched Chest group)                                                                                                            |
    | `Incapacitated` (killed while down)                                       | `dbnoSince` at the kill                                                                                                                                                                    |

  - **`deathCandidates`** walks the machine's branches in the game's order. It uses the decoded thresholds:
    moving from 1.5 m/s, fast from 3.01 m/s, backward beyond ±90°. A branch with no clip for the side
    falls back to any side.
  - **`pickVariant`.** The game picks among a state's clips at random, with equal weights. The viewer
    prefers the variants whose measured `fall` lands within 35° of the best match for "away from the
    killer". Among those it picks by a stable hash of the victim and kill time, so a seek always shows the
    same clip.
  - **`deathClipPose`** plays the selected clip from the kill:
    - it blends in from the live pose over 0.2 s and holds the last frame (the clips end on the ground);
    - the weapon rides the right hand for 0.3 s, then moves over 0.4 s to rest on the floor beside the
      final hand (procedural: the clips carry no weapon);
    - a death while down starts from the DBNO pose;
    - the one clip that does not end on the ground, the melee `DefaultDeath` (a 0.67 s stagger ending
      with the Hips at 0.72 m, the game's lead-in to its ragdoll), is left to unit 49's clip and
      procedural fall.
  - **`downStateAt`** gives the latest `dbno` event at or before `t`, the first `revive` after it, and the
    stance 0.1 s before going down.
  - **`downPose`** plays the DBNO and the revive:
    - the `Entry_Oriented` clip of that stance, picked by hash, blended in from the live pose over 0.15 s;
    - then `Idle_BackLt` plus the crawl. The crawl fades in with speed (0.1 → 0.35 m/s) and loops on
      replay time;
    - the crawl state follows the game's sectors (`sectorWeights`: one clip per quadrant of the travel
      heading, switched at ±45° / ±135°, with a ±10° crossfade);
    - the revive clip is aligned so that its phase-3 marker (2.867 s of 4 s) falls on the `revive` event,
      blended in over 0.4 s and out to the live pose over 0.3 s after its end.
  - **Seek-exact.** Every pose is a pure function of replay time.
  - **Test hook.** `actionStats` / `animActionsHook` provide the A/B switch, plus the death choices with
    their inputs.
- **`animLoco.ts`.**
  - `animatePose` runs the action layer first: a death clip if the player is dead, the DBNO / revive pose
    if down, else unit 49's locomotion.
  - With the switch off, or with a v2 library, it is exactly unit 49's path.
  - `directionWeights` is generic over `{ dir }` so the crawl can reuse it.
  - `LocoLibraryPoll` also re-reads a library that has locomotion but no `deaths` (v2 → v3).
- **`index.ts`.**
  - Passes `death` and `down` to `animatePose`.
  - Counts `animActions.death` / `.down` in the stats.
  - Registers the hook `characters.animActions`, which also reports the library version and its death
    count.

### Tests

| File                                                | Covers                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/forge/src/animation/actions.test.ts`      | A synthetic death / DBNO / revive machine in the game's byte layout: post-order groups and scope, the CRC32 variable table and float conditions, `deathParams`, classification of every branch, DBNO / crawl / revive, the one-scan machine search, the landing measurement (6 tests).                                                                                      |
| `packages/forge/src/animation/actions.real.test.ts` | `R6_REAL` only. The real machine: branch counts, thresholds 1.5 / 3.01 / ±90, crouched head deaths landing away from the shot, every death ending on the ground, all 20 DBNO entries ending on the idle, crawl directions and the ±45 / ±135 crawl thresholds, revive phases.                                                                                               |
| `features/characters/animActions.test.ts`           | Kill cause, hit side, candidates per branch, variant pick and hook, `deathInfo` on a synthetic round, `downStateAt` / revive tail, the crawl sectors, death pose (blend, hold, weapon on the floor, v2 → null), DBNO pose (entry, idle, crawl, revive alignment, blend out), the melee DefaultDeath handed to unit 49, `animatePose` with the switch on and off (10 tests). |
| `features/characters/animLoco.test.ts`              | The library poll test now models a v2 library being replaced by v3 (one more fetch, then none).                                                                                                                                                                                                                                                                             |
| `apps/desktop/e2e/51-actions.spec.ts`               | `R6_REAL` only. A/B screenshot sequences 0.1 s apart (actions vs unit 49 at the same seek-exact time), the death choices with their inputs, and the in-app cost (two interleaved A/B pairs).                                                                                                                                                                                |

## Findings (numbers)

The full record layouts, variable lists and uids are in `docs/research/animation.md`, "State-machine
records, deaths, DBNO and revive (unit 51)".

### Which inputs the game uses for a death, and what the replay has

The death machine's variable table is CRC32-named, so its inputs are known exactly:

| Game input                                                  | Values in the machine                                              | Replay                                       |
| ----------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------- |
| `HitReaction_DamageType`, `HitReaction_Context`             | 0 / 1 / 2 / 16; 0 / 1 / 2 / 4 (bullets, shotgun, explosion, melee) | the kill weapon and a melee hit at the kill  |
| `PawnPosture_Posture_Type`                                  | 0 / 1 / 2 (stand, crouch, prone)                                   | the view track's stance                      |
| `PawnSpeed_CachedHighSpeed`                                 | 1.5 (moving), 3.01 m/s (fast)                                      | speed from the position track                |
| `PawnRotation_Move_yaw`                                     | ±90° (backward)                                                    | travel heading relative to the body          |
| `HitReaction_HitSide`                                       | 1 front, 2 back, 3 left, 4 right                                   | killer position relative to the victim's yaw |
| `HitReaction_HitZone`                                       | 1–17                                                               | `headshot` only                              |
| `HitReaction_ShootingType`, `PawnRappel_Stance`, `Is_China` | 5; 0 / 1; flag                                                     | none (not used)                              |
| killed while DBNO                                           | `Incapacitated` branch                                             | `dbno` event before the kill                 |

The DBNO machine reads `PawnIncapacitated_EntryPosture` (the replay's stance before the down),
`PawnRotation_Move_yaw` (±45° / ±135°: travel heading) and `PawnSpeed_Speed`. It also reads
`PawnIncapacitated_Type`, `IncapacitatedStance` and `Incapacitated_Angle`, which the replay does not
record.

### The packed death table (v3 library)

| Branch                                                     | Clips         | Landing (`fall`, head from start Hips; 180° = backward)                          |
| ---------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------- |
| Explosion: front / back / left / right                     | 3 + 3 + 3 + 3 | scattered (no consistent direction)                                              |
| Shotgun: front 3, back 2, left 3, right 2                  | 10            | front 141–177°, left 44–83°; back / right mixed                                  |
| Melee `DefaultDeath`                                       | 1             | stagger, ends at 0.72 m (left to unit 49's fall)                                 |
| Standing still: `UpperBody_Randomized` / `Head_Randomized` | 17 / 36       | all directions                                                                   |
| Crouched still, head: front 7, back 8, left 7, right 4     | 26            | `Cr_Front` 134…−175°, `Cr_Back` −36…62°, `Cr_Left` 61–109°, `Cr_Right` −58…−103° |
| Crouched still, chest: front 2, back 1, left 1, right 2    | 6             | front 85 / 103°; the others mixed (52–131°)                                      |
| Moving: forward fast / slow, backward slow                 | 12 / 12 / 3   | forward: all directions; backward 113–164°                                       |
| Incapacitated (killed while down): back / front            | 2             | lying                                                                            |
| Lying: `Prone` / `Prone_Back`                              | 1 / 1         | lying                                                                            |

- **Clip lengths and travel.** Durations run 0.67–7.57 s (median 2.37 s). Hips travel runs 0–1.82 m
  (median 0.23 m).
- **Final Hips height.** Every clip except the melee stagger ends below 0.3 m, and the real-data test
  checks this. The `R6_REAL` test also checks that every crouched head clip lands within 65° of "away from
  the shot".

### DBNO and revive clips

- **Entries.** 20 `Entry_Oriented` clips: stand 5, crouch 5, prone-back 5, prone-belly 5. They last
  2.47–3.00 s, and every one ends within 0.05 m (mean joint distance) of the `Idle_BackLt` idle (3.13 s
  loop).
- **Crawl.** 4 clips, Forward / Backward / Leftward / Rightward, each a 1.33 s cycle. They are authored in
  place; the feet slide at 0.02–0.1 m/s.
- **Revive.** Back_Pose `Incapacitated_Revive_Slave` `0x4CF8F509`: 4.0 s, phases 0 / 0.133 / 2.867 / 4. A
  second slave clip lasts 2.5 s and is not used.
- **The replay's DBNO crawls.** On the reference match (R01, player 4 from 83.5 s), the down player crawls
  at 0.47–0.65 m/s for 11 s. The travel heading goes through several quadrants (15–145° relative to the
  body), so crawl states switch.

### The blend tree, aim, throws, turns (goals 1, 2, 5, 7)

- **Locomotion blend samples.** 278 samples in 2-, 3-, 5- and 9-point clusters: −180…180° in 45° or 90°
  steps, and 0 / 0.5 / 1. Directional blending is linear between neighbours, which unit 49 already does.
  The speed parameter is normalised, and its remap from `PawnSpeed_Speed` is not decoded.
- **Sprint gate.** `PawnSpeed_Speed` 3.55 m/s, stored next to the sprint clip references.
- **Aim sweep `0x224C47D2FF`.** Hand pitch by tick, from tick 10 to 80: −78°, −51°, −26°, 0°, 20°, 40°,
  53°, 58°. The steps shrink at the top, and the pitch → time parameter is not decoded.
- **Throws.** 0.6 s `ThrowHigh`, 1.0 s `ThrowLow`, no phase markers.
- **Turn in place.** There are no turn-step clips. The ones unit 49 listed are slope additives.

### The reference round's kills (Outback R02) and the clips chosen

All five kills on R02 are from the front. These choices are the e2e log's, made in the app:

| Kill   | Victim | Inputs (stance, speed, travel vs body, side, headshot)       | Chosen state          | Landing vs away |
| ------ | ------ | ------------------------------------------------------------ | --------------------- | --------------- |
| 53.22  | 6      | crouch, 1.43 m/s (below 1.5: still), front, body             | `Chest/Cr_Front`      | 103° vs 166°    |
| 119.60 | 4      | crouch, 1.57 m/s (moving), travel −140° (backward), headshot | `Slow/death_Backward` | 134° vs 177°    |
| 120.70 | 5      | stand, 2.11 m/s (moving, slow), travel −83°, headshot        | `Slow/death_Forward`  | −72° vs −173°   |
| 122.04 | 8      | crouch, 1.46 m/s (still), front, body                        | `Chest/Cr_Front`      | 103° vs 151°    |
| 137.90 | 7      | crouch, 0.44 m/s, front, headshot                            | `Head/Cr_Front`       | 157° vs −172°   |

- **Moving deaths.** The game picks `death_Forward` / `death_Backward` by speed and travel direction only,
  not by the killer's side. The forward clips land in all directions, so the away-from-the-killer
  preference does most of the choosing there.
- **Crouched front groups.** `Chest/Cr_Front` has 2 clips, landing at 85° and 103°. Both are within the
  35° slack of the best match for 166°, and the hash picked the 103° one.

### Foot drift (live players: unchanged)

These numbers come from a headless harness: the real round, the CLI-built v3 library and real operator
skeletons, at 60 fps. It uses unit 49's contact definition: the replay foot is slower than 1 m/s while the
body is faster than 0.5 m/s. The value is the posed foot's world travel during each contact, in cm.

| Round, window  | Contacts | Before (unit 49): mean / p90 / max | After (unit 51): mean / p90 / max | Replay targets: mean |
| -------------- | -------- | ---------------------------------- | --------------------------------- | -------------------- |
| R02, 10–140 s  | 2431     | 4.85 / 8.39 / 228.8                | 4.85 / 8.39 / 228.8               | 4.02                 |
| R01, 80–105 s  | 502      | 4.36 / 8.49 / 53.5                 | 4.36 / 8.49 / 53.5                | 4.15                 |
| R04, 120–153 s | 387      | 5.33 / 11.85 / 47.5                | 5.33 / 11.85 / 47.5               | 4.64                 |

- **Identical before and after.** The action layer only poses dead and down players, and those have no
  planted contacts. Live locomotion runs the same code as unit 49.
- **Contact counts.** This harness counts every contact of every foot of every player, so its n is larger
  than unit 49's table. Compare within this table only.
- **The 228.8 cm maximum** is in the replay's targets too (153.6 cm), and the same in both modes.

### CPU cost

- **Headless, per `animatePose` call** (the same harness; R01, R02 and R04 runs on a shared machine). The
  live-locomotion code is the same in both modes, so its spread (and one run at 0.24 ms while an e2e
  run loaded the machine, re-run at 0.039) is machine noise:

  | Pose                 | Before (unit 49)                               | After (unit 51)             |
  | -------------------- | ---------------------------------------------- | --------------------------- |
  | live locomotion      | 0.028–0.046 ms                                 | 0.019–0.039 ms              |
  | dead body            | 0.016–0.031 ms (DefaultDeath + fall)           | 0.010–0.019 ms (death clip) |
  | down (DBNO / revive) | 0.046–0.053 ms (procedural DBNO over the clip) | 0.023 ms (DBNO clips)       |

  A death or DBNO clip samples one or two clips with no foot IK. That is cheaper than the unit-49 path it
  replaces, so 10 characters stay at about 0.2–0.5 ms per frame whatever their state.
- **In the app** (e2e: live play for 6 s from 118 s on R02, overhead view, 9 players on tier 2, 4 dead).
  Two interleaved A/B pairs per run:

  | Run                        | Actions (ms per 10 characters) | Unit 49 (ms per 10 characters) |
  | -------------------------- | ------------------------------ | ------------------------------ |
  | R02 follow                 | 0.786, 0.660                   | 0.629, 0.651                   |
  | R02 free                   | 0.806, 0.668                   | 0.695, 0.670                   |
  | R01 (84 s: 1 down, 1 dead) | 0.741, 0.674                   | 0.735, 0.724                   |
  | 11-25 R06 (110 s: 1 dead)  | 0.804, 0.781                   | 0.684, 0.686                   |
  | 11-25 R06 again, 4 pairs   | 0.793, 0.501, 0.579, 0.690     | 0.552, 0.542, 0.553, 0.707     |
  | 11-25 R02 (60 s: 1 dead)   | 0.723, 0.535                   | 0.580, 0.565                   |
  - Every run starts with an actions measurement. That first value is the highest in every run, because
    it includes the first plays of the death clips (lazy decode) and the warm-up after the seek.
  - After it, the pairs agree within 0.05 ms, either way round, except the first 11-25 R06 run (0.781
    against 0.686). Its 4-pair re-run puts pairs 2–4 at 0.590 against 0.601 ms, so that gap was machine
    noise.
  - Unit 49 measured 0.86 ms per 10 characters on the R02 scene.

## E2E evidence

All files are under `%TEMP%\r6-e2e\51\`. The HUD shows player names, so nothing is in the repo.

**How the runs were made.**

- **Spec and cache.** Every run uses `51-actions.spec.ts` with `R6_REAL=1` and `R6_SHOTS_CACHE` set to
  `%TEMP%\r6-e2e\51\assets` (this unit's copy of the verify cache). On the first run the app rebuilt the
  copy's v2 library to v3 and loaded it after 3.9 s (139 death clips). Later runs found v3 at once.
- **Output.** Each run writes `shots\<run>\<sequence>\{actions,unit49}-t<time>.png` (one pair per 0.1 s at
  the same seek-exact time) and `shots\<run>\log.txt`. The log holds the stats per shot, every death
  choice with its inputs, and the in-app cost pairs.
- **Cameras.** The follow camera sits inside a dead body. So the death, DBNO and revive sequences were
  re-shot with a fixed free camera, seeded 4 m behind and 2 m above the player at the sequence start
  (view `free`).

### Reference round, Outback R02 (`shots\R02` follow cam, `shots\R02-free` free cam)

All runs passed.

- **`front`: player 6, crouched, killed from the front at 53.22 s.** Shot over 53.1–54.6 s (16 pairs, free
  cam). The state is `Chest/Cr_Front`.
  - With actions, the body folds back and down from the crouch. At 53.7 s it is half down, leaning back
    away from the killer (`R02-free\front\actions-t53.70.png`).
  - Unit 49 at the same time is still upright in the DefaultDeath stagger
    (`R02-free\front\unit49-t53.70.png`).
- **`headshot`: player 7, crouched headshot from the front at 137.90 s.** Shot over 137.8–139.3 s (16
  pairs). The state is `Head/Cr_Front`.
  - At 138.5 s the body already lies on its back on the roof ledge, head away from the shooter at the
    window (`R02-free\headshot\actions-t138.50.png`).
  - Unit 49 is still standing at that time (`R02-free\headshot\unit49-t138.50.png`).
- **`moving`: player 5, standing, killed at 2.1 m/s at 120.70 s.** Shot over 120.6–121.9 s (14 pairs).
  The state is `Slow/death_Forward`.
  - At 121.4 s the runner is flat on the floor (`R02-free\moving\actions-t121.40.png`).
  - Unit 49 at that time is in the stagger, then its procedural fall (`unit49-t121.40.png`).
- **`backward`: player 4, killed while backing off at 1.57 m/s at 119.60 s.** The state is
  `Slow/death_Backward`, as logged.
  - The free-cam shots (`R02-free\backward\`) show nothing, because the seeded camera ended up behind a
    pipe column.
  - There is no usable picture of this one. The choice and its inputs are in the log.
- **`reload` (player 1, 28.9–29.6 s), `throw` (player 0, 126.4–127.0 s), `melee` (player 0, first person,
  29.9–30.4 s, the destruction melee at 30.04 s) and `turn` (player 3, 12.9–13.6 s, a 174° standing turn
  with 0.03 m of travel).** All in `shots\R02`.
  - Unit 51 does not change these (see "Known gaps").
  - After the first frame of each sequence (the camera still blending in), the A and B images differ
    only by render noise: PSNR 44–55 dB for reload, 44–60 for throw, 49–65 for melee and 31–67 for turn.
    For comparison, the death sequences measure 13–41 dB.
- **Death choices and cost.** See "The reference round's kills" and "CPU cost" above.

### DBNO, crawl and revive: reference match R01 (`shotsR01`, free cam)

The run passed in 6.9 min. Player 4 goes down at 83.53 s, crawls at about 0.5 m/s until 96 s, and is
revived by player 1 at 100.75 s. The camera looks at the floor from below, so the characters show as
x-ray silhouettes.

- **`dbno` (83.4–85.4 s, 21 pairs).**
  - With actions, the standing `Entry_Oriented` clip (2.5–2.8 s) takes the player to the floor. At
    85.3 s, 1.8 s in, the body is a low shape near the floor (`R01dbnoactions-t85.30.png`).
  - Unit 49's procedural DBNO keeps a tall, kneeling figure (`unit49-t85.30.png`).
  - A/B PSNR: 29–39 dB.
- **`crawl` (88.0–89.5 s, 16 pairs).**
  - With actions, a compact body lies on its back with its knees up and plays the forward crawl cycle
    (`R01crawlactions-t88.50.png`).
  - Unit 49's figure is stretched out flat (`unit49-t88.50.png`).
  - A/B PSNR: 35–36 dB.
- **`revive` (97.7–102.3 s, 47 pairs).**
  - The get-up clip starts at 97.88 s: its 2.867 s phase marker falls on the 100.75 s event.
  - At 101.5 s the revived player is rising (`R01
eviveactions-t101.50.png`), while unit 49 is
    already in the live crouch (`unit49-t101.50.png`).
  - The two converge after the 0.3 s blend-out: PSNR 40 dB at 102.1 s, against 32–35 dB during the clip.
- **Death choices on this round.**
  - 82.65 s: crouched headshot from the front → `Head/Cr_Front` (lands at 145° for "away" at 180°).
  - 97.17 s: backing off at 1.94 m/s → `Slow/death_Backward`.

### Death from behind and a DBNO death: another Outback match (`shots\1125-R06`, free cam)

The reference match has no kill from behind, so this run uses round 6 of the 2026-11-25 Outback match
(`Match-2026-11-25_20-45-00-22976-R06`). The map is in the cache copy; the run passed in 3.7 min.

- **`back`: player 5, crouched, P90 headshot from behind at 117.10 s, standing still.** Shot over
  117.0–118.6 s (17 pairs).
  - The state is `Head/Cr_Back/Crouch/StandingStill/Bullets`, and the chosen variant lands at 11° for
    "away" at 20°: the body pitches forward, away from the shooter.
  - At 117.8 s the body is down on the floor (`1125-R06\back\actions-t117.80.png`). Unit 49 is still
    upright at that time (`unit49-t117.80.png`).
  - A/B PSNR: 33–37 dB.
- **`dbnodeath`: player 0, down, finished at 107.51 s.** The state is `Back/Incapacitated`, as logged.
  The seeded free camera faced a wall (A/B PSNR 61–78 dB), so there is no usable picture of it. The
  Incapacitated Back clip starts on the DBNO idle pose (measured), so the hand-over from the DBNO pose is
  covered by the unit test.
- **In-app cost.**
  - The pairs at 110 s, with one dead body, gave 0.804 / 0.781 ms per 10 characters with actions against
    0.684 / 0.686 ms for unit 49.
  - The same window headless (`h3`, 110–116 s) costs 0.022 ms per death-clip call against 0.030 for
    unit 49's death, with the live path unchanged.
  - The second pair differed by 0.1 ms. So the same window was measured again with 4 pairs
    (`shots\1125-R06-cost`):
    - actions: 0.793, 0.501, 0.579, 0.690;
    - unit 49: 0.552, 0.542, 0.553, 0.707.

    Pairs 2–4 average 0.590 ms with actions against 0.601 ms for unit 49. Only the first value, which is
    always an actions run, stands out, so the earlier gap was machine noise.

### An explosion and a shotgun kill: the same match, round 2 (`shots\1125-R02`, free cam)

The reference match has no explosion or shotgun kill, so these come from round 2 of the 2026-11-25 match. The
run passed in 3.2 min.

- **`explosion`: player 6, standing, moving at 1.22 m/s, killed by an explosion from the right at
  56.73 s.**
  - The state is `Right/Explosion`. The chosen variant lands at −93° for "away" at −115°.
  - The body falls straight below the seeded free camera, behind the HUD's player bar. Only an arm or
    the head shows at the bottom edge (A/B PSNR 31–45 dB), so the pictures do not show the fall's
    direction.
- **`shotgun`: player 5, standing, killed by a shotgun from the front at 91.60 s.** Shot over 91.5–92.9 s.
  - The state is `Front/Shotgun`. The variant lands at 177° for "away" at −179°.
  - At 92.3 s the body lies on its back near the camera, thrown away from the shooter in the doorway
    (`1125-R02\shotgun\actions-t92.30.png`). Unit 49 is still upright at that time
    (`unit49-t92.30.png`).
- **An explosion on a down player at 84.59 s.** The state is `Back/Incapacitated`.
  - The viewer checks the down state before the cause. The machine's explosion groups sit under
    `Stand_and_Crouch`, so it has no explosion clip for a player who is down.
  - The branch order inside the machine is not decoded, so this order is the viewer's reading.
- **In-app cost at 60 s (one dead body).** Actions measured 0.723 and 0.535 ms per 10 characters, against
  0.580 and 0.565 ms for unit 49. Again only the first value stands out.

### Frame-cost gates (`24-engine`, `46-frame-cost`, thresholds unchanged)

The game (`RainbowSix.exe`) ran on this machine for the whole session and loaded the GPU. Evidence is
under `%TEMP%\r6-e2e\51\gates\` (TEMP redirected, `R6_46_TAG=u51`) and `%TEMP%\r6-e2e\51\ab\`.

- **`46-frame-cost` passed.** The stress scene's per-pass profile puts `sys:characters` at 0.00 ms CPU: the
  scene has no characters, so nothing in this unit runs there.
- **`24-engine`: the mock map and context-loss tests passed. The stress scene failed its 58 fps floor**
  (aerial orbit 34.1 and 46.4 fps, run and retry).
- **A/B against the base.** The stress test was run alone, interleaved base (`phase4-actions`, b307644) /
  head (2421c70), twice. Base and head both fail:

  | Run    | Aerial orbit fpsAvg | Street fpsAvg | Inside fpsAvg | Synced ms/frame (aerial / street / inside) | Draws (aerial) | Triangles (aerial) |
  | ------ | ------------------- | ------------- | ------------- | ------------------------------------------ | -------------- | ------------------ |
  | 1 base | 25.5                | 31.0          | 42.5          | 23.1 / 24.2 / 19.0                         | 1216           | 9,895,094          |
  | 1 head | 25.5                | 32.5          | 41.8          | 24.4 / 22.9 / 18.7                         | 1219           | 9,895,386          |
  | 2 base | 42.4                | 32.7          | 52.5          | 18.5 / 17.6 / 14.1                         | 1218           | 9,894,954          |
  | 2 head | 41.5                | 49.0          | 62.3          | 16.2 / 16.0 / 11.9                         | 1217           | 9,895,382          |
  - The fps follows the machine load. The aerial view moves from about 25 to 42 fps between rounds, on
    both sides. That swing is larger than any base/head gap, and in round 2 the head is the faster side
    in two of three views.
  - Draw calls and triangles match within the orbit's camera phase. The street and inside views differ
    by at most 2 draws (1271–1273, 879–881), with no pattern by side.
  - So this unit does not change the stress scene's cost. The gate still needs a re-run on an idle
    machine.

## Decisions

- **Select by the game's machine, feed it from the replay.**
  - The branches, thresholds and variables come from the death machine itself (see "Findings").
  - Every input with a replay counterpart is fed from it (the table in "What was built").
  - Inputs with no counterpart are left at the branch the replay implies: `HitReaction_ShootingType`,
    `PawnRappel_Stance` and `Is_China` are not used, and the special branches are never entered.
- **Hit zone: head or the default group.**
  - The replay has `headshot` and nothing else about where a shot landed.
  - A non-headshot takes the zone the game uses most for an unknown hit: the standing `UpperBody_Randomized`
    group, or `Chest` when crouched. This is a guess at the zone, not data.
  - The leg and arm groups are not packed (10 clips): nothing in the replay could pick them.
- **The variant inside a random group: away from the killer, then a hash.**
  - The game picks at random with equal weights, so no replay can show which clip it played.
  - The viewer narrows the group to the variants whose measured landing is within 35° of the best match
    for "away from the killer". It then picks one by a stable hash of the victim and kill time, so seeks
    and replays agree.
  - The narrowing is a viewer choice. It only matters in groups whose clips land in every direction
    (explosion, standing random). The crouched directional groups already land away from the shot by
    design.
- **The clip holds its last frame; no ragdoll.**
  - The game hands over to a ragdoll at some point. The death clips end lying on the ground (Hips below
    0.3 m), so the viewer holds the last frame.
  - The procedural fall of unit 49 remains only when the library has no death table (v2) or no clip
    matches.
- **The weapon drops procedurally.** The death clips carry no weapon bone. The weapon follows the right
  hand for 0.3 s, then settles over 0.4 s on the floor beside the final hand position, oriented by the
  landing.
- **DBNO entry: `Entry_Oriented` by stance.**
  - The game has two families: the plain `DBNO` entry by hit side, and `Entry_Oriented` by entry posture.
    `PawnIncapacitated_Type` chooses between them, and the replay does not record it.
  - All 20 `Entry_Oriented` clips end on the DBNO idle pose, so idle and crawl follow without a pop. Most
    of the plain entries end on the belly.
  - The variant among the five per stance is picked by hash.
- **Crawl by the game's sectors, looped on replay time.**
  - The DBNO machine switches crawl states at Move_yaw ±45° / ±135°, so the viewer plays one clip per
    quadrant. The game's transition blend time is not decoded, so a ±10° crossfade stands in for it.
  - The clips are authored in place, and the feet slide too little to measure a speed. So the cycle runs
    at the clip's own rate on replay time, and fades in between 0.1 and 0.35 m/s. The replay's DBNO
    players crawl at about 0.5 m/s.
- **Revive aligned on its phase-3 marker.**
  - The replay records only the completed revive (the `revive` event).
  - The revived player's clip is 4.0 s with phase markers 0 / 0.133 / 2.867 / 4. Its third marker is
    placed on the event, and the remaining 1.13 s plays as the get-up. That alignment is the guess.
  - The reviver's own clip (`_Master`) is not played: the reviver's interaction has no start event in the
    replay.
- **Reload, throw, vault, first-person melee, turn in place: not added.** These goals need either a
  trigger the replay does not have or clips that do not exist. The details are in "Known gaps". Nothing
  was invented for them.
- **A/B switch.** `characters.animActions(false)` restores unit 49's exact path. The e2e spec shoots both
  at the same seek-exact time.

## Contract changes (additive)

- `packages/shared/src/contracts/animation.ts`:
  - `AnimActionKind` gains `dbnoEntry`, `dbnoIdle`, `dbnoCrawl` and `revive`;
  - `AnimActionClip` gains optional `posture`, `dir` and `state`;
  - new `AnimDeathCause`, `AnimDeathPosture`, `AnimHitSide`, `AnimHitZone`, `AnimDeathMotion`,
    `AnimDeathClip` and `AnimDeathParams`;
  - optional `AnimLibrary.deaths` and `deathParams`.
- `ANIM_LIBRARY_VERSION` = 3 (`packages/forge`).
  - The main process rebuilds a cached v2 library as stale.
  - The renderer still reads v2: no `deaths`, so it keeps unit 49's DefaultDeath and the procedural DBNO.
- `directionWeights` (renderer, `animLoco.ts`) is now generic over `{ dir: number }`. The existing calls
  are unchanged.

## Integration needs

`bun run check-owned 51 --base phase4-actions` passes: all changed files are unit 51's. Three changes touch
code that earlier units wrote, and the coordinator should know about them:

1. **`packages/forge/src/animation/locomotion.real.test.ts`** (unit 49's test, now in unit 51's paths).
   The assertion "the library has exactly one action" becomes "exactly one `death` action", because v3
   adds the DBNO / revive actions.
2. **`features/characters/animLoco.test.ts`** (unit 49's test). The library-poll test now replaces the v2
   library with a v3 one (`deaths: []`), and expects one more fetch, then none. The poll re-reads a
   library that has locomotion but no `deaths`, so a v2 library in the renderer is replaced once the main
   process has rebuilt v3.
3. **`features/characters/index.ts`** (frame loop, a shared file in unit 51's paths). The changes:
   - `animatePose` gets `death` / `down` in its context and an `info` object;
   - `CharactersStats.animActions` (`{ death, down }`) is new;
   - the test hook `characters.animActions` is new.

   Unit 49's call order is otherwise unchanged.

Other notes:

- **New import.** `animActions.ts` imports `@r6/game-data` (`weaponByHash`, `weaponType`) for the kill
  weapon's class. The package is already a dependency of `apps/desktop` and is used by other renderer
  features. No new dependency.
- **After the merge,** a cached v2 animation library is rebuilt on the first real round: version
  mismatch = stale, about 0.7 s once the characters are ensured. Until the renderer's next locomotion
  fetch (20 s apart, 3 per round), unit 49's death and the procedural DBNO play.
- **Units 47 and 50** did not touch characters. Nothing of theirs was touched here.

## Known gaps

- **Blend tree (goal 1): partly decoded, not used.**
  - The locomotion machine's direction samples (45° / 90° steps, linear between neighbours) match what
    unit 49 does.
  - The speed blends run on a normalised 0–1 parameter. Its mapping from `PawnSpeed_Speed` sits in remap
    nodes whose types are not identified, so walk / run / sprint still use the measured clip speeds.
  - The sprint gate (3.55 m/s) is found, but the compare operator is not identified, so it is not used.
  - No sync groups were found.
- **Aim (goal 2): not driven from the clip.** The pitch sweep's hand angles are measured per tick
  (−78° … 58°). The game's pitch → time mapping is a blend parameter that is not decoded, and the curve
  is not linear. Aim pitch and yaw stay procedural on the clip spine.
- **Hit zone.** Only head versus other. Leg and arm deaths cannot be selected.
- **Variant choice.** The game's random pick cannot be reproduced. The viewer's "away from the killer +
  hash" rule is a heuristic.
- **Explosion deaths** are selected by the explosion's side relative to the victim. That is the killer's
  position, not the charge's, because the replay's kill gives only the killer. Gas and fire kills are
  treated as bullets.
- **Killed while down** plays `Incapacitated` Back. The Front clip starts on the belly pose, which the
  viewer's DBNO never shows.
- **Revive.** The start of the revive is inferred from its completion (phase-3 alignment). The reviver
  keeps their live pose.
- **DBNO crawl speed.** The crawl clips are in place, so the cycle rate is the clip's own and not tied to
  the replay's speed. The replay's foot targets are not used while down. Exact crossfade times between
  crawl states are not decoded.
- **Crawl during the entry.** The entry clip (2.5–3.0 s) plays to its end before the crawl can fade in.
  On R01 the down player already moves at 0.2–0.6 m/s from 1 s after going down, so the body slides
  during the entry. The game may cut the entry short when the player starts crawling; that transition is
  not decoded.
- **Reload (goal 5).**
  - The replay has reload events, and the reload machine `0x3465065302` has the clips. But the clips'
    hands move relative to their own weapon bone, and how the weapon attaches during the reload (which
    hand, which offsets) is not solved.
  - Playing the arms without the weapon would separate the hands from the gun, so reload stays
    procedural.
- **Throws (goal 5).** `ThrowHigh` / `ThrowLow` exist, but they have no release marker. The replay's
  gadget `throw` events are projectile spawns, which cannot be told apart from launcher rounds. No
  throw is played.
- **Vault (goal 5).** There is no vault trigger in the replay.
- **First-person melee (goal 6).**
  - The weapon state machines' arms clips were not mapped to a melee state.
  - Unit 43's first-person swing stays, so the `melee` sequence is unchanged A/B.
  - Melee misses are not recorded in replays anyway.
- **Turn in place (goal 7).** The locomotion machine has no standing turn-step clips; the ones listed by
  unit 49 are slope additives. The standing idle still rotates with the body yaw.
- **Prone lean.** The prone lean clips exist, but the replay's lean cannot tell prone-belly from
  prone-back lean (no belly/back flag), so they are not used.
- **Deaths ignore world geometry.** A clip that travels (up to 1.82 m, median 0.23 m) can pass through a
  wall or off a ledge, because the game's ragdoll collision is not reproduced.
- **Stress-scene gate on an idle machine.** `24-engine`'s stress scene failed its fps floor on this
  loaded machine, for the base as much as for this branch (see "Frame-cost gates"). It has not been
  confirmed on an idle machine.
- **Hub videos.** `<game>\videos\ui\*.webm` (12 files) contains no third-person death, DBNO, reload,
  throw or turn to compare against. They show empty map backdrops, one operator bundle pose, and
  first-person esports footage. Contact sheets are in `%TEMP%\r6-e2e\51\hub\`.
