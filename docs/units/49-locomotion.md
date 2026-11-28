# Unit 49: locomotion (`locomotion`)

Tier-2 operators now move with the game's own clips instead of the procedural rig:

- idle, walk, run, sprint, strafe and backpedal; crouch idle and 8-direction crouch walk; prone idle and
  4-direction crawl;
- the standing death (`DefaultDeath`, `0x6C3254DD`, 0.67 s), handed over to the procedural fall.

The replay drives the clips: velocity, stance and the game's own foot positions (the replay's foot IK
targets). Aim, lean and flinch stay procedural on top of the clip body. The feet are solved onto the
replay's feet, so IK stays as a correction layer.

The blend-tree parameters of the locomotion graph are **not decoded**. The clips are picked from the
graph's clip references and placed by **measured** speed and direction, which is the brief's fallback.
Thresholds between gaits are therefore the clips' own measured speeds, not the game's values (see
"Decisions" and "Known gaps").

Base `phase4-close` (e5bc355); branch `t3/49-locomotion`.

## What was built

### Forge: the locomotion table and the library build (`packages/forge/src/animation/`)

- **`locomotion.ts` (new).**
  - `LOCO_TABLE`: the 24 cycles and idles (set, gait, nominal direction, uid). `ACTION_TABLE`: the death
    clip. Ids of the machines they come from: locomotion `0x3962EA2216`, death `0xBD168A539`.
  - `measureLocoClip(rig, clip)` samples an in-place clip on a skeleton. It returns:
    - speed and direction, from the slide of the planted foot (frames within 2.5 cm of the foot's
      lowest point);
    - `lead`, the normalised time where the left foot is furthest ahead along the travel direction;
    - `ground` (the lowest joint) and the Hips height.
- **`library.ts`.**
  - `ANIM_LIBRARY_VERSION` 1 → **2**; the main process sees a cached v1 library as stale and rebuilds it.
  - The build packs the table's clips and re-measures each one on the reference rig: Thermite (hero
    `423855929`, bind Hips 1.01 m), through `heroPoseRig` and `forgeAnimSource().rig()`.
  - It writes `locomotion[]` (speed, direction, lead, lift), `actions[]` and `reference.hips`.
  - **Lift:**
    - standing and crouched clips put their lowest joint where the standing idle has it;
    - crawl cycles take the prone idle's Hips height (they sit about 0.25 m lower in their root).
  - The new build: 46 clips, 1,666,868 bytes, about 1 s; 24 locomotion entries, 18 of them referenced
    by the locomotion machine.
- **`cli.ts`.** `character anim loco` prints the reference, the stats, each locomotion entry and the
  actions.

### Renderer (`apps/desktop/src/renderer/src/features/characters/`)

- **`animLoco.ts` (new).**
  - **Foot phase.**
    - `footMarks(round, player)` finds the alternating foot-lead extremes in the replay's foot IK track:
      the maxima and minima of `(left − right) · travel direction`, with parabolic refinement. It needs a
      foot split of at least 0.08 m and a speed of at least 0.35 m/s; results are cached per round.
    - `footPhase(marks, t)` interpolates the cycle phase between two marks (half 0 = left lead). It is
      seek-exact.
    - Without marks (standing, or a stride outside 0.1–0.9 s), the phase is integrated by distance over
      the blend's stride. The state is `DriveState.phase`.
  - **Selection.** `setBlend` picks by speed and direction:
    - idle → first gait by `smoothstep(0.1, 0.5·s₁, v)`, then linear between the gaits sorted by speed;
    - each gait split between its two nearest directions, wrapping through ±180°;
    - a single-direction gait (sprint) only within 45° of its direction.

    The stance sets are weighted stand (1−c)(1−p), crouch c(1−p) and prone p, from the drive's smoothed
    crouch and prone. Each cycle plays at `frac(lead + phase) · duration`, so every blended cycle steps
    with the replay's feet. Idles loop on replay time.
  - **Sampling.** `sampleBlend` blends local rotations (weighted, normalised) and runs FK over the
    canonical bones and their ancestors only.
  - **Operator size.** `sizeRatio`: the operator's bind Hips over `reference.hips`, clamped to 0.7–1.4.
    It scales root motion, the lift and the speed lookup.
  - **`dressPose`.** Puts aim, lean and flinch on the clip body with the procedural rig's split along the
    spine chain:
    - yaw, pitch and roll are cumulative per bone (Spine … Head), applied about each pivot;
    - the arms hold the weapon by the procedural `holdWeapon` IK in the aim frame;
    - the legs use two-bone IK onto the replay's feet (or the clip's own feet, kept above the floor);
    - the knee pole comes from the clip's knee, and the hips drop by up to 0.12 m when a target is out
      of reach.
  - **`deathPose`.** The DefaultDeath clip, whole body, blended in from the live pose over 0.15 s, with
    the held weapon riding the right hand. Then `fallPose` (the procedural fall, rig.ts) continues from
    the clip's last pose. Deaths while lying down and DBNO stay procedural. DBNO is blended over the
    locomotion pose with the procedural `solveDbnoPose`.
  - **`animatePose`.** The entry point. It returns null (→ procedural `solveRig`) without a ready
    library with locomotion, without a skeleton bound to the clips, or when switched off.
  - **`LocoLibraryPoll`.** Fetches the library for locomotion on a real round, once its characters are
    loaded, at most 3 times per round, 20 s apart. A missing library is a console 404. A library without
    locomotion (v1, being rebuilt) is re-read the same way. Mock rounds never fetch here.
  - **`animLocoHook` / `locoStats`.** The A/B switch and cost counters (e2e hook `characters.animLoco`).
