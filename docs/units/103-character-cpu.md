# Unit 103: character CPU

Every frame, every player was posed: clip sampling, the 3P aim, reload, melee and shield layers, and then the bone
writes, the skin matrices and the bone-texture upload. That happened for all ten players wherever the camera
looked. The frustum cull (`characters/cull.ts`, unit 46) only skipped the draw. Bones were also re-uploaded on
paused frames and for bodies that had stopped moving. This unit skips that work where nothing can show it, and
adds a lower animation rate for small players as a lever for low-end machines.

## What changed

### The pose skip (`characters/poseSkip.ts`, `characters/index.ts`)

A pose is a pure function of replay time, except for the state that `characters/drive.ts` carries between
frames: the gait phase, the stance and lean smoothing, and the cycle phase of the clip locomotion
(`DriveState.phase`, unit 49). A skipped player runs only the step of that state:

- `stepDrive` (`drive.ts`): the first half of `drivePlayer`, which now calls it. It advances the dt, gait and
  smoothing, and returns the speed and direction of travel.
- `advanceLocoPhase` (`animLoco.ts`): what `animatePose` → `locoPose` does to the cycle phase, without sampling a
  clip. `locoPose` and the step share one function (`locoStep`), so the two paths cannot drift apart.

On the frame a skipped player is shown again, it is posed exactly as the every-frame path poses it. The unit test
compares the two to the last bit, over 2 s off screen and over the animation rate. It also checks that leaving
the state behind (as a hidden player does) gives a different pose, so the test can fail.

A player is skipped when its sphere is outside the main view, or when the animation rate says so. Some players
are never skipped (`mustPose`):

| Never skipped                                         | Why                                                                                             |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| the followed player                                   | the viewmodel and first-person state read its drive                                             |
| a player whose muzzle-flash sprite shows              | fx draws the game's flash mesh and the muzzle light at the sprite (`fx/muzzle.ts`)              |
| any player in a static shadow-map refresh frame       | the sun shadow map is static and re-rendered with every character in it (`engine/mapSystem.ts`) |
| any player while the minimap draws a live 3D pass     | `minimapIcons` or `minimapTiles` off: the minimap draws the characters                          |
| a downed or reviving player                           | the DBNO entry and revive-out blends read the live locomotion pose, which advances the phase    |
| a body less than max(3 s, the death clip) after death | the death clips blend the live pose until about 0.7 s                                           |

Other consumers read no pose: aim indicators and kill lines use the replay eye, the minimap draws icons from the
snapshot, and the engine's raycasts only hit the map. The sun-bounce relight hides everything outside the map.

**Off the view (`charPoseCull`, on).** The test is the draw cull's sphere (`CULL_SPHERE`, 2.4 m around the hips),
plus `POSE_CULL_MARGIN_M` (0.25 m), against the main camera's frustum. The frustum is widened on screen by the
name tag (72 CSS px with tags on, 16 px without), so a tag of a skipped player never reaches into the view. A unit
test sweeps positions and yaws to check that a skipped character is never one the draw cull would draw. The root
still moves with the replay, so the stale bones sit inside the draw cull's sphere and are not drawn.

