# Integration log

How the 30 parallel units were landed on `main`. Each unit was built on its own worktree branch
from tag `scaffold`, checked with `check-owned`, merged with `--no-ff`, and typechecked after each merge.
Per-unit reports are in `docs/units/<NN>-<slug>.md`.

## Coordinator fixes

| Commit                        | Fix                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fix forge index sub-file wrap | Sub-file numbers were 16-bit, so assets with more than 65,535 sub-files (two in `datapc64.forge`) resolved to the wrong resource. The index now stores 32-bit sub numbers (format v2; v1 still loads) and `ForgeReader.read` verifies the uid. Found by unit 07.                                                                                        |
| Worker brief format           | Biome formats Markdown; `docs/units/BRIEF.md` failed `bun run lint` for every unit.                                                                                                                                                                                                                                                                     |
| Test helpers                  | Units 07 and 19 test helpers updated to 32-bit `entrySub`; unit 19 test expects index v2.                                                                                                                                                                                                                                                               |
| Asset hooks                   | `useAssetManifest` / `useSoundMap` re-fetch when a ui / sound job reports done (requested by units 19, 20).                                                                                                                                                                                                                                             |
| MapScene helper volumes       | Untextured closed volume meshes (shader classes 7 and 21, plus pure-red class 0 blocker walls) were placed as render geometry on every corpus map. They drew as boxes about 10 cm above the floors and blocked the line of sight at 34 real kills. They are now dropped (51–101 instances per map), and the MapScene build version is 3.                |
| First-person lean             | Lean is `0` none / `1` left / `2` right; this was verified on real replays (sprinting is lean 0 in 91 % of samples, and the map line-of-sight sweep puts 1 on the left). Unit 25 now always applies it. The eye moves 0.20 m sideways and 5 cm down standing, and 0.13 m crouched, calibrated against the real maps (`scripts/accuracy/lean-sweep.ts`). |
| e2e control hook              | `__r6test.call('playbackControl')` exposes the playback actions, the loaded round and `sceneAt(t)`, for the real-data first-person spec.                                                                                                                                                                                                                |
| Package exports               | `@r6/rec-parser` re-exports all of `match` and `serialize` (cached parsing, `matchOutcome`); `@r6/forge` re-exports the MapScene validator, GLB export, `MapSceneEmptyError` and `mediaLookup`. Requested by units 05, 12, 14.                                                                                                                          |

## Contract changes (all additive)

| Unit | Change                                                                                                                                                                                                                   |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 05   | `PlayerStats.teamkills?`, `tradedDeaths?`; `RoundStats.attackerTeam?`, `site?` (declaration merging in `shared/src/stats`). `ParsedMatch` gains `stats`, `outcome`, `timings`. Round cache format v2.                    |
| 07   | `extractOperatorImage`, `extractFonts`, `runUiJob` gain optional trailing options.                                                                                                                                       |
| 10   | `decodeMesh(forge, uid, opts?)`.                                                                                                                                                                                         |
| 11   | `MaterialDef` gains `emissive?`, `detail?`, `shader?`, `shaderClass?`, `albedoFromEmissive?`, `textures?` (local extension); `readTextureMap(…, opts?)`.                                                                 |
| 12   | `MapMaterial` gains `emissive?`, `emissiveColor?`, `detail?`, `depthWrite?`, `polygonOffset?`; `MapTexture.role` gains `'emissive'`; `uv0` documented as D3D/glTF v convention (textures uploaded with `flipY = false`). |
| 14   | `buildMediaIndex(forge, opts?)`.                                                                                                                                                                                         |
| 15   | `PlayableAudio` gains `codec`, `channelMask`, `channelMap`, `loop`, `truncated`; `plugToPlayable` returns `{ audio, info }`.                                                                                             |
| 20   | `Settings.ui.firstRunCompleted?`; coordinator: `InstallInfo.hubVideos?`.                                                                                                                                                 |
| 16   | `WwiseVoice` gains `soundId`, `bankId`, `cacheId`, `attenuation`, `weight`, … (module augmentation); `resolveEvent(…, opts?)`, `loadNames(text, banks?)`. Shared event ids: always pass the weapon `bankId`.             |
| 03   | `PlayerTrack.spectating?` (recording player spectating after death). Eye heights calibrated: stand 1.64, crouch 1.23, prone 0.66 m; lean offset −0.10 / +0.13 m; view quaternion carries no lean roll.                   |
| 17   | `SoundRecipe.source.rule?/confidence?`, `category?`, `label?`; `WeaponSound.player.silencedSingle?/silencedAuto?`, `name?`, `weaponClass?`, `confidence?`; `SoundMap.ambienceByMap?`, `stats?`.                          |
| 18   | `InstallInfo.version?`, `buildId?`, `replayCount?`; event `library:matchUpdated`.                                                                                                                                        |
| 19   | `JobState.jobId?`; `AssetStatus.oodle.version?/ok?/error?`, `cacheByKind?`, `queue?`.                                                                                                                                    |
| 02   | `ShotEvent.interval/slot/weaponHash/reserve`, `ReloadEvent.start/end/…`, `WeaponTrack.capacity/cadence/…` (interface augmentation in `channels/weapons/types.ts`). For a shot with `count > 1`, `t` is the last round.   |

