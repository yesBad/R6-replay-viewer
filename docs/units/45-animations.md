# Unit 45: character animations (`animations`)

Branch `t3/decode-character-animations` (local, no remote), from tag `phase4-anim`.

The game's character animation format (forge kind `0x47B2697D`) is now decoded: 22,692 of 22,692 clips
parse byte-exactly. The keys are uncompressed f32 values at 120 Hz.

Operators drawn at tier 2 now play the game's own melee clips on their own skeletons, in place of the
procedural swing:

- the move is the knife; the clip is chosen by posture (standing, prone on the belly, prone on the back)
  and by hit or miss;
- the clip's impact frame lines up with the replay melee event, so the pose is the same however you seek;
- a library missing from the cache, or a skeleton that can't take clips, leaves the unit 39 procedural
  swing in place.

The layout is in [`docs/research/animation.md`](../research/animation.md).

## What was built

| Part                | Files                                                                                                          | Role                                                                                                       |
| ------------------- | -------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Contract (additive) | `packages/shared/src/contracts/animation.ts`                                                                   | Library types and helpers (details below).                                                                 |
| Forge               | `packages/forge/src/animation/{clip,graph,library,sheet,cli,index}.ts`                                         | Clip decoder, graph reader, melee clip selection, library build, pose sheets, CLI (details below).         |
| Main process        | `apps/desktop/src/main/assets/{anim,anim.worker,animMock}.ts` (new files, not wired: see Integration needs)    | Library service, build worker, R6_MOCK library (details below).                                            |
| Renderer            | `apps/desktop/src/renderer/src/features/characters/{anim.ts, index.ts, skeleton.ts, timeline.ts}`              | Library store, clip forward kinematics, melee layer, timeline and skeleton changes (see "Renderer" below). |
| Tests               | forge 7 synthetic + 3 `R6_REAL`, main 4, renderer 11; e2e `45-animations.spec.ts` (mock + real before / after) | See Evidence.                                                                                              |

**Contract** (`contracts/animation.ts`):

- `AnimLibrary`, `AnimClipInfo`, `AnimMeleeClip` (move × posture × outcome → clip);
- `AnimClipData` / `AnimTrackData`;
- `decodeAnimClip` for the packed `R6AC` clip format;
- `animLibraryUrl()` (`r6asset://cache/anims/…`);
- `ANIM_TICK_RATE` = 120.

**Forge** (`packages/forge/src/animation/`):

- `parseClip` is the byte-exact clip decoder.
- `namedClipRefs` reads the clip states of a state machine.
- `findMeleeMachine` and `selectMeleeClips` pick the melee clips by state name and posture.
- `buildAnimLibrary` / `writeAnimLibraryDir` build the library; the write is atomic and `library.json`
  is written last.
- `renderPoseSheet` draws PNG pose contact sheets on an operator's rig.
- CLI: `cli character anim clip|graph|melee|render|library|scan`.

**Main process** (`apps/desktop/src/main/assets/`):

- `AnimLibraryService.ensure()` mirrors the decal library:
  - deduplicated;
  - the library is fresh or stale by builder version, install fingerprint and mock-ness;
  - it waits for a fresh forge index and gives up after 3 failures.
- The build runs in its own worker. The forge is opened read-only and closed after each build.
- Under R6_MOCK it writes a procedural knife swing (hit and miss) in the real format, synchronously.

### Renderer

- **Library store** (`AnimLibraryStore`, `anim.ts`):
  - It fetches `anims/library.json` and `clips.bin` through r6asset://.
  - Clips are decoded on first use and cached.
  - A missing library is retried every 20 s, but only while the round has melee events of its own. A
    missing file is a logged 404, and the unit 39 e2e spec fails on any console error. Test-injected
    `characters.mockMelee` events don't trigger a fetch; `characters.animReload` loads on demand.
- **Clip forward kinematics** (`sampleClipWorld`):
  - Runs over the operator's full skeleton (82–119 bones on the Outback operators).
  - Each bone starts from its bind-local transform and takes the clip's local rotation or translation
    where the clip has a track.
  - Bind rotations come from the manifest inverse binds (`inverseBindRotation`, new `RigBone.bindQ`).
