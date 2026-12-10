# Unit 135: breakable windows and walls seen from outside (`mapLoad: { roundLayers }`)

Branch `fix/135-breakable-shells`. Feedback item 6: from outside, breakable windows and walls look like the same
material as the unbreakable windows; there seem to be two objects, an unbreakable one outside and the breakable
one inside.

| Switch                     | Default | What                                                                                                                                                                     |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `mapLoad: { roundLayers }` | on      | Draw only the World layers the round loads: main layers, and the optional layers that the round's game mode, game-mode settings, playlist or `additionaltags` switch on. |

`engine.experiment({ mapLoad: { roundLayers: false } })` and `engine.reloadMap()` (or
`R6_EXPERIMENT='{"mapLoad":{"roundLayers":false}}'` for the first load) draw every layer, as before.

## What was wrong

The outer object is not part of the window. It is a **closed panel** in an optional World layer that ranked Bomb
never loads, and the viewer drew every layer of the World.

- **The panel.** Wrapper 411701415554, mesh 411701415557 (a closed 1.02 × 1.5 × 0.21 m box with an inset bevel;
  a 1.97 × 2 m variant, mesh 411701422328), material 409928107927 (tintable, layered, grey and scratched). The
  entities carry tint records and collision. On Chalet every sampled breakable-glass face has one within 0.5 m:
  0.02 m inside the glass and 0.12–0.135 m outside it. Of the 45 panels ranked Bomb leaves off, 38 touch a
  breakable: glass (0.9 × 1.4 m and 1.9 × 1.9 m panes) and, with the 1.97 × 2 m variant, the basement's soft walls
  (3.8 × 3 m drywall faces and their stud frames). The 82 panels in main layers cover no glass and no soft
  wall (18 touch furniture): those windows are closed in the game too. The "plank cladding" spec 84 found over its
  reference wall's attacker side (INTEGRATION.md: merged chunk 606) has the same material; this unit did not rerun
  spec 84 to tell whether that instance is one of the panels left off.