## Findings that changed the research docs

- `0x29C80A40` is magazine + reserve; the reserve is `0x3E6D5B6D`; a shot is a drop in the total (unit 02).
- The property-tree tokenizer only reads the first section and does not follow `0x1b` links; units 01 and 02 handle this locally (`recordSections`, `walkRecord`).
- The ~628-shot research round is Chalet `Match-2026-11-25_20-06-26-22976` R04, not Villa.
- Mesh header: LOD/part counts sit one field later than `map3d.md` says; meshes with more than 65,535 vertices add a per-part index base (unit 10).
- Portraits and photographic UI art are stored upside down; square icons are not (unit 07).

## Real-data check after units 01–03 and 05

`cli match` on the Clubhouse corpus match: final 4:1, winner and win reasons per round, 35 kills with per-player K/D, headshot %, KOST, opening kills, trades, sites and operators; about 220 ms per round. Devices, health, loadouts and misc (unit 04) were still stubs.

## Merge log

| #   | Unit              | Result                                                                                                                                               |
| --- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01  | match-events      | merged                                                                                                                                               |
| 02  | weapons           | merged                                                                                                                                               |
| 03  | pawn-view         | merged; kill-aim p50 2.36°, all players attributed in 30/30 rounds; assembly falls back to possession `spectating`                                   |
| 05  | assembly-stats    | merged                                                                                                                                               |
| 06  | game-data         | merged                                                                                                                                               |
| 07  | ui-art            | merged (test helper fix)                                                                                                                             |
| 08  | gui-catalog       | merged; real `cli ui` on main: 26 fonts, 434 operators (702 PNG), 23/23 icons, 24 map art                                                            |
| 10  | mesh              | merged                                                                                                                                               |
| 11  | materials         | merged                                                                                                                                               |
| 12  | mapscene          | merged                                                                                                                                               |
| 13  | characters-models | merged; with unit 10 merged, Thermite builds body/head/fp arms/2 weapons (103 joints, Hips 1.010 m) in 0.84 s                                        |
| 14  | sound-media       | merged                                                                                                                                               |
| 15  | audio-codecs      | merged                                                                                                                                               |
| 16  | wwise             | merged; 654 banks, 395,349 HIRC objects, 0 size mismatches                                                                                           |
| 17  | soundmap          | merged; real `cli soundmap` on main (14+15+16+17): 654 banks, 1,250 recipes, 39/39 categories, 123 weapons (119/123 classified by structure), 17.5 s |
| 18  | library-main      | merged                                                                                                                                               |
| 19  | asset-service     | merged (test fixes)                                                                                                                                  |
| 20  | design-system     | merged; coordinator added `InstallInfo.hubVideos` (install listing of `videos/ui/*.webm`)                                                            |
| 23  | hud               | merged; HUD reserves 104 px (`CONTROL_BAR_PX`) for the control bar                                                                                   |
| 09  | map-world         | merged                                                                                                                                               |
| 22  | playback          | merged; control bar is 100 px                                                                                                                        |
| 25  | cameras           | merged; lean mapping and offsets recalibrated on the real maps (see Coordinator fixes)                                                               |
| 28  | sound-cues        | merged                                                                                                                                               |
| 29  | audio-engine      | merged                                                                                                                                               |
| 21  | library-ui        | merged                                                                                                                                               |
| 27  | tactical          | merged                                                                                                                                               |
| 04  | devices-health    | merged; 1,194 deaths / 336 DBNO / 23 revives over 171 rounds, no player returns from dead                                                            |
| 24  | engine            | merged; 20k-instance stress scene at about 100 fps                                                                                                   |

## First-person accuracy (real data)

`scripts/accuracy/fpv-accuracy.ts --corpus <mapscene root>` ray-casts the real MapScenes (5 corpus maps, 30 rounds) with the viewer's own camera sampler (`--eye app`):

| Check                                                   | Result          |
| ------------------------------------------------------- | --------------- |
| Feet on the map floor: median / p90 distance            | 0 / 2.8 cm      |
| Feet within 5 cm / 15 cm of a floor                     | 93.4 % / 97.4 % |
| Eye inside geometry                                     | 1.1 %           |
| Kill aim from the rendered eye (209 kills): p50 / p75   | 1.70° / 3.28°   |
| Kill line of sight clear (static geometry, opaque only) | 77 %            |

The remaining blocked kills are mostly shots through walls and destructible surfaces, which the replay does not record as destroyed.

## Open integration items

- Core `decodeTextureRgba` runs the WASM decoder out of memory at about 2048×2048, after which every later decode in that process fails; unit 08 decodes in strips locally. Format code 0 is BGRA8 and code 15 is 1 byte/px in UI textures (unit 08).
- Map art is missing for clubhouse, oregon and close_quarter; round win/loss share glyphs and need tinting (unit 08).
- `archiveEnabled` defaults to true in the settings contract; unit 18 only auto-archives once an archive folder is chosen.
- `WorkerClient.fail()` should ignore events from a worker it has already replaced (unit 19).
- 1,878 in-memory media are only the prefetch part of a streamed sound; look up the full file by `hash32` (unit 15).
- Double-click `.rec` to open is not wired in `main/index.ts` (unit 18).
