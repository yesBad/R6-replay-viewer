# Unit 40 — destruction sound

Melee, barricades, breakables, reinforcements, gadget deploy/destroy and bullet impacts by surface material,
rebuilt from the user's install. Research facts are in `docs/research/sound.md` §9.

## What I built

**Game-data scan** (`packages/forge/src/sound/soundmap/surfaces.ts`). One pass over the base forge plus the
per-map forges (25 files, 3.7–4.3 s) makes two joins the Wwise banks cannot make:

- impact decal type → surface material state. The chain is the impact FX entry `2FDE1A62` → decal set
  `4414BA06` + sound switch `1AF9DE1C` (Wwise ids after the marker `0x7D437CC0`).
- map entity `3ADFCF6C` → object sound components `3DD03AA5`, directly or through `DA478345` sets.

The parsers and the join are pure functions with synthetic-payload tests. `buildSoundMap` runs the scan before
the rules; a failed scan is logged and the build carries on without it.

**Soundmap rules** (`destruction.ts`, `rules.ts`, `build.ts`, `forgeProvider.ts`, `provider.ts`):

- **Per-material recipes.** The provider gains `eventSwitches` and `resolveSwitched`. The forge provider
  implements them with `resolveEventTree` / `findObject` / `switches` and `switchFallback: 'none'`.
  Material-switched events are resolved once per surface state that an impact decal can name.
  - States that play the default's media are left out.
  - Identical states share one recipe.
  - Layers whose media the install does not ship (not in the media index) are dropped. This happened for 16
    layers of the bullet impact; such a state then plays the default.
