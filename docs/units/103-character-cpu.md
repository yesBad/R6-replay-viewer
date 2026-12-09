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
controller can use (`setAnimRate(on, { px, every })`). Below 64 px of projected standing height (`lod.ts`), a
player is posed every 2nd frame; below 32 px, every 4th. The frames are staggered by player index, so each frame
poses a share of the small players. Between its frames a player keeps its last pose while the root follows the
replay. A player is posed anyway after a seek, and when it has no pose yet. It stays off by default because it
changes the image, by up to 3 frames of pose lag on characters under 64 px.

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

<!-- filled from spec 103 / 46 / 86 runs -->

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

Spec 86 on the real maps could not run in this session: with about 15 parallel workers on one 5 GB GPU, VRAM was
full (4.9 GB used, 5–6 GB more in shared memory), real frames took over 100 s, and a Chalet run passed its 1 h
limit without completing one measured block. The switches only decide which players are posed and whether
unchanged bones are rewritten, so a real map adds no new way for the image to change. Running spec 86 with
`R6_86_EXP='{"old":{"charPoseCull":false,"boneUploadDirty":false},"same":{}}'` on a free GPU is the remaining
check.

## Switches

| `engine.experiment` key                 | Default | What                                                                     |
| --------------------------------------- | ------- | ------------------------------------------------------------------------ |
| `charPoseCull`                          | on      | players off the main view are not posed                                  |
| `boneUploadDirty`                       | on      | bones written and uploaded only when the pose changed                    |
| `charAnimRate` (or `{ on, px, every }`) | off     | every 2nd / 4th frame below 64 / 32 px, staggered (`px`, `every` arrays) |

The `characters` test hook reports `cpu: { posed, culled, rated, boneSkips, boneWrites }`. The first three count
the last frame; the bone counters are running totals.

## Tests

Unit (`characters/poseSkip.test.ts`, 13 tests):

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

E2e: `103-character-cpu.spec.ts` (mock: the switches reach the engine, paused frames skip their bone writes, and a
camera looking at the sky culls every visible body, which are all posed with the switches off. Real: the A/B
below). The mock specs 26-characters, 45-animations, 49-locomotion, 51-actions and 64-tp-aim pass. In
`24-engine`, the context-loss and dynres tests pass. The stress fps check and the mock MapScene test fail on a
loaded machine (about 65 Electron processes from parallel runs, CPU at 70 %): the MapScene test timed out at a
different step on each of three runs, once on its first screenshot waiting for the canvas to be stable. Neither
asserts anything about characters.

## Known gaps

- **The animation rate is not wired to a controller.** `setAnimRate` is the entry point for unit 102's adaptive
  quality. Nothing turns it on by itself, and adaptive quality stays off by default.
- **Paused screenshots cannot show the animation rate.** A paused pose does not change, so spec 86 shows only that
  the pose skip and the change-only writes leave the image alone. The rate's pose lag (up to 3 frames under
  64 px) shows only in motion, which is why it is off.
- **The static sun shadow map holds the poses of its last refresh**, as before. Every player is posed on a refresh
  frame, so an off-view player's shadow in it is as current as an on-view one's.
- **The skip inherits the draw cull's bound.** It tests the draw cull's 2.4 m sphere plus 0.25 m, so a body the
  draw cull draws is always posed. Anything reaching past that sphere is already hidden with its body by the draw
  cull (unit 46).
