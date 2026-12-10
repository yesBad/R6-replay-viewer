# Unit 54: viewmodel animation (`viewmodel-anim`)

Unit 54 poses the first-person viewmodel with the game's own first-person (FP) clips, and lays the game's
reload clip on third-person arms. Everything comes from the install and the replay:

- **Per-weapon bases.** Each weapon item leads to its animation set: the game's per-weapon substitutes
  for the FP machines' placeholder clips. The set gives the weapon's hip pose and aimed pose (sight on the
  view axis), its full and tactical reloads, its fire kicks and its draw. The sets are decoded from kind
  `0x4E940857`.
- **Generic FP clips** from the FP machines: fire kick, `Normal_Nav` sway, idle breathing, sprint, draw,
  throw, and the knife / punch melee.
- **Driven by replay data only:**
  - ADS ramp from the view zoom;
  - shots;
  - reload events (aligned on the clip's ammo-refill key, which is the moment the replay records);
  - weapon switches;
  - gadget throws;
  - melee events;
  - the sprint gate read from the FP nav machine (4.5 m/s).
- **No retargeting.** The FP clips are authored on the game's combined skeleton, whose camera bone is the
  view frame. The arms GLB's joints match its bones, so a clip pose relative to the camera bone is the
  viewmodel pose.

The procedural viewmodel of unit 26 stays as the fallback. It is used without a v4 library, without the
character's `fpanim.json`, for weapons with no set, and with `characters.animFp(false)`.

Goal 3 (blend-tree speed and aim mapping) is answered with evidence, not wired in. The aim sweep is
linear in the weapon socket's pitch, which unit 51 could not see on the third-person skeleton. The speed
remap's record layout is decoded, but its node type is not.

**Gate status:**

- typecheck, lint and `R6_WORKER=1 bun run test` pass;
- the unit 54 real-data e2e passes;
- `46-frame-cost` passes;
- `check-owned` flags one file outside unit 54's paths, `assetVersions.ts` (see Integration needs);
- `24-engine`'s stress fps fails on this loaded machine on the branch and the base alike, with the same
  draw and triangle counts (see Frame-cost gates).

## What was built

### Forge (`packages/forge/src/animation/`, `packages/forge/src/character/`)

- **`animation/fp.ts`** (new): the first-person records.
  - **Constants:** FP skeleton `0x5BAB946D`, bone hashes (camera `b_A9CEFD4A`, FP socket `b_DF9A0D3A`,
    3P socket `b_02325860`), the FP machines (nav, fire, equip, melee, throw, reload) and the generic
    clip table `FP_GENERIC`.
  - **Weapon sets:**
    - `parseAnimSet` reads a set's `from → to` pairs;
    - `animSetIndex` holds all 1,011 sets of `datapc64.forge`, cached per forge (about 0.3 s);
    - `pickAnimSet` picks the set whose `to` side shares the most clips with a weapon appearance;
    - `weaponRoles` maps placeholders to roles (`FP_WEAPON_ROLES`);
    - `weaponAnimSet` goes from a weapon item to its set and roles.
  - **FP machines:**
    - `fpSprintSpeed` reads the `Sprint_Start*` `PawnSpeed_Speed` gate;
    - `clipOwners` maps a clip to the first state name after it;
    - `fpMeleeClips` gives knife / punch × hit / miss;
    - `fpSkeletonFrom` gives the skeleton parents first, with bind-local t / q.
- **`animation/clip.ts`:** `clipEvents` reads the `0xFFFFFFA0` event keys.
- **`animation/library.ts`** (`ANIM_LIBRARY_VERSION` 3 → **4**):
  - the `fp` section (skeleton, bones, generic clip indices, FP melee, sprint gate);
  - `events` on the FP clips;
  - stats `fpClips` / `fpMelee`.
- **`character/fpanim.ts`** (new): `characters/<hero>/fpanim.json` + `fpanim.bin` (`FpAnimAsset`, own
  `FP_ANIM_VERSION` = 2).
  - Each weapon item of the operator → set → role clips, packed like the library.
  - `ensureFpAnims` never throws.
  - The full character build writes the files. A cached build tops them up, so adding the file does
    not rebuild the meshes.
- **`character/index.ts`:** calls `ensureFpAnims` on both paths and re-exports the fpanim API.
- **`assetVersions.ts`** (outside the owned paths, see Integration needs): the characters code version
  becomes `ch7.fp2`. The asset service then re-runs the cached character builds once, which only adds
  `fpanim.*`.

### Renderer (`apps/desktop/src/renderer/src/features/characters/`)

- **`fpanim.ts`** (new):
  - **`FpAnimStore`**:
    - loads `fpanim.json` per hero; a missing file is retried every 20 s;
    - finds the held weapon's clips by item uid, else by slot;
    - needs both bases;
    - for a one-handed pistol set it takes the bases from its fire clips' frame 0 (`oneHanded`).
  - **`fpRig`**: the FP skeleton with bind-local transforms and clip bindings (cached).
  - **Pose ops on local transforms:** sample, blend (nlerp), additive relative to a reference time, FK,
    re-root on the camera bone.
  - **`solveFp`** builds the frame in this order:
    1. **base:** hip blended to aimed by the ADS ramp;
    2. **overrides:**
       - sprint (not for one-handed sets);
       - reload (ammo key on the replay reload `t`; tactical or full clip by the replay's flag);
       - draw (the weapon's own clip, else generic);
       - throw;
       - knife (impact phase on the melee event);
    3. **additives**, which fade under the overrides: fire kick per shot (hip / aimed by the ramp),
       `Normal_Nav` sway on the gait phase, idle breathing;
    4. the result is re-rooted on the camera bone, then shifted by ads·(aimed drop − viewmodel sight
       height) so the viewmodel's own optic lands on the axis.
  - **Replay helpers:**
    - `sprintAt` (view-track speed ≥ gate, dips under 0.3 s bridged looking ahead, 0.25 s in, 0.3 s
      out);
    - `sprintClipTime` (once, then the last phase segment looped);
    - `reloadClipAt`;
    - `overrideWeight`.
  - **`reloadLayer`**: the third-person reload. The reload clip's arms (shoulders to hands) are
    re-rooted from the clip's Spine2 onto the posed Spine2.
  - **`animFpHook`**: the test hook `characters.animFp(on?)`, which returns and resets frames,
    procedural frames, joints, ms, layers, reason, weapon and 3P reload frames.
- **`character.ts`:** `SkinnedRig.applyJoints(pose)` poses a skinned GLB from a joint pose (hash → index):
  - matched joints take the pose;
  - unmatched joints follow their nearest posed parent bind-relatively;
  - the rest collapse.
- **`viewmodel.ts`:** `update` is split into `attach` and `placeWeapon`. The new `updateJoints` poses the
  `fparms` arms and puts the weapon on the FP socket.
- **`index.ts`:**
  - `fpClipFrame` runs before the procedural viewmodel;
  - during a gadget throw the weapon is hidden and the arms play the throw clip; a held gadget has no
    set, so the arms start from the primary's base;
  - `reload3p` / `reloadLayer` run on tier-2 live characters (not while melee plays);
  - the hook is registered.
- **`timeline.ts`:** reload spans keep the replay's `tactical` flag. Hand-throw times per player: gadget
  `throw` events with a switch to a non-weapon item at the spawn, which leaves launcher rounds out.
- **`animLoco.ts`** (`LocoLibraryPoll`): a library without `fp` (v3) is re-read while the main process
  rebuilds it, like unit 51's v2 rule.

### Tests

- `packages/forge/src/animation/fp.test.ts`: set entries, set choice and ties, role table, one-handed set
  roles, clip refs, FP melee owners, sprint gate, event keys.
- `packages/forge/src/animation/fp.real.test.ts` (R6_REAL=1):
  - library v4 `fp` section;
  - the MPX / 556xi / Thermite pistol bases (aimed socket on the axis within 2 mm);
  - the one-handed set's fire clip matches its base to 1 mm;
  - the fpanim build and its ammo key.
- `features/characters/fpanim.test.ts`: on a synthetic camera / socket skeleton:
  - hip base, sight centring at two sight heights;
  - fire kick and its end;
  - reload aligned on its ammo key;
  - sprint over the base and dropped when aimed;
  - pistol fallback and no rifle sprint;
  - store loading;
  - `ammoEvent`, `reloadClipAt`, `overrideWeight`, `sprintAt` (dip bridging, blend-out),
    `sprintClipTime`.
- `timeline.test.ts`: the tactical flag and throws. `animLoco.test.ts`: the v3 → v4 re-read.
- `apps/desktop/e2e/54-viewmodel-anim.spec.ts` (R6_REAL=1): the clip / procedural A/B shots and the
  in-app cost (see E2E evidence). The hook also splits the cost: `solveMs`, and `reload3pMs` for the
  third-person reload layer.

## Findings (numbers)

The full record layouts are in [animation.md § First-person clips](../research/animation.md).

### How the viewmodel attaches

- **One skeleton.** `0x5BAB946D` has 104 bones:
  - camera `b_A9CEFD4A` < `b_22E53C03` < Root;
  - `b_88A408A0` under the camera carries the FP root `b_FD4ABB12` and the **FP weapon socket
    `b_DF9A0D3A`**;
  - the arms hang off Hips → Spine2.
- **The sockets agree.** The 3P socket `b_02325860` (< `b_C4C3F53F` < Spine2) has the same world
  transform as the FP socket in every clip measured.
- **The hand is rigid on the socket.** The right hand sits at (0.042, −0.057, 0.008) m in the socket
  frame in every frame of the hip, aimed, reload and fire clips.
- **The weapon frame is the socket frame (identity).** The weapon GLB's origin and axes go on
  `b_DF9A0D3A` directly. The screenshots show the grip in the right hand (see E2E evidence).
- **The arms GLB fits without retargeting.** `fparms` has 92 joints, 44 of them in `0x5BAB946D` with the
  same bind positions. Its forearm binds are rotated 44.9°, with the same lengths for every operator. In
  the e2e, 198 joints are matched over the arms GLB's skinned parts.

### Weapon sets

| Weapon (set)                               | Hip socket (m, camera frame) | Aimed socket           | Reload / tactical, ammo key           |
| ------------------------------------------ | ---------------------------- | ---------------------- | ------------------------------------- |
| MPX, Tubarão (`0xBD168A3C1`)               | (0.107, 0.249, −0.134)       | (0.000, 0.081, −0.138) | 3.10 s @ 2.733 / 2.40 s @ 1.933       |
| 556xi, Thermite (`0xBD168A34C`)            | (0.096, 0.163, −0.176)       | (0.000, 0.062, −0.175) | 3.20 s @ 2.800 / 2.67 s @ 2.367       |
| Thermite pistol (`0xBD168A2D7`)            | (0.060, 0.248, −0.125)       | (0.000, 0.328, −0.100) | 1.90 s / 1.60 s, no key (end − 0.4 s) |
| Tubarão pistol (`0xBD168A2E1`, one-handed) | (0.220, 0.313, −0.133)       | (0.000, 0.244, −0.105) | 1.90 s @ 1.733 / 1.60 s @ 1.433       |

- **Coverage.** 175 of 1,011 sets carry hip + aimed + reload. 15 are one-handed pistol sets (shield
  placements `0x10B180B69` …). 5 of them have neither rifle base, Tubarão's secondary among them,
  and 6 have only one. A missing base comes from that set's fire clip.
- **One-handed bases.** That set's hip fire clip `0x1F43F103` starts on the `0x6D763671` substitute
  `0x1F43DF2B` to 1 mm, with the left hand down at the hip. Its frame 0 is the base.
- **Build cost.** fpanim is 665 KB for Tubarão and 502 KB for Thermite. It takes about 0.3 s for the
  first operator (the set scan), then 7 ms. Library v4: 220 clips, 11.0 MB, about 0.9 s; the FP clips
  take 1.24 MB of that.

### Replay triggers (reference round, Outback R02, recording player Tubarão)

| Trigger     | Replay data                                                                           | Clip                                             |
| ----------- | ------------------------------------------------------------------------------------- | ------------------------------------------------ |
| ADS         | view zoom < 1: 561 of 2,573 samples                                                   | hip ↔ aimed base                                 |
| fire        | 93 shots                                                                              | fire kick (hip / aimed), additive                |
| reload      | 7 (1 empty, 6 tactical; `t` = refill, tactical `start` = magazine out, ≈ `t` − 1.1 s) | full / tactical clip, ammo key on `t`            |
| switch      | 11 `weaponSwitch`                                                                     | the weapon's draw, else generic `0x94A44DDB`     |
| sprint      | view speed ≥ 4.5 m/s: 4.6–5.7 s and 35.4–40.1 s                                       | generic sprint (rifles)                          |
| melee       | 2 (30.04, 41.19)                                                                      | FP knife hit / miss, impact 0.233 s on the event |
| hand throw  | 2 `gadget throw` (126.67, 134.21), each with a switch to the gadget 0.04 s before     | `0x7624EB` High, release guessed 0.35 s in       |
| walk / idle | position-track speed                                                                  | `Normal_Nav` sway on the gait phase / idle       |

- **Reload alignment.** For the MPX tactical reload, the replay's magazine-out time lands 0.83 s into the
  clip, once the clip's refill key is put on the replay's refill time. That is where the clip pulls the
  magazine (the weapon is canted and the left hand is at the magazine well).
- **Throw.** The throw clips have no release key, so the 0.35 s lead is a guess.
- **Hand throws vs launcher rounds.** The replay's gadget `throw` events are projectile spawns, so they
  include launcher rounds (unit 51's note). A probe over all four rounds of the reference match paired
  each one with the thrower's nearest `weaponSwitch`:
  - 42 of the 44 throws whose owner comes from the spawn uid have a switch to a non-weapon item from
    0.07 s before to 0.03 s after the spawn;
  - the other two are repeated throws while the gadget is already held (R01 13.72 s and 44.35 s, 3.4 s
    and 5.3 s after the switch);
  - one R03 player fires 7 projectiles in two series, 1.4–17 s after the last switch: a launcher.
- **Walk at 84 s is not a walk.** The view track holds 2.98 m/s there while the position track stops, so
  that window shows idle in both modes.

### Goal 3: blend-tree speed and aim mapping (evidence, not wired in)

- **Aim sweep.** On the FP skeleton the weapon sockets of `MasterPitchSweep_Ready_Default_Handgrips`
  (`0x224C47D2FF`) pitch 2.25°·(tick − 40): ticks 5 / 20 / 40 / 60 / 80 → −79.5° / −45.6° / 0° / 45.0° /
  90.0°, within 1.2° of linear. Frame 0 is the reference.
  - So the normalised parameter (view pitch + 90°) / 180° plays that clip exactly.
  - The second sweep `0x224C47CAAE` is linear but spans −64.5° … +76.8°.
  - Unit 51's non-linear −78° … 58° came from the hand IK targets, which lag at the top.
  - Not wired in: the third-person aim pipeline (unit 49) pitches the clip spine procedurally, and the
    sweep is a full-body clip (legs to head, 94–113 tracks). Layering it needs the parameter source and
    the layer mask, and neither is found.
- **Speed remaps.** Every `PawnSpeed_Speed` use in the FP nav machine is `00 08 <crc32>` followed by
  four `00 10 <f32>` fields:
  - `Normal_Nav`: (0.03, 1.875, 0.001, 1) and (0.3, 3.4, 0.01, 1);
  - stairs and gadget states: (0.3, 3.4, 0.01, 1);
  - `Sprint_Exotic`: (2.3, 8.6, 0.5, 2).

  Read as an input range mapped to an output range, `Normal_Nav`'s first record takes 0.03–1.875 m/s to
  a 0–1 blend. Read as a minimum speed, a reference speed and rate clamps, it would scale the playback
  rate. The record does not say which, so the nav sway keeps the procedural gait phase.

### Hub videos

The tutorial videos `y8s3_onbrd_tutorial01.webm` and `y10s2_dual_front_tutorial.webm` (under
`<game>\videos`) show the game's first-person weapons. Frames are in `%TEMP%\r6-e2e\54\video\`:

- **`df-fp.png`:** a rifle with a holographic sight at the hip, lower right, the optic in view, the left
  hand under the handguard; and a pistol lowered to the lower right corner, gun only.
- **`y8s3_onbrd_tutorial01-sheet.png`:** the same rifle hip framing.

These match the clip bases: the MPX hip and the one-handed pistol hip below.

## E2E evidence (real data)

`apps/desktop/e2e/54-viewmodel-anim.spec.ts` (R6_REAL=1) seeks each time exactly, 0.1 s apart, and takes
one shot with the clips and one with the procedural viewmodel (`characters.animFp(false)`). It asserts
that the clip path draws on more than 80 % of the first-person clip shots. The rounds are from the
phase-4 reference match:

- Outback R02, recording player 0 (Tubarão): MPX, and the one-handed pistol;
- R01, recording player 0 (Denari): Scorpion EVO.

The asset cache is the copy in `%TEMP%\r6-e2e\54\assets`. The shots show the HUD with player names, so
they stay under `%TEMP%\r6-e2e\54\`:

| Run                       | Folder      | Sequences                                                                                                                        | Clip frames on FP shots |
| ------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| R02, first pass           | `shots\`    | idle, walk, sprint-start, sprint, ads-in, fire, reload-empty, reload-tactical, melee, draw, throw, reload3p-p0 / p1 (follow cam) | 94 / 98                 |
| R02, second pass          | `shots2\`   | walk (59 s), idle-mpx, sprint-pistol, draw-pistol, throw, throw2, melee2, reload3p-p0 / p1 (free cam)                            | 46 / 50                 |
| R01                       | `shotsR01\` | sprint-rifle, reload-scorpion                                                                                                    | 22 / 22                 |
| R02, throws after the fix | `shots3\`   | throw, throw2, reload3p-p0                                                                                                       | 15 / 15                 |

The misses in the first three runs are frames where the player holds a gadget after the throw clip has
ended. Nothing is drawn there in either mode, as before unit 54. The spec now leaves such shots out of
the count, which is why the last run reads 15 / 15 over 19 shots.

What the shots show (`<folder>\<sequence>\clips-t<time>.png` against `procedural-t<time>.png`):

- **Idle, pistol** (`shots\idle`): the one-handed pistol low in the lower right, gun only, the left hand
  out of view. This is the hub video's pistol framing. The procedural pistol sits lower and nearer the
  centre.
- **MPX hip** (`shots2\idle-mpx`, `shots\draw`): lower right, the optic in view, the left hand under the
  handguard. This is the hub video's rifle hip framing. The idle layer is 1.0.
- **ADS** (`shots\ads-in`, `shots\fire`): the sight comes onto the crosshair over the zoom ramp. The
  optic sits closer and larger than the procedural one. The fire kick is visible shot by shot.
- **Walk** (`shots2\walk`, 59.0–59.6 s): the `Normal_Nav` layer at 1.0, and 0.5–0.6 where the speed
  dips. The pistol bobs a few pixels per step.
- **Rifle sprint** (`shotsR01\sprint-rifle`): the sprint weight goes 0.03 → 0.52 → 0.98 → 1.0 over
  128.3–128.5 s. The rifle rises into the clip's muzzle-up carry at the right edge. The procedural rifle
  stays at the hip.
- **Pistol sprint** (`shots2\sprint-pistol`): no sprint layer. The pistol keeps its hip pose (see Known
  gaps).
- **Draw** (`shots2\draw-pistol`): 57.0 s is still the MPX. After the switch the pistol's own draw
  (`0x539F8EA1`, 0.80 s) brings it up from below the frame: empty at 57.1–57.2, rising at 57.3, settled
  at 57.6. The draw fades out at 57.7–57.8.
- **Reloads:**
  - `shots\reload-empty`, `shots\reload-tactical`: the MPX cants up and right, and the left arm crosses
    to the magazine well.
  - `shotsR01\reload-scorpion`: the Scorpion is canted the same way through 126.5–127.5 s.
  - The procedural reload drops the gun out of the frame.
- **Melee** (`shots\melee`, `shots2\melee2`): the knife clip ramps 0.58 → 1.0 and the left arm sweeps
  across. No knife mesh is drawn.
- **Throw:**
  - `shots2\throw` and `shots2\throw2` were taken before the fix. The MPX rode the throw clip's socket and
    swung up across the screen (126.5, 134.0 s).
  - `shots3\throw` and `shots3\throw2` are after the fix. The MPX leaves the frame as the clip starts
    (126.4 s, 133.9 s). The open hand rises (126.6, 134.1), sweeps across at the release (126.7, 134.2)
    and drops (126.9, 134.3). Once the clip ends and the gadget is held, nothing is drawn.
- **Third-person reload:**
  - `shots2\reload3p-p0` (free camera, from behind): the clip raises the MPX to the shoulder, muzzle up.
    The procedural arms keep it low in front.
  - `shots2\reload3p-p1` (the defender, seen through a wall): the hands come up to the shoulder, while
    the procedural ones stay at the chest.
  - `shots\reload3p-p0` (follow camera) shows the same raise from closer behind.

## CPU cost

**Headless** (Vitest, real clips from the cache, the 104-bone skeleton), per FP frame. This is the time
for `solveFp`: base, overrides, additives, FK and the re-root.

| State              | ms / frame                         |
| ------------------ | ---------------------------------- |
| idle               | 0.026–0.030                        |
| ADS walk with fire | 0.05–0.08                          |
| reload             | 0.02–0.09                          |
| sprint             | 0.02 (0.30–0.36 spikes under load) |

Sampling one clip costs 0.007–0.011 ms (the sprint clip: 116 tracks, 17,719 keys).

**In the app** (live first-person playback, 6 s per window; `ms` covers `solveFp` and the joint upload
onto the arms GLB):

| Run                       | Window                 | ms / FP frame (frames) |
| ------------------------- | ---------------------- | ---------------------- |
| R02, first pass           | 47 s (ADS, fire)       | 0.52 (6), 0.33 (6)     |
| R02, second pass          | 47 s                   | 0.55 (29), 0.37 (47)   |
| R01                       | 128 s (sprint, reload) | 0.37 (40), 0.33 (55)   |
| R02, throws after the fix | 47 s                   | 0.38 (45), 0.42 (31)   |

The last run splits the cost: `solveFp` takes 0.20 ms and the joint upload 0.18–0.22 ms. The third-person
reload layer takes 0.08 ms per character frame (13 frames), or 0.30 ms in a 2-frame window.

The machine ran at 100 % CPU with other units' e2e runs. The app drew 1–9 frames per second in those
windows: the engine's average was 3.3–7.8 fps, with a CPU frame time of 95–693 ms, in both modes alike.
The millisecond numbers are inflated the same way, so the headless figures are the better guide. The
procedural viewmodel is not timed by this counter.

## Frame-cost gates

Both specs ran with unchanged thresholds, on the branch and on the base. The base is `phase4-vm`
(6c53998), built in a separate worktree under `%TEMP%\r6-e2e\54\base`. The runs alternated
branch → base → branch → base, with their output in `%TEMP%\r6-e2e\54\gates\r6-e2e\`:

- 24: `24\evidence-<run>-try1.json` (first attempt) and `evidence-<run>.json` (retry);
- 46: `46\<run>-stress.json`.

Playwright retries a failed test once, so each run has two stress attempts.

Both specs use the mock round. The mock library has no `fp` section, so unit 54's code does almost
nothing there: the throw check returns at once, and the third-person reload returns before any request.

- **`46-frame-cost.spec.ts`: passes** on the branch and on the base. It has no fps threshold.
- **`24-engine.spec.ts`: the stress test (`fpsAvg ≥ 58`) fails on the branch and on the base alike**,
  in every attempt. The machine ran at 100 % CPU with other units' e2e runs. The other two 24 tests
  pass on both.
- **Mock character specs** on the branch: `26-characters` (2 tests), `39-characters-look` and
  `45-animations` pass, with no console errors.

24-engine stress, fpsAvg per pose (aerial orbit / street / inside), in run order:

| Run           | Attempt 1          | Attempt 2 (retry)  |
| ------------- | ------------------ | ------------------ |
| branch (u54a) | 36.3 / 38.9 / 46.6 | 27.5 / 33.2 / 10.8 |
| base (basea)  | 38.9 / 44.1 / 60.9 | 19.0 / 3.7 / 13.7  |
| branch (u54b) | 44.7 / 45.4 / 67.0 | 43.2 / 47.2 / 74.4 |
| base (baseb)  | 52.2 / 57.7 / 51.7 | 34.5 / 41.5 / 50.7 |

- **Spread.** The branch reads 10.8–74.4 fps and the base 3.7–60.9. The spread follows the machine's
  load, not the build.
- **Draws and triangles are the same in every attempt:** 1,214–1,218 / 1,271–1,273 / 879–881 draw
  calls, and 9.89–9.90 M / 9.96 M / 9.47 M triangles.

46 stress, first run of each (fpsAvg, CPU mean ms, `sys:characters` CPU ms per frame):

| Pose        | Branch (u54a)     | Base (basea)      |
| ----------- | ----------------- | ----------------- |
| aerialOrbit | 45.0, 21.3, 0.000 | 31.9, 30.2, 0.001 |
| street      | 29.8, 32.0, 0.001 | 34.0, 28.5, 0.000 |
| inside      | 35.7, 27.0, 0.000 | 68.5, 14.0, 0.001 |

The characters system costs 0.00 ms per frame on both builds. The FP clip path's own cost is in CPU
cost above: `solveFp` 0.20 ms and the joint upload about 0.2 ms per first-person frame in the loaded
app, and 0.03–0.09 ms for `solveFp` headless.

## Decisions

- **The aimed set clip is the base pose, and the placement clip moves it to the hip.** `ads` substitutes
  `FP_Stand_Base` (socket on the view axis) and `hip` substitutes `Default_PlacementShoulder`. The
  renderer blends them by the replay's ADS ramp (view zoom), so a seek lands on the same pose.
- **Sight centring.** The game's aimed pose puts the game optic's sight line on the axis. The viewmodel
  shows unit 26's optic, whose sight height differs, so the pose shifts by ads·(aimed drop − sight
  height). At ADS the viewmodel's own sight is then on the crosshair (see E2E evidence).
- **Additives relative to frame 0.** The fire kicks, `Normal_Nav` and idle are additive: their frame 0
  equals the base on bones that are not animated. One kick is laid per shot from the last shot at or
  before t, so a burst restarts the kick at each round. This matches unit 26's recoil and replays
  exactly on seek. Since [unit 126](126-fp-recoil.md) (`fpRecoil`, on by default) a new round's kick
  cross-fades in over 0.06 s from the one before instead of restarting from the base pose, and the
  `Normal_Nav` sway and the idle fade out when aiming (to 4% and 25%; this unit kept 30% and 100%).
- **Reload alignment on the ammo event.** The replay's reload `t` is the first magazine refill, and the
  clip keys the same moment (`54525971`). A clip without the key uses its end − 0.4 s. The tactical or
  full clip is chosen by the replay's flag.
- **Sprint from the view speed with the FP gate (4.5 m/s), rifles only.** The generic sprint is a
  two-handed rifle carry. On the one-handed pistol it pulled the gun across the camera, and that set's
  own sprint clips are reached through no named state found. One-handed sets keep the base and the
  nav sway at sprint speed.
- **One-handed pistols.** A set with no rifle base takes its bases from its own fire clips' frame 0. This
  is measured: the hip fire clip starts on the `0x6D763671` substitute to 1 mm. It is not the generic
  rifle placement, which would put a two-handed grip on a pistol.
- **Draw on a switch to a weapon,** from the weapon's own draw (`0x94A44DDB` substitute), else the
  generic one. A switch to a gadget, and a switch during a throw clip, start no draw.
- **Throw.** A projectile spawn plays the hand throw only when the thrower switches to a non-weapon item
  at most 0.15 s before it, or 0.05 s after it (`THROW_SWITCH_BEFORE` / `_AFTER` in `timeline.ts`).
  Launcher rounds have no such switch, and so neither do repeated throws while the gadget is already
  held. Those keep the current behaviour: nothing is drawn while a gadget is held. `0x7624EB` starts
  0.35 s before the spawn. That lead is a guess: the clip has no release key.
  - The replay records the switch to the gadget within 0.1 s of the release (both throws of R02), so the
    weapon is still "held" through the wind-up. Its socket swings with the throw clip, and the first run
    showed the MPX flying up across the screen. So the weapon is hidden for the whole throw clip.
  - While a gadget is held, the arms show only during the throw clip. They start from the primary's
    base, because a gadget has no set.
- **Melee.** The FP knife hit / miss clip comes from the replay's `meleeHit`, with the impact phase
  (0.233 s) on the melee event. No knife mesh is drawn.
- **Third-person reload.** The same FP reload clip (the game plays it on its third-person reload machine
  too). It replaces the arms from the shoulders to the hands, re-rooted from the clip's Spine2 onto the
  posed Spine2, and the weapon follows the right hand. It runs only on tier-2 live characters that are
  not in a melee, and only with the library's FP section. A character's `fpanim.json` is requested only
  once its model has loaded, so mock rounds request nothing. Torso, head and legs stay unit 49's.
- **The procedural viewmodel stays the fallback** for every case the data does not cover: no v4
  library, no fpanim file yet, a weapon without a set, a gadget held outside a throw, and
  `characters.animFp(false)` for A/B.
- **Goal 3 is documented, not wired in.** Wiring either mapping in would mean guessing a layer mask or a
  node type (see Findings).

## Contract changes (additive, `packages/shared/src/contracts/animation.ts`)

- `AnimClipInfo.events?: { t; id }[]` and `ANIM_EVENT_AMMO = 54525971`.
- `AnimLibrary.fp?: AnimFpLibrary`, with:
  - `skeleton: AnimFpSkeleton` (uid, hash, parent, t, q);
  - `bones` (camera, weapon, weapon3p);
  - `clips: Partial<Record<AnimFpClipKind, number>>`;
  - `melee: AnimMeleeClip[]`;
  - `sprintSpeed?`.
- `FP_ANIM_FILE = 'fpanim.json'`, `FpWeaponRole`, `FpWeaponAnims` and `FpAnimAsset`, for the per-hero
  file.

Older readers ignore the new fields. `ANIM_LIBRARY_VERSION` goes 3 → 4, and the main process rebuilds a
cached v3 library (stale by version, as unit 51's v2 → v3).

## Integration needs

`bun run check-owned 54 --base phase4-vm` flags one file, **`packages/forge/src/assetVersions.ts`**. This
is the one edit outside unit 54's paths:

- **The change.** The characters code version goes from `ch${CHARACTER_BUILD_VERSION}` to
  `ch${CHARACTER_BUILD_VERSION}.fp${FP_ANIM_VERSION}` (`ch7.fp2`), with `FP_ANIM_VERSION` imported from
  `./character`.
- **Why it is needed.** The asset service runs the characters job only when this stamp changes. Without
  it, existing caches would never get `fpanim.json`.
- **Why not the alternative.** Bumping `CHARACTER_BUILD_VERSION` instead would rebuild every cached
  character fully, about 8 s each. With the stamp, the re-run takes the cached path and only adds
  `fpanim.*` (about 0.3 s for the first operator, then a few ms).
- **Later.** Future `FP_ANIM_VERSION` bumps reuse the stamp.

Other notes:

- **Shared files in unit 54's paths that earlier units wrote:**
  - `features/characters/index.ts`: `fpClipFrame` before the procedural viewmodel, a gadget-throw
    visibility case, the 3P reload after unit 45's melee layer, and the `characters.animFp` hook;
  - `character.ts`: `SkinEntry.joints`, `JointPose`, `jointHash` and `SkinnedRig.applyJoints`;
  - `viewmodel.ts`: `update` split into `attach` / `placeWeapon`, plus `updateJoints`;
  - `timeline.ts`: `ReloadSpan.tactical` and `PlayerTimeline.throws`;
  - `animLoco.ts`: the library re-read also waits for `fp`.

  The procedural paths of units 26, 45, 49 and 51 are unchanged.
- **Mock mode.** `animMock.ts` (R6_MOCK) writes no `fp` section, so the mock e2e specs (26 and others)
  keep the procedural viewmodel unchanged.
- **After the merge,** the first real round rebuilds the v3 library to v4 (about 0.9 s) and re-runs the
  cached characters once to add `fpanim.*`. The renderer re-reads the library (bounded, 20 s apart) and
  retries a missing `fpanim.json` every 20 s. The procedural viewmodel shows until both are there.

## Known gaps

- **No knife or gadget meshes.** The FP knife and throw clips move the arms, but no knife or gadget model
  is drawn, so the swing and the throw read as empty hands. The weapon is hidden during a gadget throw.
- **One-handed pistol sets:** no sprint, idle or nav clips of their own. The machines that play the
  one-handed placeholders were not found by state name. They keep the base pose, with the generic nav
  sway and idle as additives.
- **Generic clips for every weapon.** The sprint, idle, nav, throw and knife clips are generic. The
  game's sets substitute some of them per weapon (for example knife `0x7568227D` → `0x1F43F472` and idle
  `0x8D70A424` → `0x5D0B3CA970` in the one-handed set). Only the draw substitute is used.
- **Throw release** lead 0.35 s is a guess (no key in the clip). Repeated throws while the gadget is
  already held have no switch at the spawn, so they are not played.
- **Walk / run blend:** one `Normal_Nav` sway cycle, placed on the procedural gait phase. The speed remap
  is not decoded (goal 3).
- **Third-person aim** stays procedural. The sweep's pitch mapping is measured, but its parameter source
  and layer mask are not found.
- **Lean, crouch and prone FP variants** are not played. The FP machines have them, but the base clips
  used are the standing ones.
- **Optic.** The viewmodel shows unit 26's procedural optic. Its sight is centred, but its size is not
  the game's optic.
- **Sprint loop.** After the first 9.8 s, the generic sprint loops its last phase segment
  (7.63–9.8 s). Whether the game loops there is a guess.