- **Canonical deltas** (`clipCanonDeltas`):
  - The model-space pose becomes the 23 canonical deltas `{q, p, b}` that `SkinnedRig` already consumes:
    q = posedQ · bindQ⁻¹, p = posed position, b = bind position.
  - Fingers and twist bones keep following their canonical drivers.
- **Melee layer** (`meleeLayer`):
  - _Standing or crouched:_ the clip replaces Spine and up (spine, neck, head, arms). The clip is
    re-rooted on the procedural Spine pivot and turned by the aim yaw. The legs stay procedural, so
    replay foot IK, crouch and lean are kept. The aim pitch is overridden while the clip plays.
  - _Prone:_ the whole body comes from the clip, placed at the procedural Hips.
  - _Weight:_ min(edge ramps of 0.1 s in and 0.15 s out, 1 − the game's blend-out curve `0xFFFFFF0C`).
  - _Weapon:_ follows the right hand rigidly (the right-hand delta is applied to the weapon delta).
  - The procedural rig swing is switched off (`melee = −1`) while a clip plays.
- **Timing** (`timeline.ts`):
  - `meleeClipAt(melees, t, impact, duration)` returns the swing whose clip window [event − impact,
event − impact + duration] contains t, and clip time u = t − (event − impact). The pose is a pure
    function of replay time.
  - `PlayerTimeline.meleeHit` holds the outcome per swing: `hit` from unit 43; otherwise a valid victim
    means a hit.
  - The clip is picked by posture (prone > 0.5 → `prone`) and outcome, falling back to the other
    outcome, then to the knife.
- **Stats:** the `characters` stats gain `animLibrary` (idle / loading / ready / missing) and `animClips`
  (operators playing a clip this frame).

## Findings (numbers)

The format is detailed in `docs/research/animation.md`; the main facts:

- **Corpus:** 22,692 clips, 686.7 MB, in 37 forges; 15,131 of them in `datapc64_ondemand.forge`. The
  melee clips are in `datapc64.forge`.
- **Decoding:** all 22,692 decode, and every block chain ends exactly at the end of the payload.
- **Tracks:** 1,283,076 tracks with 92.9 M keys.
  - Shared time sets: 1,212,693 tracks. Own u8 ticks: 51,376. Own u16 ticks: 19,007.
  - 290,083 tracks use a key → value map (held poses).
  - Rotation tracks 876,586, translation 304,589, scalar 83,863, u8 markers 3,812, u64 events 14,226.
- **Header:** the rate field is 1.0 in 22,262 clips and 0.95 in 430. `setMode` is 1 (masked sets) in
  3,209 clips.
- **Rotations** are bind-frame parent-relative locals. Bind locals rebuilt from the GLB inverse binds
  reproduce the poses: forearm length is kept to 0.1 mm in the real test.
- **Melee state machine** `0x3465065301`: 91 clip references, 80 named, 6 knife blocks.
- **Library:** 22 melee entries over 21 distinct clips. Every clip is 1.000 s, with the phase marker
  (`0xFFFFFFD0`) at ticks 0 / 28 / 120.
  - **Impact = 0.233 s** into the clip.
  - Library size: 776,972 bytes; it builds in about 0.2 s.
- **Standing knife (Thermite rig):**
  - the left hand reaches 0.15 m forward of the chest at 0.1 s and 0.64 m at 0.25 s;
  - the right hand lowers the gun.
- **Prone knife (at 0.3 s):** Hips below 0.4 m and head below 0.7 m.
- **Cost** (bun micro-benchmark, 10 Outback operators with 82–119 bones, all swinging at once): the
  melee layer takes **0.17 ms per frame** (17 µs per operator), against 0.12 ms for `solveRig` alone. It
  only runs during a swing (about 1 s per melee event), so it fits the frame budget easily.
- **Outback R02:** 2 melee events, both by player 0 (a defender) on a barricade during preparation, at
  30.04 s and 41.19 s, both `hit: true`. Both play `Knife_Hit` (standing).

## Evidence

- **Unit tests** (all pass):
  - `packages/forge/src/animation/animation.test.ts`, 7 tests: synthetic clips in the game layout
    (own u8 / u16 ticks, key → value map, constant tracks, curves, phases, u64, masked mode-1 sets with an
    extra gap), rejection of other kinds and truncated payloads, pack / `decodeAnimClip` round trip,
    `namedClipRefs`, `meleeStateOf`, `selectMeleeClips`.
  - `apps/desktop/src/main/assets/anim.test.ts`, 4 tests: state, build and dedupe, defer and give-up, mock
    library.
  - `apps/desktop/src/renderer/src/features/characters/anim.test.ts`, 11 tests:
    - `inverseBindRotation`;
    - a bind-pose clip gives identity deltas;
    - interpolation keeps bone lengths;
    - the default skeleton refuses clips;
    - melee layer: weights; standing keeps the legs and Spine pivot; the weapon rides the right hand;
      aim-yaw turn; prone is full body;
    - `meleeClipAt` is seek-exact and outcomes are right;
    - store URLs, fallbacks and retry.
- **R6_REAL** (`animation.real.test.ts`, 3 tests): the melee machine is found and all its clips decode.
  The library has knife stand and prone × hit and miss, each 1 s with the impact at 28/120. Pose checks on
  Thermite: head > 1.35 m, foot < 0.2 m, reach at the impact > reach at 0.1 s + 0.3 m and > 0.5 m, hand
  z > 1.2 m, forearm length kept, prone hips < 0.4 m and head < 0.7 m. Output in
  `%TEMP%\r6-e2e\45\real\` (`knife_stand.png`, `knife_prone.png`, `stats.json`).
- **CLI:**
  - `cli character anim scan --all` → `clips decoded: 22692/22692`.
  - `anim render` contact sheets: `%TEMP%\r6-e2e\45\anim_75683002.png` (Knife_Hit),
    `anim_beac891f.png`, and `pose_*.png`.
  - The CLI library build is in `%TEMP%\r6-e2e\45\anims\`.
- **E2E, mock** (`45-animations.spec.ts`, "mock round"):
  - the mock library is written into the user-data cache before launch;
  - nothing is fetched while the round has no melee (`animLibrary` = idle);
  - after `characters.mockMelee` + `characters.animReload`, the swing at 75 s plays the clip
    (`animClips` ≥ 1, no console errors);
  - screenshot `apps/desktop/e2e/artifacts/45-animations/mock-3p-clip.png`.
- **E2E, real** (`R6_REAL=1`, Outback R02, cache copied from the phase 4 seed into
  `%TEMP%\r6-e2e\45\assets`): `%TEMP%\r6-e2e\45\shots\`.
  - Files: `{before,after}-m{0,1}-{windup,impact,follow,recover}.png`, close camera on the attacker. Each
    has a `-follow3p.png` twin. `shots.json` and `console.txt` hold the per-shot stats.
  - "Before" (no library): every shot has `animClips` 0.
  - "After" (library copied in, `characters.animReload`): every shot has `animClips` 1, at tier 2.
  - Wind-up is −0.12 s, follow is +0.2 s and recover is +0.45 s from the event.
  - **Before, at the impact:** the procedural swing, a hunched thrust with both hands at the wall.
  - **After, at the impact:** the game's knife stab. The left arm is fully extended into the barricade,
    the gun is lowered in the right hand, and the torso is turned into the stab. The legs keep the
    replay stance.
  - Wind-up and recovery show the arm drawing back and returning to the gun.

## Decisions

- **Knife for every swing.** The replay melee event has no move type, and Siege's standard melee is the
  knife. Punch, gun-butt and one-handed clips are in the library, so the renderer can switch once a
  shield or loadout signal exists.
- **Upper body only when standing.** Replay foot IK and the crouch stance are more faithful than the
  clip's legs; the clip's legs are an idle stance. Prone swings take the whole body, because the lying
  pose is part of the clip.
- **Postures.** A block's posture comes from its knife clip's Hips height. The belly block comes before
  the back block (graph order, checked with pose sheets). The replay has no "on the back" flag, so
  `proneBack` is never chosen.
- **Hit or miss.** `hit` from unit 43 when present, otherwise a valid victim means a hit. A clip missing
  for one outcome falls back to the other.
- **Library contents.** Only the melee clips are packed. Locomotion and aim clips are reached through
  blend trees whose parameters are not decoded, so packing them would not let them be placed. u8 and u64
  tracks are dropped; the phases are kept in `library.json`.
- **Lazy fetch.** The library is fetched only for rounds whose own events include a melee, so rounds
  without melees log no 404s (see Renderer).
- **Weapon.** Rigidly attached to the right hand during the swing. No knife mesh is drawn.
- **Code licensing.** Written from the bytes only; no code from GPL, unlicensed or Mixamo sources was
  copied.

## Contract changes (additive)

`packages/shared/src/contracts/animation.ts` (new file). It is not yet exported from
`contracts/index.ts` (coordinator); the importers use relative paths until it is.

## Integration needs

1. **Exports.**
   - Add `export * from './animation';` to `packages/shared/src/contracts/index.ts`.
   - Add `export * from './animation';` to `packages/forge/src/index.ts`. I checked: no exported names
     clash.
   - Then replace the relative imports (each is marked `TODO(integration)`) with `@r6/shared` /
     `@r6/forge`:
     - `packages/forge/src/animation/library.ts`;
     - `apps/desktop/src/main/assets/{anim,anim.worker,animMock,anim.test}.ts`;
     - `apps/desktop/src/renderer/src/features/characters/anim.ts`.
2. **Main wiring** (`apps/desktop/src/main/assets/index.ts`), mirroring the decals:

   ```ts
   import { AnimLibraryService } from './anim';
   import createAnimWorker from './anim.worker?nodeWorker';
   …
   // unit 45: animation library (own cache dir `anims/`, built in its own worker once characters are ensured)
   const animWorker = new WorkerClient('anims', (options) => {
     const w = createAnimWorker(options);
     w.unref();
     return w;
   });
   const anims = new AnimLibraryService({
     mock: ctx.mock,
     cacheDir: () => ctx.paths.cacheDir(),
     canExtract: () => service.canExtract(),
     indexFresh: async () => (await service.indexInfo()).state === 'fresh',
     fingerprint: installFingerprint,
     build: (env) => animWorker.call('build', [env]),
     log: (msg) => ctx.log('assets', msg),
   });
   …
   'assets:ensureCharacters': async (heroNames) => {
     const refs = await service.ensureCharacters(heroNames);
     void anims.ensure();
     return refs;
   },
   …
   void anims.ensure(); // under R6_MOCK this writes the mock library synchronously
   if (!ctx.e2e) setTimeout(() => void anims.ensure(), 6000).unref();
   ```

   A cache clear of `characters` or `all` should also remove `<cacheDir>/anims/`. Otherwise the next
   `ensure()` finds the library fresh and keeps it, which is harmless.
3. **CLI (optional).** Add a top-level `anim` to `UNIT_CMDS` in `packages/forge/src/cli.ts`. Today it is
   reached as `cli character anim …`.
4. **Unit 43 (melee events).** The renderer assumes the event time is the impact. A miss (`hit: false`)
   plays `Knife_Missed`. The clip plays on `player`, so that field must be the attacker. If unit 43 adds a move type (knife, shield bash, gun butt), map it to `AnimMeleeKind` in
   `index.ts:meleePlay`. The library already has punch, gunButt and gunButtOneHanded.
5. **Unit 35 (mock round).** When `createMockRound` gains melee events, mock rounds fetch the library.
   With item 2 wired, the mock library exists from start-up, so no 404 is logged.

## Dependencies

None.

## Known gaps

- **Locomotion, idle and aim clips.** They sit in blend trees whose parameters are not decoded (the
  aim-pitch sweep `Stand_AimFromHips` `0xD448AA3A`, 1.5 s, is a candidate). Walking and running stay
  procedural.
- **Not played yet:** death (`DefaultDeath` `0x6C3254DD`, 0.67 s), DBNO, reload, gadget throws and
  vaulting. The format supports them; what's missing is the graph lookups and replay triggers. Death and
  DBNO stay on the unit 26 / 39 procedural poses.
- **First-person viewmodel melee** stays procedural. The first-person arms clips are in the
  weapon state machines; not done.
- **No knife or shield model** in the hand during the swing.
- **Fingers** follow the canonical drivers and the grip curl, not the clip's finger tracks.
- **Postures:** prone on the back (`proneBack`) is never selected. Crouch uses the standing clip on the
  upper body only.
- **Root motion** from the clip's Hips is not scaled to each operator. Only prone swings use the clip's
  Hips.
- **Unknown fields:** u64 event tracks (sound or fx triggers?), most scalar curves, and the 0.95 rate
  field. See animation.md §5.
