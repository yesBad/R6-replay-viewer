# Unit 123: animation library builds (`anim-library-builds`)

A user ran the packaged app (0.2.0-beta.6) on another PC. The loading screen's Operators stage failed with
`Animation library unavailable (build failed: animation: melee state machine not found)`, thrown by
`buildAnimLibrary` (`packages/forge/src/animation/library.ts`). A missing melee machine failed the whole
library, and with it the round's operators. The same PC also showed proxy guns and scopes, odd rappelling and
cameras, absurd scope recoil and a too-shiny sun.

This unit fixes the clip decoder for Y11S4 (an empty library, reproduced here), stops a missing melee machine
from failing the library, and makes the reads behind it diagnosable: every step of the melee search, every read
that throws, and every section that comes out empty is now named in the library, the loading message, the log
and the **Copy diagnostics** report. Y11S3 output is byte-identical; `ANIM_LIBRARY_VERSION` stays 4.

## Findings

### Y11S4 (10050079): no clip decoded

The melee machine is found at its known uid on Y11S4, but the library had **0 clips**: `parseClip` rejected every
clip. The class-id translation is **not** the cause: it rewrites exactly two words of each clip (the kind at +0
and the `0x6F697D77` sub-object id, both correct), and no float of the 222 library clips matched a table id by
chance (checked on the raw payloads). **The clip layout changed**
([animation.md §2.3a](../research/animation.md#23a-y11s4-layout-unit-123)):

- the track list has a new marker `0xAE8E6EBA` and entry tag `0x7A685EF7` (re-hashed class ids the dialect
  table can't pair, because every clip changed length);
- each track entry gained a channel byte (17 bytes instead of 16);
- the track count is written twice, and each block is preceded by its u32 track index.

`Knife_Hit` grew from 37,422 to 38,031 bytes: +121 entry bytes, +4 for the second count, +484 for the indices.
With the new layout all 23,478 clips of the build decode (`anim scan --all`, 385 s), and 216 of the 220 clips
the Y11S3 library packs are bit-identical on Y11S4 after packing. The other 4 differ in content (game changes):
`Knife_Hit` (183 words), `Knife_Missed` (different length), `Prone_Back/Entry_Oriented` (2 words) and
`Incapacitated_Revive_Slave/Back_Pose` (250 words). The FP melee machine has 2 more clip states on Y11S4.

### The user's PC: "melee state machine not found"

Not reproduced. On this machine Y11S3 10030685 finds the machine at its known uid. What was checked:

| Hypothesis                                                                         | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| (a) `datapc64.forge` not found in the index (name, case, path prefix)              | Unlikely. `forgeIndexOf` compares lower-case names, and the forge list holds bare file names of the game folder. Now reported as `datapc64.forge not in the forge index`.                                                                                                                                                                                                                                                                                                                                                                                                      |
| (b) another forge of a full install shadows uid `0x3465065301`                     | Ruled out for the same build: the cached listing of depot 359551 manifest 531256703915714247 (474 entries) has 296 forges, and all 296 are in our "partial" download of 366 files. A full Steam install of the same manifest has the same forges. Now reported per location (`kind … in <forge>`).                                                                                                                                                                                                                                                                             |
| (c) reads or decompression fail and are swallowed (`readSub`, `forEachSubOfForge`) | Possible, and silent before this unit. A different Oodle build is unlikely to be the reason: the user's DLL (Destiny 2's `oo2core_9_win64.dll`, "602 KB") has the size of ours, which is Destiny 2's too (616,528 bytes, SHA-256 `24F182BB…572A`). This machine has no other `oo2core` build to test with (`.cache/oodle`, Program Files, AppData, Temp searched). Now counted and named everywhere (see Fix).                                                                                                                                                                 |
| (d) a stale index                                                                  | A changed forge (size or mtime) makes the index stale, and the library is built only from a fresh index (`indexFresh`). But an index whose walk **skipped** TOCs of `datapc64.forge` (a transient read error, a file being written) keeps those gaps for good with the same DLL (unit 108's rule), so the machine stays out of the index and every build fails at once. The anim worker now walks `datapc64.forge` again once in that case.                                                                                                                                    |
| (e) the install is not the build it seems                                          | Plausible if the install's code is a guess, and it explains the other symptoms best. The app takes the code from its build catalog when it knows the content depot's manifest (`code … (from catalog)` in the diagnostics), else from the newest replay recorded after the last Steam update (`(from replay)`). A newer game build than the app knows (another class-id re-hash or clip layout) fails silently across decoders: no melee machine, no weapon models (proxy guns), no FP clips (procedural recoil), no rappel clips, unknown post-settings components (the sun). |

The "0.3 s" of the failed stage doesn't tell these apart: after 3 failed builds in one session the service
answers at once with the last error (`failures >= 3`), and a build that `ensureCharacters` started earlier is
joined, not timed, by the Operators stage.

**What the user should try**, in order:

1. Press **Copy diagnostics** on the loading screen and send the text. Check its `Game install` line (Steam build
   id, depot manifests, `code … (from …)`), `Forge index gaps`, `Forge read errors` and `Animation library`.
2. In Steam, **Verify integrity of game files**, then reopen the round (a changed forge makes the index stale).
3. **Settings › Assets**: **Rebuild** the game file index (heals TOCs the last walk skipped), and if read errors
   are listed, pick another `oo2core_6`…`oo2core_9` DLL there (or **Download from Steam**).
4. If the Steam build id is newer than the app knows, update the app.

## Fix

### Clip decoder (`animation/clip.ts`)

- `CLIP_TRACK_LIST_Y11S4` / `CLIP_TRACK_ENTRY_Y11S4`: the list is found under either marker; under the Y11S4
  one, entries are 17 bytes and the block chain is `u32 T, u32 T, T × { u32 index, block }`, with the indices
  checked. The Y11S3 path is unchanged (same scan order, same checks).
- `AnimClip.layout.y11s4` is set only for the new layout.

### Library build (`animation/library.ts`)

- **A missing melee machine no longer throws.** `searchMeleeMachine` returns the machine, or nothing, with one
  line per step in `why`:
  1. the known uid: `not in the forge index`, `read failed in <forge>: <error>`, `kind 0x…, not a state machine`,
     or `n of 5 melee state names`;
  2. the `datapc64.forge` scan: state machines seen, assets read, assets that failed (first error), forges not
     in the index, TOCs the index walk skipped (first error);
  3. **new:** when that scan read cleanly and found nothing, the on-demand data forges (`MELEE_WIDE_FORGES`:
     `datapc64_ondemand(_set*|_playgo).forge`, never map or bank forges). Measured on Y11S3: 83,816 assets, 307
     state machines, **12.8 s**, only on this failure path. After read failures it is skipped: it would fail the
     same way.
  4. **new:** a partial match: a machine holding `Knife_Start` and at least `MELEE_MIN_NAMES` (3) of the 5 names
     (the most names wins, the known uid on a tie). The library notes it as a warning.
- `findMeleeMachine` keeps its signature (`searchMeleeMachine(src).found`).
- **`library.warnings`** (new optional contract field, `AnimLibrary.warnings?: string[]`) lists the sections that
  came out empty or partial and why, e.g.
  `melee: state machine not found (known uid 0x3465065301: …; datapc64.forge: …)`,
  `melee: no clip (91 clip refs, 6 blocks; clip 0x75683002: 38031 B in an unknown clip layout)`,
  `locomotion: 0 of 24 clips (clip 0x62D431EAEC: …)`, `deaths: …`, `fp: …`,
  `reads: N assets failed to read (first: …)`. It is absent when everything built (Y11S3, Y11S4).
- `stats.meleeMachine` is 0 without a machine; `stats.readErrors` is set when reads failed.
- The source (`AnimBuildSource`, all additive): `stateMachines` may return a `StateMachineScan`;
  `moreStateMachines`, `explain(uid)` and `readErrors()` are new. `forgeAnimSource(forge, { gameBuild })` reads
  through `readSub` / `forEachSubOfForge` with an error callback (new optional `onError` on both), so nothing
  it reads fails silently.
- `animRewalkForges(index)`: `['datapc64.forge']` when the melee uid is not indexed and that forge's walk skipped
  TOCs. The anim worker then reopens the index with `rewalk` once before building.
- `cli character anim melee` / `loco` print the warnings; `melee` exits 1 without a machine.

### Reads that fail are counted (`core/reader.ts`, extract worker, diagnostics)

- `ForgeReader.readErrors { count, first }` counts every `readAsset` that throws (decompression, I/O), with the
  forge and asset of the first. The callers still skip such assets as before.
- The extract worker compares the count before and after each job (characters, attachments, gadgets, map
  scenes, …): it logs `forge reads failed: N assets (first since the index opened: …)` and adds `readErrors` /
  `readError` to the job result.
- The asset service keeps the last such job per build; **Copy diagnostics** prints it as `Forge read errors`,
  plus an `Animation library` line (why it is unavailable, or its build, clips, locomotion and warnings).

### Main process and renderer

- `AnimLibraryService` passes the install's game build code to the worker (`library.gameBuild`; `gameBuild`
  dep in `assets/index.ts`: the build key's code, or the live install's resolved code). A build that ends without
  locomotion is a **failure**: `build failed: library built without locomotion for game build 10050079 (0
  clips): locomotion: 0 of 24 clips (…)`, counted towards the existing cap of 3 builds per session.
- The renderer's own check (`animLibraryGap`, `roundLoad.ts`) says which sections are missing and both builds:
  `out of date, without locomotion, first person (library v4, built from game build …, round game build …):
  <warnings>`. A real round without locomotion still fails, as before (`roundLoad.test.ts`).
- An empty `melee` list: `AnimLibraryStore.melee()` returns undefined, `meleePlay` returns null and the rig plays
  its procedural swing (`meleeSwing`); the FP knife falls back the same way (`fpMelee` → null). Tested.

### Stale cached libraries

`ANIM_LIBRARY_VERSION` is **not** bumped: the Y11S3 library is byte-identical, so a version bump would rebuild
every healthy library for nothing. Instead `animLibraryState` treats a game library **without locomotion** as
stale. The empty Y11S4 libraries that beta.6 built (`locomotion: []`) are rebuilt on the next round, and a library
that can't be built again (a broken install) is retried at most 3 times per session, then the error is shown.

## Before / after

`bun src/cli.ts anim melee` (stats), same index and Oodle DLL:

| Build          | Before                                                                                                                                                                          | After                                                                                                                                                                           |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Y11S3 10030685 | clipRefs 91, namedRefs 80, blocks 6, variantBlocks 3, **clips 220**, bytes 11,030,572, locomotion 24, actions 28, measured 24, deaths 139, dbnoActions 27, fpClips 9, fpMelee 4 | identical; `library.json` identical apart from `builtAt`, `clips.bin` byte-identical; `anim melee` and `anim loco` output identical                                             |
| Y11S4 10050079 | clipRefs 91, namedRefs 80, blocks 6, variantBlocks 6, **clips 0**, bytes 0, locomotion 0, actions 0, measured 0, deaths 0, dbnoActions 0, fpClips 0, fpMelee 0                  | clipRefs 91, namedRefs 80, blocks 6, variantBlocks 3, **clips 222**, bytes 11,035,088, locomotion 24, actions 28, measured 24, deaths 139, dbnoActions 27, fpClips 9, fpMelee 6 |

On Y11S4 the melee selection (22 entries) and the locomotion table (24 cycles, speeds, leads, lifts) print
exactly as on Y11S3. Build time from an open index: Y11S3 1.4 s, Y11S4 2.0 s (CLI, including the open).

The old decoder on Y11S4 with the new warnings:

```
warning: melee: no clip (91 clip refs, 6 blocks; clip 0x75683002: 38031 B in an unknown clip layout)
warning: locomotion: 0 of 24 clips (clip 0x62D431EAEC: 5925 B in an unknown clip layout)
warning: deaths: no clip
```

## Tests

- `animation.test.ts`: the Y11S4 layout decodes to the same tracks and packed bytes as Y11S3; out-of-order block
  indices are rejected; synthetic `AnimBuildSource` builds: the known uid, a machine nowhere (the library still
  builds, the warning names each step), a machine moved to the on-demand forges, read failures (no wide scan),
  the forge not in the index and a wrong kind, a partial machine (3 names yes, 2 or no `Knife_Start` no), an
  unknown clip layout with read errors, and a Y11S4-layout build equal to the Y11S3 one.
- `library.test.ts`: `forgeAnimSource` on synthetic forges (`core/testForge.ts`): an index built with one fake
  Oodle and read with a broken one (counted reads, `explain`, the scan report, `ForgeReader.readErrors`), the data
  forge missing from the index, TOCs the index walk skipped, and `animRewalkForges` before and after a re-walk.
- `animation.real.test.ts` (`R6_REAL`): the Y11S3 library has no warnings; opt-in Y11S4 case
  (`R6_GAME_DIR_Y11S4`, `R6_FORGE_INDEX_Y11S4`): every section builds, `Knife_Hit` decodes in the Y11S4 layout.
- `anim.test.ts` (main): a library without locomotion is stale; a build without locomotion fails with the game
  build and the warnings, retried up to the cap; `describe()`.
- `diagnostics.test.ts`: the `Forge read errors` and `Animation library` lines.
- `roundLoad.test.ts`, `anim.test.ts` (renderer): the gap message; an empty melee list gives no clip.

Gates: `bun run typecheck`, `bun run lint` and `R6_WORKER=1 bun run test` pass. Real data:
`R6_REAL=1 bunx vitest run --project forge packages/forge/src/animation/` passes (53 tests, the Y11S4 case
included).

## Defaults

No renderer switch: nothing changes the image on a healthy install. The wide melee scan and the data-forge
re-walk run only on their failure paths.