- **Seen in the viewer** (spec 135, Chalet R04, before the fix): the centre pick of two of three windows from
  outside is `chunk:606|main` (the panel's merged chunk), the shot shows a grey slatted shutter in the window
  frame, and from inside the barricade and the breakable window show.
- **Ruled out first.** The wrapper flag component `0xE9019CA8` (combo `0100100101100` on the generated objects)
  is not a "never drawn" flag: 54 real drywall faces carry it too. The generated wood / plaster slabs have
  openings at every breakable (a ray through a window's centre hits nothing of them).

## What the game does

The World lists its layers in two record classes (research: [map3d.md §8b](../research/map3d.md)): main layers
(`0xC5B68CCF`), always loaded, and optional layers (`0x25CEE2BE`) that carry a tag after the layer uid. A round
loads an optional layer when its tag is listed by the round's game mode or one of its game-mode settings (a tag
among their references or their references' references), by the playlist (its own references), or in the header's
`additionaltags`.

- **Chalet, ranked Bomb**: 52 optional layers hold instances; the round switches on the two bomb-site layers and
  the playlist-wide layer 423855620 (252 instances). The panels sit in the layers tagged 285544544414 and
  387870817572, which no mode, setting or playlist in the corpus lists.
- **Corpus check** (43 rounds; Chalet, Outback, Clubhouse, Border, Lair; Bomb, Secure Area, Hostage; ranked and
  unranked): 35,755 replay hits (impact, decal and blood `entityId`, destruction targets) land on entities in a main
  or switched-on layer, **0** on the 932 placed entities that only switched-off layers hold.
- **16 maps**: 1–3 main and 50–71 optional layer records each; the rule gives each mode its own objective layer
  (Bomb 2448843976, Secure Area 890563061, Hostage 466195353) and every round the 423855620 layer.
- **Other maps** leave off other things: Border 33 cubes of 18.5–32 m (material 741555173) around 185 breakable
  walls, Clubhouse 67 flat 1.2 m cards, every map the other modes' objective props.

## What changed

- **Forge walker** (`world/layers.ts`, `world/placements.ts`; `MAP_PLACEMENTS_VERSION` 5): reads the layer records
  and their tags, maps every entity to the optional layers that hold it when no main layer does (nested layers and
  group-entity children inherit), and tags its instances (`PlacementInstance.layers`). It also lists, for the known
  activators (the modes and playlists in `@r6/game-data`, `LAYER_PLAYLISTS`, and the modes and settings those
  playlists list), which layers each switches on (`layerSources`). A record whose tag is not indexed stays a main
  layer.
- **MapScene builder** (`MAPSCENE_BUILD_VERSION` 11): the layer list is part of the group and merge-bucket keys, so
  an optional layer's instances never share a placement group or merged chunk with main-layer content.
  `manifest.layers` and `manifest.layerSources`, and `MapPlacementGroup.layers` (contracts: additive, optional). A
  world without optional layers builds the same placements as before; on a real map the main-layer content is the
  same, only the order of groups and chunks around the split ones moves.
- **Renderer** (`engine/map/roundLayers.ts`): the round's layers from its header (game mode, every `gmsetting`,
  `playlistcategory`, `additionaltags`). Placement groups whose layers are all off are emptied before the geometry is
  prepared (`prepare.ts` `withoutPlacements`): not drawn, not raycast, and their breakable objects dropped. A round
  whose game mode the scene does not list draws every layer. The map load key includes the round's activators, so a
  kept map (unit 99) reloads for a round of another mode. `engine.map().layers` reports the selection.

## Before / after

Spec 135 on Chalet R04 (`R6_135_EXP='{"layers":{},"all":{"mapLoad":{"roundLayers":false}}}'`, the map reloaded per
variant; 3 holed walls, 3 intact walls and 3 intact windows from both sides; local shots, not committed).

| Load              | Optional layers on | Groups left out | Instances left out |
| ----------------- | ------------------ | --------------- | ------------------ |
| `roundLayers` on  | 3 of 52            | 126             | 275                |
| `roundLayers` off | 52 of 52           | 0               | 0                  |

- **Windows from outside.** Off: two of the three windows show the grey panel; the centre pick is the panel's merged
  chunk (`chunk:606|main`). On: the window, its glass and the barricade behind it; the pick is the barricade. The
  third window had no panel either way. A window frame next to them still shows a panel: that one sits in a main
  layer, with no breakable glass behind it, so the game draws it too.
- **The same windows from inside.** Unchanged geometry; the room is lit by the daylight the panel blocked, and the
  barricade's gaps show it.
- **Walls.** The 3 holed and 3 intact soft walls look the same from both sides, before and after their holes (mean
  pixel difference 0–0.4 of 255), except one view whose wall gets a light pool a left-off prop shadowed (a 0.2 m
  objective prop 1.4 m from a 3,200 lm spot).
- **Targets next to left-off panels** (`R6_135_TARGETS`: the 3 windows and 3 soft walls nearest to one). From
  outside, off picks the panel chunk (`chunk:606|main`) on all six; on picks the barricade (2 windows), the window's
  breakable chunk, the basement soft walls' breakable chunk (1) or the wall's own decal layer (2). The basement soft
  walls showed a ribbed metal panel outside and a smooth panelled wall inside; with the switch on, both sides show
  the panelled wall. Mean pixel difference from outside 8–32 of 255 (13–85 % of pixels); from inside 0 for the walls
  and 0.4–32 for the windows, all of it light that now comes through the opening.
- **Switch off = master.** The `all` shots against the same views on master's build (MapScene 10): mean pixel
  difference 0.01 of 255, every view under 0.13.

## Frame cost

Spec 46 `-g "real round"` (Chalet R04, 9 views, `R6_46_DRAWS=1`) under the GPU lock, drift-balanced order on, off,
off, on, plus an earlier on run as a repeat. Means over the 9 views, ms:

| Run      | GPU p10 | GPU p50 | CPU p50 |
| -------- | ------- | ------- | ------- |
| on (rep) | 15.06   | 16.41   | 12.83   |
| on       | 14.94   | 16.33   | 12.48   |
| off      | 15.51   | 17.06   | 15.80   |
| off      | 15.13   | 16.45   | 12.58   |
| on       | 15.09   | 16.50   | 12.83   |

The first off run was slower in every view, including views with the same work, so the machine was busier then. The
back-to-back pair in the middle (off, on) differs by 0.04 ms. The switch is cost-neutral to slightly cheaper. It
draws 10–28 fewer objects per view, 2–5 % fewer triangles (e.g. t60-overhead 901 vs 929 draws, 6.09 M vs 6.22 M
triangles; t90-fpv 494 vs 511, 3.17 M vs 3.35 M), and it loads 37 fewer mapscene objects (4,423 vs 4,460).
An earlier off run is not counted: before `applyLaunchRoundLayers` the launch-time `R6_EXPERIMENT` did not reach
`mapLoad`, so that run was really on.

## Look parity (spec 86)

Spec 86 `-g real` (Chalet R04: 1 exterior and 3 interior views, `R6_86_EXP='{}'`) under the GPU lock, once with
`roundLayers` off and twice on. Mean pixel difference (0–255) and the share of pixels differing by more than 8:

| View | on vs on (repeat) | off vs on    | off vs on (2nd) |
| ---- | ----------------- | ------------ | --------------- |
| ext1 | 0.48, 0.72 %      | 1.44, 2.3 %  | 1.22, 1.6 %     |
| int1 | 0.22, 0.02 %      | 0.28, 0.03 % | 0.10, 0.01 %    |
| int2 | 0.45, 0.78 %      | 0.59, 1.1 %  | 0.29, 0.36 %    |
| int3 | 0.17, 0.05 %      | 0.24, 0.10 % | 0.09, 0.05 %    |

The interior views match within repeat noise. The exterior view differs in one place: in an 8 × 8 grid of the
frame, every cell matches the repeat's count of differing pixels except one, which has 659 against 26. There, a
lit beige strip behind a snow-covered rock is gone and the trees behind it show. Projecting the left-off groups
into the camera finds one: a 143 × 45 × 39 m emissive static mesh (mesh 3942, material 4623140280) 98 m away and
16–55 m up, in the optional layer tagged 423855621. Nothing in the corpus switches that tag on. The same tag holds
lights ranked Bomb leaves off, so the layer looks like another lighting setup of the map. This is the intended
selection, but no in-game shot confirms it (below).

## Still not like the game

- **Lights.** 404 of Chalet's 489 lights sit only in optional layers; 19 of them in layers ranked Bomb leaves off
  (tags 423855621 and 457147765943). The lighting build (`lighting/extract.ts`) still keeps every light and GI
  volume.
- **Distant backdrops.** The rule also leaves out scenery nothing in a replay hits, such as the 423855621 backdrop
  in spec 86's exterior view. The corpus check cannot confirm those (no hits either way). The rule is the same as
  for the panels, but no in-game screenshot was compared.
- **Unknown activators.** A mode that is not in `@r6/game-data` and not listed by a known playlist draws every
  layer, as before. Settings and playlists the scene does not list add nothing (in the corpus they only repeat the
  mode's tags or the 423855620 tag the header also gives).
- **Older builds.** A World without tagged optional records draws everything, as before.

## Tests

- `packages/forge/src/world/layers.test.ts`: the record classes and tags, entity membership (nested layers, group
  children, entities in a main and an optional layer), the tags of a mode, a setting and a playlist, instances
  tagged by the walker.
- `packages/forge/src/mapscene/mapscene.test.ts`: optional-layer instances in their own groups and chunks; the
  main-layer content is the scene without them.
- `apps/desktop/.../map/roundLayers.test.ts`: the round's layers, the fallbacks, the skipped groups, the load key,
  and `withoutPlacements`.
- e2e `135-breakable-shells.spec.ts` (real data).
