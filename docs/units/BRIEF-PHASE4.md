# Phase 4 worker brief (units 32–41)

This brief applies to every phase-4 unit, alongside the unit's own task. Read it fully, then read
`docs/units/BRIEF.md` (the phase-1 brief): its toolchain, environment, safety, licence and style rules
still apply unless this page says otherwise.

## The user's goal (verbatim)

> Graphics need to be identical. Barricades, melees and such need to work. Wall breaks need to work.
> Holes. such. There should be a loading bar when its still decoding stuff or equilevant as currently
> when you go to a replay it looks like... well nothingness because nothing has been loaded yet.

"Identical" means identical to the in-game Match Replay of Rainbow Six Siege X. We rebuild everything from
the user's own install, so aim for the game's look and behaviour as closely as the data allows, and
measure how close you got. Never fake data (no invented destruction, no hand-painted textures standing
in for game assets): when the replay or the forge does not say something, leave it out and report it.

## Where things stand (baseline, commit tagged `phase4`)

Screenshots of the current app on a real Outback round are in `%TEMP%\r6-e2e\phase4\baseline\`
(`load-*.png` while loading, `t60-*.png` / `t120-*.png` per view). Read them. In short:

- **Loading.** While the round parses and the map builds or loads, the viewport shows an empty sky with the
  HUD, floating characters and aim lines. There is no progress indication at all.
- **Map look.** Textured, but flat-lit and washed out; no map lights, no GI, no real sky. Several props show
  what look like mask / detail / packed textures as colour (black-and-white patterns on the truss, the
  table frames and crates). Walls show blotchy grey: the layered wall materials are not reproduced.
- **Characters.** Grey: the textures they bind are flat 8×8 placeholders; their real look lives in material
  layers that are not decoded yet. (A CSP bug that blocked GLB textures is fixed in `phase4`.)
- **Destruction.** None. Breakables are always intact. The parser already finds map barricades (misc
  `barricade`, with `data.despawn` when broken), bullet-impact decals whose target u64 is a breakable's
  map entity uid (misc `impact`), and gadget placements (reinforcements, shields…) as `DeviceTrack`s
  drawn as grey proxy boxes. Melee is not decoded. See `docs/units/04-devices-health.md` (Misc,
  Unknowns: `D354FE63`, `3D6AEEF5`, decal `k`/type values) and `docs/units/09-map-world.md` (breakables:
  intact visual lists, pre-fractured groups, 121–187 "pieceless" groups per map = runtime destruction).

## Shared contracts (coordinator, in `phase4`)

`packages/shared/src/contracts/destruction.ts` is where units 33, 34 and 35 meet:

- `DestructionEvent` (`kind: 'destruction'`, actions `hole` / `break` / `damage` / `repair`, by map entity
  uid `target` or replay `entityId`) and `MeleeEvent` (`kind: 'melee'`) are new `GameEventMap` kinds.
  They go into `RoundData.events` like every other event.
- `MapSceneManifest.breakables?: MapBreakable[]` and `MapPlacementGroup.fragment?`.

The renderer folds events with `t <= now`, so seeking is exact. You may extend these additively (new
optional fields or union members); report every change. If the real data does not fit the shape, add what
you need and explain it in your report rather than bending the data.

Engine systems `features/destruction` (unit 35) and `features/decals` (unit 41) are already registered in
`engine/systems.ts` as empty stubs; fill in their `register()`.

## Units

| NN  | Slug               | One line                                                                                                                                                                                                                                                                                          |
| --- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 32  | loading            | Loading screen with real progress (parse, map build, map load, characters, sound)                                                                                                                                                                                                                 |
| 33  | destruction-rec    | Decode destruction (walls, floors, hatches, barricades, props, reinforcements) and melee                                                                                                                                                                                                          |
| 34  | destruction-map    | MapScene breakables table: kinds, intact visuals, pre-fractured pieces, procedural surfaces                                                                                                                                                                                                       |
| 35  | destruction-render | Renderer: per-object breakables, holes cut in walls/floors, pieces, barricades, seek-exact                                                                                                                                                                                                        |
| 36  | gadget-models      | Real models for barricades, reinforcements, shields, drones, cameras, grenades, defuser …                                                                                                                                                                                                         |
| 37  | map-materials      | Map materials as in game: texture roles, packed channels, layered/blend materials, tints                                                                                                                                                                                                          |
| 38  | lighting           | Map lights, sun/sky/fog, GI or probes if decodable, tone mapping and post like the game                                                                                                                                                                                                           |
| 39  | characters-look    | Character materials (layers), and the melee swing on the procedural rig                                                                                                                                                                                                                           |
| 40  | destruction-sound  | Sound cues for melee, barricade and wall breaks, explosions on surfaces, impacts                                                                                                                                                                                                                  |
| 41  | decals             | Bullet holes, impacts, blood and scorch decals with the game's decal textures                                                                                                                                                                                                                     |
| 42  | fx                 | Muzzle flashes, impact puffs, explosions, smoke, flash, gas and fire effects (base `phase4-fx`)                                                                                                                                                                                                   |
| 43  | melee-complete     | Every melee swing: misses and hits on players, not only kills and destructible hits (base `phase4-melee`)                                                                                                                                                                                         |
| 44  | fx-textures        | The game's own particle textures and effect parameters for unit 42's fx (base `phase4-fxtex`)                                                                                                                                                                                                     |
| 45  | animations         | The game's character animations (decode 0x47B2697D keyframes) on the operator rigs, melee per weapon (base `phase4-anim`)                                                                                                                                                                         |
| 46  | frame-cost         | Frame time on high back under budget after lighting (stress scene 60 fps, minimap cost), same look (base `phase4-frame`)                                                                                                                                                                          |
| 47  | lighting-match     | Lighting from the data, not by eye: sun, sky, haze, grade, lamp scale, reflection probes; measured against the map art (base `phase4-close`)                                                                                                                                                      |
| 48  | characters-detail  | Character eyes (class-16 shader), layer detail normals, the remaining grey materials and missing default skins (base `phase4-close`)                                                                                                                                                              |
| 49  | locomotion         | The game's locomotion, idle, aim, crouch, prone, death, DBNO, reload and first-person melee clips from the blend trees (base `phase4-close`)                                                                                                                                                      |
| 50  | fx-params          | Decode the particle emitters (lifetimes, counts, sizes, velocities, spawn shapes) and find the blood effects (base `phase4-close`)                                                                                                                                                                |
| 51  | actions            | The rest of the game's character animation: blend-tree thresholds, aim sweep, directional deaths, DBNO, reload, gadget throws, first-person melee, turn in place (base `phase4-actions`)                                                                                                          |
| 52  | fx-complete        | The rest of the game's effects: per-emitter blend and lighting modes, sub-emitters, fx lights, muzzle flashes, debris, smoke/gas motion, flash pop, atlas capacity, real-round coverage of grenades (base `phase4-fx2`)                                                                           |
| 53  | lighting-reference | Calibrate exposure and the tone curve against in-engine game frames (hub videos), sky panorama for sky and reflections, low-sun shadow coverage, outer terrain, low preset, lamp shadows (base `phase4-light2`)                                                                                   |
| 54  | viewmodel-anim     | First-person weapon and arms animations from the game (idle, bob, sprint, ADS, recoil, reload, melee, gadget), plus the blend-tree speed mapping, aim mapping and third-person reload (base `phase4-vm`)                                                                                          |
| 55  | optics             | The game's weapon attachments from the replay loadout: real sight models, lenses and reticles, magnified scopes, barrels and grips, ADS sight line and scoped HUD, first and third person (base `phase4-optics`)                                                                                  |
| 56  | ads-polish         | First person like the game for every operator and sight: ADS size and centring with the real sights on the FP clips, the missing hip weapon, visible reticles, per-sight checks against footage (base `phase4-ads`)                                                                               |
| 57  | exposure-data      | The game's auto-exposure from data (the 33-value exposure-compensation block, EV range, adaptation), interiors and Outback's saturation against game references (base `phase4-wave3`)                                                                                                             |
| 58  | fp-gadgets         | First person complete: gadgets, drone controller, throwables, knife and shields in the hands with their FP clips; the viewmodel drawn with its own near plane so sights sit where the game puts them (base `phase4-wave3`)                                                                        |
| 59  | fx-data            | The remaining effect estimates from data: light peak units, stun white-out, smoke and gas cloud motion, flash pop, debris, per-weapon muzzle flashes (suppressors, shotguns) (base `phase4-wave3`)                                                                                                |
| 60  | light-balance      | Interior light against the sun from data (the sun strength convention, GI and lamp scale), Outback's terrain colour, bloom after the curve, the world's SSAO in first person (base `phase4-light3`)                                                                                               |
| 61  | tp-items           | Third person like the game: gadgets, throwables, the drone controller, the knife and shields in the characters' hands with the game's 3P clips; the aim sweep and lean from the data; the drone phone and the knife in first person (base `phase4-tp`)                                            |
| 62  | interior-match     | Interiors as bright as the game's: register the hub videos' interior frames (Clubhouse garage, Fortress hall, …) to viewer poses, then find from data whether the GI, the lamps or the exposure is low, and fix it (base `phase4-wave4`)                                                          |
| 63  | fx-light-occlusion | Effect lights that do not shine through walls: shadow or occlusion for the fx point lights (stun, frag, nitro, breach) from the game's own rule, at a frame cost the real maps can afford (base `phase4-wave4`)                                                                                   |
| 64  | tp-aim             | Third-person gun aim, ADS and lean from the game's sweeps (with the bone mirror map for left lean), lowered and sprint holds, the prone gadget hold, the item through a throw's swing (base `phase4-aim`)                                                                                         |
| 65  | lamps-emissive     | Every lamp the game lights (the pool draws 16 of 76 candidates in the Clubhouse garage), scene-referred emissive from the material data, and the GI on the registered frame's over-bright ceiling; measured on unit 62's registered Clubhouse frame (base `phase4-lamps`)                         |
| 66  | emissive-instance  | The per-instance emissive terms (instance data @ +128, TEXCOORDEMISSIVE, TEXCOORDEMISSIVECOLOR) and which emitters the game draws scene-referred; the garage window, the Calypso pool, Outback's signs and vending machines; a second registered interior frame (base `phase4-emissive`)          |
| 67  | reference-frames   | Identify and register the remaining hub-video interiors (y10s4 control room and the others) to viewer poses; with them pick the emissive selector, refit the scene and compensated constants, and settle Outback's vending machine and Villa's scene-referred emitters (base `phase4-ref`)        |
| 68  | tp-weapons         | The rest of third-person weapon handling from the game's clips: holster and draw on switches, shotguns, LMGs, shields and launchers, the pistol sweeps, prone yaw blending, the mirror damp time and the reload during a left lean (base `phase4-tpw`)                                            |
| 69  | scene-emissive     | Settle the scene-referred emissive: Outback's vending machine (w = 1, a = 0.1) saturates white at interior exposure; find a game reference for a w = 1, a > 0 emitter or the game's own handling of the term, and make the vending machines and Villa's scene materials match (base `phase4-fix`) |
| 70  | interior-light     | Close the interior brightness gap in the three registered hub frames (GI-lit walls 0.7–0.9 EV darker than the game, Kanal's glossy ceiling without reflections): the maps' reflection probes or specular environment, the probe irradiance scale and the interior exposure (base `phase4-fix`)    |
| 71  | held-models        | Draw what characters still hold without a model: the carried shield, the melee knife, the drone controller's phone and Gridlock's Trax, in first and third person, from the game's models and attach data, or show that the data has none (base `phase4-fix`)                                     |

Owned paths are in `ownership.json` (units 32–41). Several units share a file on purpose (for example
`mapscene/builder.ts` for 34, 38 and 41; `engine/mapSystem.ts` for 32 and 35; `data/**` for 32 and 36):
keep your edits there **small and self-contained** (a hook call, a new optional field) so the coordinator
can merge them. Put real code in your own modules.

## Setup, gates and report (differences from BRIEF.md)

Your worktree starts from tag `phase4`. In the worktree root:

```
bun install --frozen-lockfile
node scripts/guard.mjs
```

Gates before every commit:

```
bun run typecheck && bun run lint && R6_WORKER=1 bun run test
bun run check-owned <NN> --base phase4
```

If you need the fixtures, they are at `D:\Git\R6ReplayViewer\.fixtures` (`R6_FIXTURES_DIR`,
`R6_FORGE_INDEX`). Write outputs to `%TEMP%\r6-e2e\<NN>\`.

### Real-data screenshots

`apps/desktop/e2e/real-shots.spec.ts` (new in `phase4`) opens a real round and saves screenshots while it
loads and at chosen times / views. Make your **own** copy of the seed cache first (several units run at
once; never point two runs at the same cache folder):

```
xcopy /E /I /Q "%TEMP%\r6-e2e\phase4\seed-assets" "%TEMP%\r6-e2e\<NN>\assets"
set R6_REAL=1
set R6_SHOTS_ROUND=C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege\MatchReplay\Match-2026-11-26_20-04-49-3440\Match-2026-11-26_20-04-49-3440-R02.rec
set R6_SHOTS_CACHE=%TEMP%\r6-e2e\<NN>\assets
set R6_SHOTS_OUT=%TEMP%\r6-e2e\<NN>\shots
set R6_SHOTS_TIMES=60,120
set R6_SHOTS_VIEWS=fpv,follow3p,overhead,free
bun run --cwd apps/desktop e2e real-shots.spec.ts
```

The seed cache holds the forge index, the Outback map scene (441825219764), characters, UI art and the
sound index. Other maps build on first open (15–40 s). Corpus rounds for other maps are in
`docs/research/test-corpus.json`. **Read your screenshots** and compare them with the baseline. When your
work changes a cache format, bump that builder's version constant so stale caches rebuild.

Visual references for "identical": the game ships aerial 3840×2160 renders of every map (map art, see
`docs/units/08-gui-catalog.md`, extracted under `<cache>\ui\`), operator portraits and full-body renders
(`<cache>\ui\operators\`), and hub videos (`<game>\videos\ui\*.webm`). Use them to judge colour,
lighting and material response. You know Siege's look; say where you are guessing.

### Report and commit

Write `docs/units/<NN>-<slug>.md` (what you built, findings with numbers, e2e evidence with screenshot
paths, contract changes, integration needs, known gaps). Commit everything on your branch (several
commits are fine). Do not merge into `main`; the coordinator merges. End your final message with:
`PR: none — local branch <your-branch-name> (worktree <path>), head <sha>`.

## Working together

Units run in parallel and cannot talk to each other. Code against the shared contracts and the existing
APIs; when you need something another unit owns, use a mock or a local adapter in your own code and list
the need under **Integration needs**. The coordinator integrates real outputs after merging and may send
you follow-up work.