- **`bullet.impact`.** Now picked as the Bullets event behind the material switch
  (`structure:bullets-material-switch`); the old "most leaves" rule is only the fallback. It resolves to the
  same event (#1802166320) on this install, now for the right reason.
- **Melee.**
  - `melee.hit`: the material-switched event of `BNK_F_G_Jordan_Melee` (#4056870248), with per-material recipes.
  - `melee.swing`: that bank's unswitched events with alternatives.
- **Barricades: named events.**
  - `barricade.hit`: `Play_F_G_Barricade_Hit`.
  - `barricade.break`: `Play_F_G_Barricade_Remove` (+ `_Remove_Rumble`).
  - `barricade.deploy`: `_Deploy_Rumble`, `_NailGun`, and the armored barricade's `_Deploy_Rumble`.
- **Reinforcements.** `reinforcement.deploy` is the 3–6 s event of `BNK_G_Reinforcement` with the most
  alternatives (#2303763315).
- **Object sounds.**
  - Each distinct component list an entity uses becomes one hit / break / destroy set, by structure: short and
    quiet = hit, first other = break, a longer later one = destroy.
  - Entities map to set indices.
  - The most-used event per role is the generic `destruction.hit` / `.break` / `.destroy` recipe.
- **Gadgets by name.** `Play_[FS]_G_<Name>_(Destroyed|Destruction|Destroy|Plant|Planted|Deploy|Deployed|…)`
  gives `destruction.gadgets[<name>]`. It only works when event names are known (bank-embedded names or the
  wwnames list).
- **Fallbacks** for the rest (labelled `fallback:<src>`, confidence low):
  - `melee.hitPlayer` → `damage.npc` → bullet impact
  - `reinforcement.destroy` → `destruction.destroy`
- **Version.** `SOUNDMAP_BUILD_VERSION = 2` (`soundmap/index.ts`), plus per-category stats in
  `SoundMapStats.destruction` and a log line.

**Cues** (`packages/shared/src/cues/destruction.ts`, wired into `buildSoundCues`; `opts.destruction`,
default on). Every cue is positioned, carries the recipe priority (+10 for the perspective player), and
sorts after the existing kinds at equal t.

- **Impacts.** `round.misc` impact decals → `bullet.impact` for the decal's material.
  - Decals at t = 0 are skipped: they are map state, not hits.
  - Hits on one target within 60 ms and 1.5 m merge into one cue: +3 dB per doubling, at most +6 dB. This
    covers shotgun pellets.
  - At most 4 impact cues start per 100 ms round-wide.
  - All four values are in `CueTuning`.
- **`destruction` events.**
  - Map entity with object sounds → its hit / break / destroy by action and cause: damage and small holes =
    hit; explosion holes = break; breaks = break; explosion / breach / gadget breaks = destroy.
  - Barricades (matched by `entityId` against misc barricades): whole break = `barricade.break`; per-piece
    breaks and hits = `barricade.hit`; `repair` = `barricade.deploy`.
  - Anything else uses the generic categories; a bullet hole uses the material of that target's other decals.
  - Bullet holes that already have a decal (±120 ms, same target) play nothing more.
  - Melee-caused hits that have a matching `melee` event play nothing more.
  - Shotgun holes merge like impacts.
- **`melee` events.** The swing always plays (it follows the player). On a hit:
  - victim → `melee.hitPlayer`
  - barricade → `barricade.hit`
  - object or surface → `melee.hit` for the target's material, plus the object's own hit sound when it has one
- **Barricade despawns.** A misc `data.despawn` without a `destruction` break within 2 s → `barricade.break`.
- **Gadget events.** Use the per-gadget recipe, then `barricade.*` / `reinforcement.*` by name, then the
  generic gadget category.
- **Speed policy.** Unchanged: impacts, melee and destruction are not key cues, so above 2× they are dropped
  (a policy test covers this).

**Audio engine** (`features/audio`):

- **Voice groups.** New groups `impact` (8, 2 per target) and `destruction` (melee + destruction, 10, 3 per
  source). Buses come from the recipes: impacts → weapons, melee / breakables → foley, barricades /
  reinforcements → gadgets.
- **Occlusion.** Still `AudioFrame.raycast` = `ctx.raycast`, so it becomes hole-aware when unit 35 lands. The
  hook: a destruction cue calls `AudioEngine.invalidateOcclusion()`, so every voice re-raycasts on the next
  frame instead of after the 100 ms refresh. The count is in `stats().occlusionInvalidations`.

**Sound Lab.** Not changed: it is unit 17's code. The new recipes are in `SoundMap.recipes`, so they appear in
its recipe list (family "other"), but not as categories. See Integration needs.

## Findings and numbers

### Real soundmap

`R6_REAL=1 vitest run packages/forge/src/sound/soundmap/destruction.real.test.ts`. No wwnames list (default
first run). Results are in `%TEMP%\r6-e2e\40\destruction-stats.json` and `soundmap.json`.

- **Build.** 24–64 s on this machine, including the 4 s scan; the time varied with machine load.
  - Recipes: 1,250 → **1,539**.
  - Base categories: 39/39 still covered. Weapons: 123.
  - Size: 1.20 MB → **2.49 MB** (object sounds 0.58 MB).
- **Surfaces.** 94 impact decal types → 24 states of group 477349753. Per-material recipes: `bullet.impact`
  22 (23 states), `melee.hit` 12 (21 states).
- **Own recipes per new category.**

  | Category                | Recipes | Banks matched                                       | Rule (confidence)                     |
  | ----------------------- | ------- | --------------------------------------------------- | ------------------------------------- |
  | `melee.hit`             | 13      | BNK_F_G_Jordan_Melee #4056870248 (+12 per material) | material switch (medium)              |
  | `melee.swing`           | 2       | BNK_F_G_Jordan_Melee #547609054, #1341386386        | unswitched (low, guess)               |
  | `melee.hitPlayer`       | —       | fallback → bullet impact                            | fallback (low)                        |
  | `barricade.deploy`      | 3       | BNK_G_Barricade, BNK_G_ArmoredBarricade             | named (high)                          |
  | `barricade.hit`         | 1       | BNK_G_Barricade `Play_F_G_Barricade_Hit`            | named (high)                          |
  | `barricade.break`       | 2       | BNK_G_Barricade `_Remove`, `_Remove_Rumble`         | named (high; "Remove" = break, guess) |
  | `destruction.hit`       | 78      | BNK_S_Object, BNK_Global_Foley_Weapon               | game data + structure (medium)        |
  | `destruction.break`     | 117     | BNK_S_Object                                        | game data + structure (medium)        |
  | `destruction.destroy`   | 48      | BNK_S_Object                                        | game data + structure (medium)        |
  | `reinforcement.deploy`  | 1       | BNK_G_Reinforcement #2303763315                     | structure (low)                       |
  | `reinforcement.destroy` | —       | fallback → `destruction.destroy`                    | fallback (low)                        |

- **Object sounds.** 252 sets for 31,058 map entities.
- **Gadgets by name.** 8 (armorcrate, barbedwire, deployableshield, zapper, boobytrap, claymore,
  proximityalarm, spider) from bank-embedded names. More with wwnames.

### Real-round cues

`R6_REAL=1 vitest run packages/shared/src/cues/destruction.real.test.ts`, with the real soundmap. Results are
in `%TEMP%\r6-e2e\40\cues-real.json`.

| Round (Outback) | Impacts (mapped) | Impact cues | Merged | Per-material | Barricade breaks (despawns) | Explosions | Build |
| --------------- | ---------------- | ----------- | ------ | ------------ | --------------------------- | ---------- | ----- |
| R01             | 347 (347)        | 271         | 42     | 206          | 1 (1)                       | 3          | 26 ms |
| R02             | 394 (394)        | 293         | 50     | 211          | 1 (1)                       | 12         | 17 ms |
| R03             | 348 (348)        | 264         | 40     | 172          | 0 (0)                       | 16         | 12 ms |
| R04             | 330 (330)        | 281         | 32     | 214          | 0 (0)                       | 4          | 9 ms  |

- **R02 impacts by material.** 89 / 33 / 82 (default state) / 47 / 21 / 10 / 9 / 1 / 1 cues over 9 states.
- **No `destruction` / `melee` events yet** (unit 33). Their cues are covered by the mock-round tests.

### Tests

- `surfaces.test.ts`: parsers and join.
- `destruction.test.ts` (forge): rules, per-state dedupe, dropping missing media, roles, fallbacks, stats,
  determinism, and the build without a scan.
- `cues/destruction.test.ts`: 14 tests on local fixtures. Mock-round `destruction` / `melee` events come from
  unit 35 later; until then the tests build their own.
- `engine.test.ts`: occlusion invalidation, per-target impact cap.
- `policy.test.ts`, `voicePool.test.ts`.

## E2E evidence

- `apps/desktop/e2e/40-destruction-sound.spec.ts` (R6_REAL, real app, asset cache copy
  `%TEMP%\r6-e2e\40\assets`). It fetched and decoded **67 samples in 15 groups** with Chromium
  `decodeAudioInRenderer`: every one had duration > 0, rms > 0 and no NaN. Results are in
  `%TEMP%\r6-e2e\40\decode.json`.
  - Groups: all 11 categories, `bullet.impact` per material (22), `melee.hit` per material (12), object sounds
    (12), gadgets by name (6).
  - Durations: 0.18–3.31 s; minimum rms 0.0135.
- No screenshots: this unit has no visual output.
- **Gates.**
  - `bun run typecheck`: ok.
  - `R6_WORKER=1 bun run test`: 102 files, 1,153 tests passed.
  - `bun run check-owned 40 --base phase4`: ok.
  - `bun run lint`: fails only on two files I did not touch, unchanged since `phase4`:
    `apps/desktop/src/renderer/src/data/index.ts:44` and `features/engine/Viewport3D.tsx:19`
    (`useExhaustiveDependencies`). All my files are clean.

## Contract changes

All additive, all in `packages/shared/src/contracts/sound.ts`:

- **New type `DestructionSoundCategory`** (11 members).
  - I kept these out of `SoundCategory` on purpose. The Sound Lab (`features/soundlab/model.ts`
    `CATEGORY_SET`) and the mock soundmap (`mock/soundmap.ts` `CATEGORY_MEDIA`) keep exhaustive
    `Record<SoundCategory, …>` tables, so adding members there fails to compile outside my paths.
- **New types** `SoundDestruction`, `SoundSurfaces`, `SoundObjects`, `SoundObjectSounds`.
- **New optional fields.**
  - `SoundMap.destruction?`
  - `SoundRecipe.destructionCategory?` and `SoundRecipe.materialState?`
  - `SoundMapStats.destruction?`
- **`SoundCueKind` members** `'impact' | 'melee' | 'destruction'`.

Not a contract file, but shared: the `VoiceGroup` members `'impact' | 'destruction'` in `features/audio`.

## Integration needs

1. **assetVersions (coordinator).** `packages/forge/src/assetVersions.ts` `case 'sound'` should return
   `` `media${MEDIA_INDEX_REVISION}.sm${SOUNDMAP_BUILD_VERSION}` `` (import from `./sound/soundmap`).
   Without it, existing caches keep their old soundmap: no unit-40 sounds, but nothing breaks.
2. **Unit 33 (decoder).** `destruction.target` must be the map entity uid (decimal, as impact decal targets).
   That key selects the object's own sounds.
   - Barricades: `destruction.entityId` = the replicated barricade entity id (as `misc` barricades).
   - Set `cause`.
   - Set `pieces` for per-piece barricade breaks: present = partial (hit), absent = full break.
   - `melee.target` uses the same ids.
   - A gadget event's `gadget` name should be the game's gadget name (`Dazzler`, `barricade`,
     `reinforcement`, …) so the per-gadget recipes apply.
3. **Unit 35.** `ctx.raycast` should honour holes and broken objects at the playback time. On seek or a
   state change without a cue, call `AudioEngine.invalidateOcclusion()` if a host event exposes it. Add
   `destruction` / `melee` events to `createMockRound`, and a `destruction` part to `createMockSoundMap`
   (`packages/shared/src/mock/**`). The fixtures in `cues/destruction.test.ts` show the shape.
4. **Unit 17 / Sound Lab.** List `SoundMap.destruction.categories` (and per-material recipes). To add the
   unit-40 categories to `SoundCategory`, list them in `CATEGORY_SET` and the mock `CATEGORY_MEDIA` first.
   `main/sound/catalog.ts` reads only `map.categories`.
5. **Sledgehammer (unit 33 / later).** `BNK_G_SledgeHammer` has its own material-switched
   `Play_F_G_Sledgehammer_Hit`, `_HitWall`, `_HitHead` and `_Hit_Whoosh`. Not wired, because melee events do
   not say which melee weapon was used.

## Dependencies needed

None.

## Known gaps and guesses

- **Material state names are unknown** (no wwnames entry for the group or its states), so recipes are keyed
  by state id. Decals with no FX entry play the default-state impact.
- **`melee.swing` is a guess.** The two unswitched melee events with 5 alternatives at 1.1 s could be the
  full melee foley rather than a pure swing.
- **`melee.hitPlayer` has no source.** Blood decals do not map to a material, and the melee bank has no flesh
  hit, so it borrows the bullet impact (fallback, low).
- **`barricade.break` = `Play_F_G_Barricade_Remove`.** The name suggests removal; it is the only named
  breaking sound.
  - The barricade's own object component (`BNK_S_Object` #1169569710 break / #3810051258 hit) sits behind
    on-demand archetype chains. Walking those takes ~100 s, so it is not wired.
- **`reinforcement.destroy` has no source** (fallback to the object destroy); reinforcement families
  1311046928–35 and 770238024–27 are unclassified.
- **Object sound roles are structural.** Slot semantics are not named in the data. The generic
  `destruction.*` recipes are the most-used object events, which may be props rather than walls. Soft walls
  (procedural) reach material FX entries, not components, so their breaks use the generic recipe.
- **Size.** The soundmap carries 31,058 entity → set entries (0.58 MB).
- **Explosions.** No extra debris is added without a `destruction` event: inventing a break would fake data.
- **Hatches and glass** have no own category. They use object sounds when the entity has them, else the
  generic destruction categories.