**Animation rate (`charAnimRate`, off).** This is a low-end lever, and it is the switch unit 102's adaptive quality
controller engages as a CPU step (`ANIM_RATE_STEP`; see unit 102's ladder). Below 64 px of projected standing
height (`lod.ts`), a player is posed every 2nd frame; below 32 px, every 4th. The frames are staggered by player
index, so each frame poses a share of the small players. Between its frames a player keeps its last pose while the
root follows the replay. A player is posed anyway after a seek, and when it has no pose yet. It stays off by
default because it changes the image, by up to 3 frames of pose lag on characters under 64 px.

### Change-only bone writes (`boneUploadDirty`, on; `characters/character.ts`)

`SkinnedRig.apply` compares the pose's canonical matrices with those of its last write. When they are equal,
the bones, the skin matrices (`rigSkin.ts`, which recomputes only after `touch()`) and the bone-texture upload are
all skipped. The merged outline copies a part only when that part recomputed. Writes with hidden bones (the
viewmodel) and explicit joints always write, and they reset the comparison. This applies to paused frames (every
player) and to settled bodies.

### Allocations per frame (`characters/index.ts`, `drive.ts`)

Scratch objects replace these per-frame allocations:

- the camera position and the name tag's distance vector
- the loco info record
- the `clipAim` and melee input copies
- the 3P aim input
- the aim-indicator array and its entries (pooled per player)
- `velocityAt`'s sample arrays and options

The viewmodel keeps `fpStats.layers` (a fresh object every frame) instead of copying it.

## Measurements

**What this attacks.** The `chars` section (the characters' frame listener, no GL work) cost 3.4 ms per frame
playing Chalet R04, and 2–6 ms in follow3p on Clubhouse R03 (unit 46). Posing is the bulk of it, and it was
paid for every player wherever the camera looked.

**Pose against skip, per player and frame** (`poseSkip.test.ts` bench, `R6_103_BENCH=1`; the mock walk clip
on the 23-bone mock skeleton, 15 interleaved rounds of 240 frames, on a machine at 70–86 % CPU):

| Path                                                      | p10 (µs) | p50 (µs) |
| --------------------------------------------------------- | -------: | -------: |
| full pose: drive, clip sampling, rig write, skin matrices |       95 |      138 |
| skip: `stepDrive` + `advanceLocoPhase`                    |       11 |       16 |

The skip costs about an eighth of a pose. A real rig has more bones and layers (3P aim, reload, melee, shield),
so the full pose costs more there and the ratio is if anything larger.

**Who is skipped** (spec 103 mock, a camera looking at the sky, 30 played frames): with the switches on, 9 of 9
visible bodies were culled and 1 player was posed (the followed one, for the viewmodel). With them off, all 10
were posed. Paused frames count bone-write skips instead of writes.

**Real rounds, quiet machine (integration batch, 2026-12-10).** Spec 46 `-g "real round"` on the integration
branch, at 60 s, 240 paused frames per view (1600 × 900, Quadro P2200 with nothing else running), with
`R6_46_EXP` turning this unit's two default switches off (`old`) between the shipped state (`new`) and a repeat
(`same`). CPU / GPU p50 per frame, ms:

| Round         | View     | `new`       | `old`       | `same`      |
| ------------- | -------- | ----------- | ----------- | ----------- |
| Chalet R04    | fpv      | 17.3 / 16.9 | 19.9 / 18.0 | 17.3 / 16.8 |
| Chalet R04    | follow3p | 18.4 / 17.3 | 20.1 / 18.3 | 18.5 / 17.1 |
| Chalet R04    | overhead | 14.2 / 17.5 | 18.4 / 18.3 | 15.6 / 17.7 |
| Clubhouse R03 | fpv      | 19.6 / 19.8 | 22.1 / 20.6 | 19.4 / 19.8 |
| Clubhouse R03 | follow3p | 19.4 / 17.8 | 22.9 / 20.7 | 19.9 / 18.5 |
| Clubhouse R03 | overhead | 29.9 / 30.2 | 32.1 / 31.8 | 32.5 / 31.4 |

The switches save 1.7–4.2 ms of CPU and 0.8–2.9 ms of GPU (the bone uploads) per frame, well above the repeat's
noise except in Clubhouse's overhead, where the repeat moved as much. These are paused frames, which mainly
show the change-only bone writes; while playing, the pose skip adds its saving for players off the view.

Earlier, in the unit's own session, real rounds could not be measured: about 15 workers shared the GPU and real
frames took 100 s or more. The spec 103 runs (per-section times while playing) still to take on a quiet machine:

```sh
# Chalet R04: 60 and 90 s, fpv / follow3p / overhead, 3 interleaved rounds of new / old / same
R6_REAL=1 R6_SHOTS_ROUND=<Chalet R04 .rec> R6_103_TAG=chalet \
  R6_103_EXP='{"new":{},"old":{"charPoseCull":false,"boneUploadDirty":false},"same":{}}' \
  bun run --cwd apps/desktop e2e 103-character-cpu.spec.ts -g "real round" --retries=0
# Clubhouse R03 at 90 s (R6_103_TIMES=90), and R6_103_TRACE=1 for GC and long frames;
# spec 46 -g "real round" with R6_46_EXP='{"old":{…},"same":{}}' for the totals
```

## Same look

The two switches that are on by default leave the image unchanged by construction. A skipped player is one the
draw cull would not draw (the sweep test), and is posed to the bit as before on the frame it shows again (the
re-entry test). A skipped bone write would have written the same matrices (the bone-write test).

The image A/B in spec 103 (mock round, 1584 × 861 canvas) shoots each view with the switches on (`new`), off
(`old`) and on again (`same`, the repeat run), after an uncompared warm-up pass:

| View                                               | `new` vs `old` (max level diff) | `new` vs `same` |
| -------------------------------------------------- | ------------------------------- | --------------- |
| follow3p, after a seek 58 → 66 s                   | identical (0)                   | identical (0)   |
| overhead, same                                     | identical (0)                   | identical (0)   |
| fpv, same                                          | identical (0)                   | 1 level         |
| free camera: every body culled, seek to 70 s, back | identical (0)                   | identical (0)   |

Without the warm-up pass, the first pass after launch showed a different tactical overlay in the overhead view
(the followed player's marker), in `new` against both `old` and `same` alike, which pins it on the pass order. The
overlay draws markers from the snapshot, not from the poses.

**Real maps, quiet machine (integration batch, 2026-12-10).** Spec 86 with
`R6_86_EXP={"old103":{"charPoseCull":false,"boneUploadDirty":false},"same":{}}` (Chalet R04, Clubhouse R02,
Outback R02, 12 clean views): off against shipped differs by at most 0.02/255 on average with no pixel over 8
levels, the same as the repeat. Spec 86's views are free-camera eye poses with few bodies in them, so spec 46 also
shot the player views (`R6_46_SHOTS=1`, Chalet R04 and Clubhouse R03 at 60 s, player names hidden): the
switches off against the repeat run are identical to 1/255 in every view.

## Switches

| `engine.experiment` key                 | Default | What                                                                     |
| --------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `charPoseCull`                          | on      | players off the main view are not posed                                  |
| `boneUploadDirty`                       | on      | bones written and uploaded only when the pose changed                    |
| `charAnimRate` (or `{ on, px, every }`) | off     | every 2nd / 4th frame below 64 / 32 px, staggered (`px`, `every` arrays) |

The `characters` test hook reports `cpu: { posed, culled, rated, boneSkips, boneWrites }`. The first three count
the last frame; the bone counters are running totals.

## Tests

Unit (`characters/poseSkip.test.ts`, 13 tests and an opt-in bench, `R6_103_BENCH=1`):

- **Who must be posed**: the followed player, a shown flash, other views, a downed player and a body inside its
  death blend are always posed. A rate skip needs a pose from the frame before (`fresh`), and a seek or a first
  pose always poses.
- **Animation rate**: the 64 / 32 px thresholds, and the stagger posing every player once per cycle.
- **Switches**: `engine.experiment` keys, the `{ on, px, every }` form, and the reset to the defaults.
- **The widened view**: in front, behind and to the side; the name-tag margin counted as on screen. A sweep over
  positions and yaws with the replay's world rotation checks that no player the draw cull would draw
  (`CULL_SPHERE` in the root frame against the plain frustum) is ever skipped.
- **Pose on re-entry**: a walking player on a mock round with a packed walk clip. After 2 s off screen, the
  `DriveState` and the pose on the frame it is shown again are equal to the every-frame path's, to the bit. Leaving
  the state behind gives a different pose, so the comparison can fail. The animation rate (every 4th frame) gives
  the same pose on its posed frames.
- **Bone writes**: an unchanged pose skips the write, the skin matrices and the upload. The switch off, hidden
  bones and explicit joints write every time, and the comparison restarts after them.

E2e: `103-character-cpu.spec.ts`, mock part (both pass):

- the switches reach the engine; paused frames skip their bone writes; a camera looking at the sky culls every
  visible body, and with the switches off every body is posed;
- the image A/B (see Same look).

Its real part is the A/B under Measurements. Other mock specs: 26-characters (both tests; the first-person one
timed out once at 120 s under load and passed alone in 1.5 min), the 45-animations mock melee test and the 64-tp-aim
mock test pass. 49-locomotion and 51-actions have only real-data tests, which skip without `R6_REAL`. In
`24-engine`, the context-loss and dynres tests pass. The stress fps check and the mock MapScene test fail on a
loaded machine (about 65 Electron processes from parallel runs, CPU at 70 %). The MapScene test timed out on three
runs: once at its last step after shooting all six poses, once at its first screenshot waiting for the canvas to
be stable. Neither asserts anything about characters.

## Known gaps

- **Real-round numbers are paused frames only.** Spec 46 on a quiet machine (Measurements) gives the per-frame
  saving; spec 103's played A/B (per-section times, GC) is still to run.
- **The animation rate is wired to Target 60 fps only.** Since the integration batch, unit 102's controller engages
  it as a CPU step after the minimap refresh (`ANIM_RATE_STEP`, `extra.charAnimRate`). Target 60 fps stays off by
  default, so nothing turns it on by itself.
- **Paused screenshots cannot show the animation rate.** A paused pose does not change, so the image A/B (and
  spec 86) shows only that the pose skip and the change-only writes leave the image alone. The rate's pose lag (up to 3 frames under
  64 px) shows only in motion, which is why it is off.
- **The static sun shadow map holds the poses of its last refresh**, as before. Every player is posed on a refresh
  frame, so an off-view player's shadow in it is as current as an on-view one's.
- **The skip inherits the draw cull's bound.** It tests the draw cull's 2.4 m sphere plus 0.25 m, so a body the
  draw cull draws is always posed. Anything reaching past that sphere is already hidden with its body by the draw
  cull (unit 46).