- **`rig.ts`.**
  - The fall of `solveDead` moved into the exported `fallPose(sk, inp, base, deadFor)`, so the death clip
    can hand over to it. `solveDead` behaves as before.
  - `solveDbno` is exported as `solveDbnoPose`.
- **`drive.ts`.** `DriveState` gains `phase` (cycle phase) and `dt` (last drive step).
- **`anim.ts`.**
  - The sampling helpers (`Binding`, `bindingOf`, `qmulInto`, `qrotInto`, `sampleRotInto`,
    `samplePosInto`) are exported.
  - `AnimLibraryStore.poll(now, force?)` and `load(keep?)` gain optional arguments: a forced re-read
    keeps the current library unless a valid one replaces it.

### Tests

| File                                                   | Covers                                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/forge/src/animation/locomotion.test.ts`      | Speed, direction, lead and ground from a synthetic two-foot cycle; wrap; table invariants (4 tests).                                                                                                                                                                                                                  |
| `packages/forge/src/animation/locomotion.real.test.ts` | `R6_REAL` only. The real build packs every table clip; measured speeds within 0.25 m/s of the table; reference Hips 1.01.                                                                                                                                                                                             |
| `features/characters/animLoco.test.ts`                 | Direction and speed blending; foot phase on a mock round's IK track; feet on the replay targets within 1 cm with the weapon held; distance phase; size ratio; aim; death clip then fall; fallbacks; DBNO; the library poll: real rounds only, after characters load, bounded, and re-reading a v1 library (10 tests). |
| `apps/desktop/e2e/49-locomotion.spec.ts`               | `R6_REAL` only. A/B screenshot sequences 0.1 s apart (clips vs procedural at the same seek-exact time) and the in-app cost.                                                                                                                                                                                           |

## Findings (numbers)

### The clips (reference rig, as measured by the build)

| Set    | Gait   | Directions      | Speed (m/s) | Cycle (s) | Lift (m) |
| ------ | ------ | --------------- | ----------- | --------- | -------- |
| stand  | idle   | –               | 0           | 0.03      | 0        |
| stand  | walk   | 0, 90, 180, −90 | 0.93–1.02   | 1.07      | ≤ 0.006  |
| stand  | run    | 0, 90, 180, −90 | 2.13–2.25   | 0.67–0.80 | ≤ 0.016  |
| stand  | sprint | 0               | 3.92        | 0.67      | 0.005    |
| crouch | idle   | –               | 0           | 3.83      | −0.003   |
| crouch | walk   | 8 (45° apart)   | 0.65–1.41   | 1.00      | ≤ 0.037  |
| prone  | idle   | –               | 0           | 1.00      | 0.038    |
| prone  | crawl  | 0, 90, 180, −90 | 0.33–0.54   | 1.00      | 0.29     |

- The measured directions are within 3° of the nominal ones, except the forward crawl (−9°).
- Full uids and the variants not picked are in `docs/research/animation.md`, "Locomotion, death and aim".

### Planted-foot drift

The world position of a foot while the replay says it is planted. This is measured headless on the real
round: all 9 players, 10–70 s, 60 fps.

- A contact is a stretch where the replay's foot moves slower than 1 m/s while the body moves faster
  than 0.5 m/s.
- The value is how far the posed foot moves in world space during the contact (cm per contact).

| Pose source               | Mean | p90  | Max   | Slide (cm/s) |
| ------------------------- | ---- | ---- | ----- | ------------ |
| Replay targets (the game) | 5.8  | 10.1 | 29.3  | 33.5         |
| Procedural (before)       | 7.7  | 13.2 | 88.9  | 45.3         |
| **Clips + IK (after)**    | 6.0  | 10.3 | 35.6  | 35.4         |
| Clips without IK          | 20.0 | 34.1 | 131.9 | 119.6        |

- n = 210 contacts.
- The replay's own targets drift 5.8 cm per contact: its feet are sampled about every 35 ms and
  interpolated, which is the floor for any pose that follows them.
- After, the drift is within 0.2 cm of that floor; before, it was 1.9 cm above it, with 89 cm spikes.
- The clips alone slide 3.4× more, because the replay's speed and the clips' speeds differ. So foot IK
  stays as the correction layer.
- With a stricter contact (< 0.4 m/s) there are only 8 contacts: replay 2.0, procedural 2.6, clips 2.0
  cm.

### CPU cost

- **Headless (bun harness, same round, about 6.5 drawn characters per frame):**
  - clip pose 0.044–0.047 ms per character, about **0.45 ms per frame for 10 characters**;
  - the procedural rig is about 0.014 ms per character;
  - 100 % of the characters were clip-posed.
- **In the app** (e2e, live play from 12 s for 6 s, overhead view, machine shared with other units):
  - 690 calls, 59.3 ms → **0.086 ms per character, 0.86 ms per 10 characters**;
  - all 9 players on tier 2.
- The cost is dominated by sampling the blend: up to 6 clips per character (two sets in a stance
  transition × two gaits × two directions) and FK over 35–40 bones.

### The round (Outback R02)

- Kills at 53.2 s (player 6), 119.6 (4), 120.7 (5), 122.0 (8) and 137.9 (7).
- No DBNO and almost no prone.
- Crouch walking up to 2.5 m/s: players 1 and 4, about 11–20 s.
- Sprinting in the preparation phase: 3–5 m/s at about 11 s.
- Aim pitch while sprinting (whole round): median −0.09 rad, p10 −0.30. Crouch walking: median −0.10,
  p10 −1.08.

## E2E evidence

All files are under `%TEMP%\r6-e2e\49\`. The HUD shows player names, so nothing is in the repo.

- **Real-data A/B: `49-locomotion.spec.ts`.**
  - Run with `R6_REAL=1`, `R6_SHOTS_ROUND` set to the Outback R02 round and `R6_SHOTS_CACHE` set to
    `%TEMP%\r6-e2e\49\assets` (a copy of the phase-4 verify cache). Passed.
  - Output: `shots\{run,crouch,death}\{clips,procedural}-t<time>.png` (8 + 8 + 13 pairs) and
    `shots\log.txt`.
  - The app rebuilt the cached v1 library to v2 and loaded it after 5.5 s.
  - **`run` (player 0, 10.9–11.6 s, follow cam).**
    - With clips, the runners in the corridor have a running stride with the knees lifted, their weapons
      still held by the IK hold, and the clip cycles synced to the replay's foot strikes.
    - The sprinters lean well forward. That is the game's sprint clip plus the replay's look-down pitch:
      the player beside the camera is at 5.0 m/s with pitch −0.44 rad at 11.5 s.
    - Procedural: upright, short strides.
  - **`crouch` (player 4, 11.7–12.4 s).**
    - With clips, the two crouch-walkers are in a deep squat.
    - Procedural: barely lowered, walking almost upright (for example `crouch\clips-t12.00.png` vs
      `crouch\procedural-t12.00.png`).
  - **`death` (player 5, killed at 120.7 s, 120.6–121.8 s).**
    - The clip stagger: the left leg steps up to 0.27 m off the ground while the right foot stays planted
      at the idle's ankle height (0.103 m), and the torso folds forward.
    - At 0.67 s the procedural fall takes over from the clip's last pose, and the weapon drops. At
      121.8 s the body is still going down: knees on the ground, torso at about 45°.
    - Procedural: a collapse from standing, already lying flat at 121.8 s. With the clip, the body reaches
      the ground about 0.6 s later.
  - **In-app cost:** see "CPU cost".
- **Headless pose sheets:** `harness\sheet_p0_10.9_12.png` (run), `harness\sheet_p4_11.6_12.7.png`
  (crouch) and `harness\sheet_p5_120.5_122.png` (death). Each has a procedural row over a clip row, in
  side, front and top views.
  - They were made with a scratch harness, which is not committed. It reuses the renderer modules with
    the real round, the CLI-built library (`lib\anims`) and real operator skeletons.
  - The drift and headless CPU numbers above come from the same harness (console output).
- **Unchanged-threshold gates:** `e2e-24-46.log`, `e2e-24-45.log` and `e2e-base-ab.log`. Thresholds were
  not touched.
  - `46-frame-cost.spec.ts`: "stress scene: per-pass frame cost" passed. The CPU-profile and real-round
    tests are skipped without their flags.
  - `24-engine.spec.ts`: "mock MapScene …" and "WebGL context loss → restore" passed twice.
  - `24-engine.spec.ts` › "stress scene … holds 60 fps": **not passing on this machine right now, at base
    either.**
    - The game itself was running throughout (since 19:32) and used 78–81 % of the GPU.
    - This branch measured aerial 41.9, 31.4 and 21.1 fps (≥ 58 required).
    - The same test with the base `characters/` files (checked out from `phase4-close` into this tree,
      then restored) measured 16.0 fps.
    - The stress scene has no characters: its profile shows `sys:characters` at 0.00 ms CPU, so none of
      this unit's code runs there. It needs a re-run on an idle GPU.
  - `45-animations.spec.ts` › mock round: **fails at base too, the same way.** It expects `animLibrary`
    `'idle'` before the injected melees, but the mock round has had melee events of its own since unit
    35 (`mockDestruction`). So unit 45's melee-gated fetch loads the mock library on the first frame
    (`'ready'`).
    - Base `characters/` files: same failure.
    - This unit's locomotion fetch never runs on a mock round (unit test).

## Decisions

- **Selection by measured slide, not by the graph.**
  - The locomotion machine `0x3962EA2216` lists its directional cycles as clip runs.
  - The thresholds and sync groups are reflection-serialised objects (type hashes, GUIDs) that are not
    decoded.
  - Each referenced clip was sampled on the reference rig and classified by Hips height, foot slide and
    loop error. The table was written from that, and the build re-measures speed, direction and lead.
- **Phase from the replay's feet.**
  - The replay records where the game put each foot. Syncing every blended cycle to those foot strikes
    is what keeps the clip feet under the IK targets without sliding.
  - It stands in for the game's foot-phase sync groups (not decoded).
- **Aim and lean stay procedural on the clip body.**
  - The aim pitch sweep (`MasterPitchSweep_Ready_Default_Handgrips`, `0x224C47D2FF`) is identified, but
    its tick ↔ pitch mapping and its additive base are not decoded.
  - No standing lean clip is named.
  - The procedural spine split is applied as increments on top of the clip spine, so the clip's own
    torso motion stays.
- **The weapon stays on the procedural IK hold in the aim frame.** The clips' hand paths are relative to
  their own weapon, and the hold matches the first-person sight line (unit 43).
- **Death: only `DefaultDeath`.**
  - The directional deaths (Front / Back / Left / Right pairs, hit-location variants) are selected by
    graph parameters that are not decoded.
  - DefaultDeath is the game's stagger before its ragdoll; the procedural fall plays that part here.
- **Lying deaths, DBNO and prone-on-back stay procedural.**
  - The `Prone` / `Prone_Back` deaths exist, but the replay's stance does not tell belly from back.
  - The DBNO crawl cycles were not identified.
  - This round has no DBNO to check against.
- **Crouch melee:** the standing melee clip on the upper body over the crouch-clip legs (unit 45's
  layer, unchanged). The melee machine has no crouch swing.
- **Library fetch.**
  - Unit 45 fetches the library only for rounds with a melee event, and that stays.
  - Locomotion adds a bounded per-round fetch once the round's characters are loaded, because the main
    process builds the library right after it ensures them. This is the decals / fx pattern: each miss is
    one console 404.
- **Mock.** The mock library (`animMock.ts`, unchanged) has no locomotion, so mock e2e stays procedural
  and its screenshots are unchanged.

## Contract changes (additive)

- `packages/shared/src/contracts/animation.ts`:
  - new `AnimLocoSet`, `AnimLocoGait`, `AnimLocoClip`, `AnimActionKind` and `AnimActionClip`;
  - optional `AnimLibrary.locomotion`, `actions` and `reference`.
- `ANIM_LIBRARY_VERSION` = 2 (`packages/forge`). Cached v1 libraries are rebuilt by the main process
  (version mismatch = stale).
- `AnimBuildSource.rig?()` (optional) in the forge library build.

## Integration needs

`bun run check-owned 49 --base phase4-close` flags one file:
`apps/desktop/src/renderer/src/features/characters/index.ts`. The edits there are small hooks:

1. The import of `animatePose`, `animLocoHook`, `footMarks`, `footPhase` and `LocoLibraryPoll` from
   `./animLoco`.
2. `CharactersStats.animLoco` (characters posed by clips this frame) and its per-frame counter.
3. The test hook `characters.animLoco` → `animLocoHook` (A/B switch and cost counters).
4. In the frame loop, before `solveRig`: on tier 2, `animatePose(view.skeleton, input, { store:
   animLibrary, time: t, phase: footPhase(footMarks(round, p.index), t), st })`. A null result falls back
   to `solveRig` as before; the melee layer still runs after it.
5. After unit 45's melee-gated `animLibrary.poll()`, which is unchanged:
   `this.locoPoll.poll(animLibrary, round, this.loaded.size > 0)`.

Nothing in unit 48's files (`materials`, `textures`, `assets`, `effects`, `character`, `proxy`, forge
`character/**`) was touched.

For the coordinator:

- Re-run `24-engine.spec.ts` › stress scene on an idle GPU.
- Decide on the pre-existing `45-animations.spec.ts` mock assertion (see "Known gaps").
- After the merge, a cached v1 animation library is rebuilt on the first real round (about 1–5 s once
  the characters are ensured). The renderer picks it up on its next locomotion fetch (20 s apart, 3 per
  round); until then the procedural rig plays.

## Known gaps

- **Gate status: `24-engine.spec.ts` › stress scene (holds 60 fps).** It is unverified here: the game
  was using the GPU, and base and branch failed alike (16.0 vs 21.1–41.9 fps; see "E2E evidence"). It
  needs a re-run on an idle machine.
- **`45-animations.spec.ts` › mock round** fails at base (`'ready'` vs `'idle'`, because the mock round
  has melee events). The assertion belongs to unit 45 and was left as is: either the spec drops it, or
  the mock round's melee events stop counting.
- **Blend parameters guessed by metadata.** The walk / run / sprint thresholds are the clips' own
  measured speeds. The game's thresholds, its blend curves and its sync groups are not decoded.
- **Aim from the clip sweep.** The sweep's mapping is not decoded, so aim pitch and yaw are procedural on
  the clip spine.
- **Lean.** There are no standing lean clips. The prone machine's `ProneBelly/BackLean*` clips are not
  used.
- **DBNO.** The down-and-crawl clips are not identified, and the round has no DBNO. DBNO stays procedural,
  blended over the clip pose.
- **Prone.**
  - Prone-on-back is not distinguishable in the replay, and lying deaths stay procedural.
  - Prone is rare in the round; the crawl clips are verified on sheets only.
- **Death.** Only DefaultDeath plays; the directional and hit-location deaths are not selected.
- **Reload, gadget throw and vault.**
  - Reload has a replay trigger, but the clips' hand path is relative to their own weapon. It stays
    procedural.
  - Throw and vault have no clips or triggers wired.
- **First-person melee from the weapon state machines' arms clips: not done.** The viewmodel swing stays
  unit 43's.
- **Turn in place.** The turn-step clips (`0x3257C562BC` …) are not used: the idle stands still while the
  body yaw turns.
- **Speeds above the sprint clip.** At 5 m/s (above the clip's 3.92), the sprint plays at the replay's
  stride rate through the foot phase.
- **Mock.** The mock library has no locomotion; clip locomotion is only exercised on real data and in
  unit tests.
