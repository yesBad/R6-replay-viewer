# Unit 34 — destruction-map (phase 4)

Branch `t3/mapscene-breakables`, base `phase4`. The MapScene now carries `manifest.breakables`: one
`MapBreakable` per breakable world entity. Each entry has its kind, the procedural flag, its runtime-cut
surfaces and impact profiles, and its intact visual and pre-fractured pieces. Visual and pieces are
`[placementGroup, instanceIndex]` pairs into the **final** placements. Pieces are emitted as hidden
`fragment: true` placement groups. MapScene build version 4 → **5**.

## What was built

| Where                                    | What                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forge/src/world/breakables.ts` (new)    | Reads breakable groups (`0xADBF7FFE`): body count; runtime-cut surfaces (multi-facet frames, unfolded outline bounds, outline vertex/triangle counts, half thickness); refs to impact profiles (`0x2FDE1A62`). The layout is in the module comment and `docs/research/map3d.md` §8.                                                                                           |
| `forge/src/world/placements.ts`          | `BreakableInfo` gained `surfaces`, `surfaceTypes` and `bodies` (cached per group uid). `MAP_PLACEMENTS_VERSION` 2 → 3.                                                                                                                                                                                                                                                        |
| `forge/src/mapscene/breakables.ts` (new) | `collectBreakableObjects` (final pairs per entity) → `classifyBreakable` (kind, procedural, world surfaces, surface → piece match) → `buildBreakables` (manifest entries + `BreakableStats`). Also `validateBreakables`.                                                                                                                                                      |
| `forge/src/mapscene/builder.ts` (local)  | Group key: `fragment` instead of the per-object `breakableGroup`, so breakables are instanced **across** objects and pieces are never merged with intact visuals. Fragment groups get `fragment: true`. Step 7b builds `breakables` after the final sort. `p.breakableGroup` = MapBreakable id for single-owner groups.                                                       |
| `forge/src/mapscene/source.ts`           | Placements are read with `{ fragments: true }`. `FORGE_SOURCE_VERSION` `forge-3`.                                                                                                                                                                                                                                                                                             |
| `forge/src/mapscene/cache.ts`            | `MAPSCENE_BUILD_VERSION = 5`.                                                                                                                                                                                                                                                                                                                                                 |
| `forge/src/mapscene/validate.ts`         | Calls `validateBreakables`. Errors: pair out of range or not on a breakable group, fragment flag that doesn't match intact/fragments, an instance owned twice, an orphan fragment instance, non-unit normal, `u` out of plane, `piece` out of range, `surfaces[0] ≠ surface`, bad U64s. Warnings: orphan intact instance, or fragment groups in a scene without `breakables`. |
| `forge/src/mapscene/preview.ts`          | Fragment groups are left out of every preview. New `breakablePreviewMeshes` and `writeBreakablePreviews`: kind colours, top view per floor slice over dark static context, plus a side view.                                                                                                                                                                                  |
| `forge/src/mapscene/glb.ts`, `cli.ts`    | GLB export skips fragment groups unless `fragments: true`. The CLI writes breakable previews and prints a breakables line. Its synthetic source now includes breakables.                                                                                                                                                                                                      |
| `forge/src/mapscene/fixture.ts`          | Synthetic breakables (`breakables: true`): soft wall, legacy walls, stud frame, floor, hatch, window, two crates sharing pieces, bottle, pieceless prop, missing mesh.                                                                                                                                                                                                        |
| Tests                                    | `world/breakables.test.ts` (3), `mapscene/breakables.test.ts` (11), `mapscene/breakables.real.test.ts` (`R6_REAL=1`, 3 maps), `apps/desktop/e2e/34-destruction-map.spec.ts` (`R6_REAL=1`, replay join).                                                                                                                                                                       |

Preview colours (`BREAKABLE_COLORS`): wall orange `240,150,60`, floor blue `70,150,255`, hatch magenta
`240,60,210`, barricade yellow `250,230,60` (never present), window cyan `60,235,235`, glass pale cyan
`180,245,255`, prop green `110,205,90`, other white `235,235,235`. Static context is dark grey
`62,64,70`.

## Findings (numbers)

All numbers are from MapScene build 5 without textures (`%TEMP%\r6-e2e\34\real\summary.json`). Every
scene validates with 0 errors and 0 warnings.

| Map       | Breakables | wall | floor | hatch | barricade | window | glass | prop  | other | Procedural | With pieces | Pieces | Fragment groups | Authored surfaces (on pieces / shaped outline) |
| --------- | ---------- | ---- | ----- | ----- | --------- | ------ | ----- | ----- | ----- | ---------- | ----------- | ------ | --------------- | ---------------------------------------------- |
| Clubhouse | 1,997      | 179  | 58    | 7     | 0         | 12     | 66    | 1,654 | 21    | 394        | 1,740       | 16,247 | 4,957           | 1,252 (1,023 / 541)                            |
| Villa     | 2,487      | 203  | 100   | 7     | 0         | 36     | 39    | 2,006 | 96    | 706        | 2,244       | 25,364 | 9,319           | 3,976 (3,390 / 1,762)                          |
| Outback   | 1,429      | 141  | 64    | 3     | 0         | 17     | 16    | 1,168 | 20    | 358        | 1,262       | 11,484 | 5,181           | 1,972 (1,209 / 728)                            |

**Kind rules** (`rule` counts in `report.breakables.rules`, Clubhouse):

- `pieces:prop` 1,477
- `surface:upright` 117
- `surface:panels` 94
- `pieceless:prop` 83
- `pieces:upright-slab` 62
- `pieces:glass` 60
- `surface:flat` 53
- `surface:panels-large` 17
- `surface:glass-pane` 12
- `surface:hatch` 7
- `surface:glass` 6
- `pieceless:flat-slab` 5
- `pieces:large` 4

The rules themselves are in the `mapscene/breakables.ts` module comment.

1. **Pieces vs merging.** Pieces live only in `fragment: true` groups. The real tests check that Σ pieces
   = Σ fragment instances. The validator checks that every pair is in range, owned once, and in a group
   whose flag matches. Synthetic tests decode every pair's matrix and entity uid.

   Fragment groups are shared between objects that use the same piece mesh: the two synthetic crates share
   one 8-instance group. On Clubhouse, 4,957 fragment groups hold 16,247 pieces.

2. **Kinds and barricades.** All kinds except `barricade` occur on all three maps. **Barricades are not
   map data.** No map entity carries one. Replay misc barricades carry their own asset uids (misc kinds
   `0x39FF90CE`, `0x963A496D`), so unit 36 must build them as gadget models.

   Cars' side windows come out as `window` (upright glass panes). Two odd objects on Clubhouse:
   - a flat 69-piece glass sheet at z −0.50, classed `glass`;
   - 2 m posts (0.23 m, 19 pieces), classed `prop`.

3. **Surfaces and soft-wall structure.** A soft wall is **three kinds of entity**:
   - **Drywall faces:** pieceless, one authored surface each, **2 cm** thick (`f32 0.01` half thickness).
     Openings show as shaped outlines.
   - **Stud-frame entities:** 3.0 m × 0.17 m with 21–33 pre-fractured studs; kind `wall`, rule
     `pieces:upright-slab`.
   - **Baseboard strips:** pieceless, about 4.8 × 0.11 m, one upright surface; kind `wall`.

   Wall counts by type:

   | Map       | Faces (m²) | Baseboards | Stud frames |
   | --------- | ---------- | ---------- | ----------- |
   | Clubhouse | 72 (934)   | 45         | 62          |
   | Villa     | 85 (1,027) | 51         | 67          |
   | Outback   | 75 (954)   | 10         | 56          |

   Over 90 % of authored surfaces are 2 cm thick. Every procedural wall's `u` is horizontal, so `size` is
   (width, height).

   **Floors** are flat authored surfaces with shaped outlines (hundreds of vertices around stairs). They
   total 1,861 / 2,918 / 2,367 m², mostly facing up; 1 / 11 / 2 face down, which are ceilings.

   **Hatches** are a 2.18 m frame plus two 1.97 m boards. Each board is a piece with its own flat surface
   (`surface.piece`). Windows carry their surface on the pane piece. Furniture carries panel surfaces on
   its pieces.

4. **Pieceless groups and the look of holes** (for units 35 and 37):
   - Pieceless groups are drywall faces, baseboards, floor tops, ceilings and mats. They have no debris
     meshes: the game cuts them at runtime.
   - Groups reference **impact profiles** (`surfaceTypes`, `0x2FDE1A62`). A profile holds:
     - impact sound `0x1AF9DE1C`;
     - particle set `0x37D814C2` (dust and chips);
     - decal types `0x4414BA06 → 0x65F6B5B2` (low 32 bits = the replay decal `type` hash `0x4D7F5Fxx`);
     - physics `0x1ED263F9`;
     - decal materials `0xA8BC4BED`.
   - What a hole shows is the 2 cm slab edge of each face. Behind it are the studs, which are separate
     breakables (0.17 m deep) with pre-fractured pieces.
   - **Stamps:** stud frames carry a `decal` blend material (`0x6087C98B88`, shader `0x157BF45621`). Its
     sheet holds lumber stamps ("WoodFine QC"), screw heads, rust streaks, dust and grain strokes. The
     studs' own wood atlas includes an end-grain strip, which is the break face. So the stamps are a
     blended submesh of the stud mesh, not separate entities.
   - **Not found:** I found no separate "edge" or "destroyed" material for drywall faces. The hole rim
     will need a procedural edge (two 2 cm faces, plaster colour) unless unit 37 finds one.

5. **Replay join** (`impact` / `decal` / `blood` misc `entityId` vs `MapBreakable.entityUid`):
   `34-destruction-map.spec.ts`, one corpus match per map, `%TEMP%\r6-e2e\34\replay-join.json`.

   Impact targets:

   | Map (rounds)  | Breakable | Other map entity | Replay entity | Unknown | On a breakable | On any map entity |
   | ------------- | --------- | ---------------- | ------------- | ------- | -------------- | ----------------- |
   | Clubhouse (5) | 231       | 1,527            | 144           | 156     | 11.2 %         | 85.4 %            |
   | Villa (8)     | 474       | 3,557            | 276           | 257     | 10.4 %         | 88.3 %            |
   | Outback (4)   | 59        | 1,113            | 108           | 139     | 4.2 %          | 82.6 %            |

   Kinds hit by impacts, and other joined events:

   | Map       | Impacts by kind                                | Decals on breakables    | Blood on breakables | Distinct breakables hit |
   | --------- | ---------------------------------------------- | ----------------------- | ------------------- | ----------------------- |
   | Clubhouse | prop 148, wall 59, hatch 20, other 3, floor 1  | 42 (floor 24, hatch 18) | 17                  | 100                     |
   | Villa     | prop 335, other 70, hatch 42, wall 26, floor 1 | 91 (floor 88, prop 3)   | 35                  | 191                     |
   | Outback   | prop 49, other 5, floor 2, wall 2, hatch 1     | 56 (floor 55, other 1)  | 14                  | 47                      |

   The earlier probe over **all** local rounds (Clubhouse 16, Villa 23, Outback 28) found 806 / 1,210 /
   701 breakable impacts, and walls hit 147 / 83 / 120 times.

   Decals on breakables are almost all on floors and hatches: they mark holes cut from above. The
   "Unknown" column is entities the map and the replay tracks don't place (5.6–9.8 %).

6. **Cost of fragment groups** (scene without → with pieces, no textures):

   | Map       | Placements     | Meshes        | LOD0 triangles   | Geometry      |
   | --------- | -------------- | ------------- | ---------------- | ------------- |
   | Clubhouse | 3,475 → 8,432  | 2,342 → 4,636 | 9.28 M → 11.95 M | 161 → 175 MiB |
   | Villa     | 3,078 → 12,397 | —             | 9.44 M → 14.57 M | 111 → 139 MiB |
   | Outback   | 3,201 → 8,382  | —             | 8.04 M → 10.28 M | 120 → 139 MiB |

   The no-texture build takes about 13–19 s per map; the first real-test run took 112 s for three maps.
   Pieces are 2.2–5.1 M triangles per map. The renderer must not draw them until they break.

## E2E evidence

**Previews** (Read and checked; colours as above): `%TEMP%\r6-e2e\34\real\`

- `clubhouse-breakables-top-{B,1F,2F,R}.png` and `clubhouse-breakables-side.png`
- `villa-breakables-top-{B,1F,2F,R}.png` and `villa-breakables-side.png`
- `outback-breakables-top-{1F,2F,R}.png` and `outback-breakables-side.png`

They show blue floor tops in every room, magenta hatches and thin orange wall lines along the interior
walls. Green props are scattered everywhere and cyan marks car windows.

**Real-data screenshots:** `%TEMP%\r6-e2e\34\shots\`

- Outback R02, with the Outback scene rebuilt as v5 with textures in my own cache copy
  `%TEMP%\r6-e2e\34\assets`.
- "map ready: true after 47641 ms", including the v5 rebuild.
- Files: `load-00..24.png`, `t60-{fpv,follow3p,overhead,free}.png`, `t120-*.png`, `console.txt`.
- The scene loads and renders normally, and the console shows no errors.

**Loader draws fragment groups (yes).** `apps/desktop/src/renderer/src/features/engine/mapLoader.ts` and
`map/culling.ts` never read `fragment`. Each fragment group becomes an ordinary `breakable` InstancedMesh.
It is hidden only when `showBreakables` is off, and that hides the intact walls too. So today the app draws
+4,957 (Clubhouse) to +9,319 (Villa) extra instanced meshes inside the intact geometry. They are invisible
except for z-fighting and cost, but they are real draw calls. Unit 35 must skip them.

**Replay join:** `%TEMP%\r6-e2e\34\replay-join.json`. Run it with
`R6_REAL=1 bun run --cwd apps/desktop e2e 34-destruction-map.spec.ts` (passes, 2.9 min). Its own cache is
`%TEMP%\r6-e2e\34\join`.

**Tests:** `R6_REAL=1 bunx vitest run packages/forge/src/mapscene/breakables.real.test.ts` passes for all
3 maps (112 s cold, 10 s cached).

## Contract changes (additive, `packages/shared/src/contracts/destruction.ts`)

- New `MapBreakableSurface { center, normal, size, thickness, u?, piece?, outlineVertices? }`.
  `MapBreakable.surface` now uses it; it is the same shape plus optional fields.
  - `u`: the in-plane axis of `size[0]`.
  - `piece`: the index into the `fragments` pairs whose slab realises the surface (hatch boards, glass
    panes, furniture panels).
  - `outlineVertices`: the authored outline's vertex count, when greater than 4 on a single-facet surface.
- `MapBreakable.surfaces?: MapBreakableSurface[]`: every runtime-cut surface, `surface` first. Present
  only when there are 2 or more.
- `MapBreakable.surfaceTypes?: U64[]`: impact-profile uids (`0x2FDE1A62`).
- **Semantics (no type change):**
  - `MapPlacementGroup.breakableGroup` is now the **MapBreakable id**, set only when every instance of the
    group belongs to the same object. It used to be a per-object index that kept breakables from being
    instanced.
  - Renderers should use `MapBreakable.intact` and `fragments` pairs, not `breakableGroup`.
  - Scenes without `breakables` (pre-v5 caches, mock scenes) still validate and load.

## Integration needs

- **Unit 35 (destruction-render):**
  - **Skip or hide `fragment: true` groups** at load. Today they are drawn (see above).
  - Hide and show instances per pair (`intact` on break → `fragments`).
  - `surface` / `surfaces` with `u` and `thickness` give the plane to cut holes in. Hatch boards are
    pieces (`surface.piece`), so a hatch breaks by swapping boards, not by cutting.
  - Soft-wall faces and their studs are **separate breakables**. Nothing links them; group them by
    proximity, i.e. a face plane within 0.1 m of a stud frame's mid-plane.
- **Unit 33 (destruction-rec):** `DestructionEvent.target` / misc `entityId` = `MapBreakable.entityUid`
  (exact join, see the tables above).
- **Unit 37 (map-materials):**
  - Stud frames have a `decal` blend submesh (stamps, screws, rust).
  - Drywall faces are 2 cm slabs with no edge material; the hole rim needs a procedural edge.
- **Units 40 / 41 (sound, decals):** `surfaceTypes` → impact profile → impact sound, particles and decal
  types. The low 32 bits of the decal type equal the replay decal `type`.
- **Unit 36 (gadget-models):** barricades are not in map data; build them from the replay misc asset uids.
- **Coordinator:**
  - The `@r6/forge` entry can't be imported by Playwright's Node loader: `catalog/index.ts` imports
    `known-icons.json` without `with { type: 'json' }`. My spec imports `core/forge`, `mapscene` and
    `world` by relative path.
  - `docs/units/12-mapscene.md` (not mine) still describes `breakableGroup` as a per-object index.

## Dependencies needed

None.

## Known gaps

- No `linked` pairing of drywall faces with their stud frames or of floor tops with ceilings below. The
  data has no link; only proximity.
- Bent or faceted surfaces (header N > 1) are emitted as one `MapBreakableSurface` per facet in
  `surfaces`. `outlineVertices` is omitted for them, because the outline is shared in an unfolded space.
- The per-cell `0x273A7978` records, the half-edge, boundary-edge and other classes (`0xB6CB356D`,
  `0xB253CE1B`, `0xE95F7EAC`) are identified but not read. An exact cut outline would need the vertex
  records, which are read only as counts.
- Baseboards share the `wall` kind with drywall faces; they are told apart by surface height (< 0.5 m).
- The flat glass sheet and posts on Clubhouse may be misclassified (`glass` / `prop`).
- Gadget-to-barricade validation is inconclusive beyond "no map entity".
- The CLI's synthetic source now includes breakables, so its counts differ from phase 3.
