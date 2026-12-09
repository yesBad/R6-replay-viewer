# Unit 09: Map world & placement (`map-world`)

Branch `worktree-agent-a9ab9eb6f6995f60e`. Owned code is in `packages/forge/src/world/**`, plus the header of
`packages/shared/src/math/worldToThree.ts`.

## What was built

| File                  | Contents                                                                                                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `world/index.ts`      | `catalogueMapForges(forge)`, `readMapPlacements(forge, worldId, opts?)`, `visiblePlacements`, `mapCodeName`, re-exports                                   |
| `world/placements.ts` | `collectEntities` / `buildPlacements` (the walker), `MAP_PLACEMENTS_VERSION`, contract augmentation                                                       |
| `world/scan.ts`       | Layout parsers: uid scan (plain, flagged and small uids), matrices, wrappers, inline wrappers, visual lists, layers, scatter lists, material swaps, AABBs |
| `world/source.ts`     | `WorldSource` abstraction (`forgeWorldSource`, `memoryWorldSource`), and `readExact`, the core-bug workaround                                             |
| `world/kinds.ts`      | Resource kinds and component class ids                                                                                                                    |
| `world/check.ts`      | Pawn-cloud loading, footprint alignment (mirror test), floor-height histograms, box previews                                                              |
| `world/cli.ts`        | `cli world list` and `cli world <worldId\|name> [--out] [--size] [--meshes] [--dump] [--no-fragments] [--no-scatter]`                                     |
| `world/world.test.ts` | 18 synthetic tests and 3 `R6_REAL=1` tests (Clubhouse, Villa, catalogue)                                                                                  |

### The walk (payload offsets; `payload[0]` is the kind, which is research offset `at+12`)

1. **World** `0xB4F9751B` (uid = replay `worldid`) references its **layers** `0xFAEB9AB4`. A layer is
   `u32 kind, u32 count, count × u64`. Layer members are layers (nested), entities `0x3ADFCF6C`, or group
   entities `0x745FDD6D`. A group entity is a prefab instance; its children are entities that are already in world space.
2. **Entity:** a 4×4 matrix at `+4`, row-vector form, which equals the three.js column-major element order. It is in the replay frame (metres, Z up).
   Components start at `+68`, and the uids found there are classified by their resource kind:
   - **Wrapper** `0x7DFEB735`: mesh uid at `+21`, material count at `+29`, material uids at `+33`, then an AABB
     component `0x6B2336E6` (6 × f32). The result is a `static`, `prop` or `backdrop` instance.
     The u64 at `+12` is the **LOD selector** `0x150C9436`: `u32 n`, then n records of 24 bytes
     (`u16 index, u16 0xFBF8, u32 0, u32 0x587758AB, f32 ratio, f32 distance, f32 ?`). `distance` is where that LOD
     ends, in bounding radii from the instance centre (for example, Chalet trees: 4, 8, 16; props: 3, 6, 10, 15).
     `parseLodSelector` (`world/scan.ts`) reads it, and placements carry it as `lodDistances` (placements version 4).
   - **Visual list** `0x49191185`: `u32 kind, u32 ?, u32 count, u64[]` of wrappers. This is the intact visual of a
     breakable and produces `breakable` instances.
   - **Breakable group** `0xADBF7FFE`: inline wrappers (same layout) holding the pre-fractured pieces. These produce `breakable`
     instances with `fragment: true`, and **only when `fragments: true`** is passed.
   - **Scatter list** `0xEE3E2373`: `u64 wrapper` at `+4`, `u32 byteSize` at `+13`, items at `+17`, 144-byte stride,
     with each item starting with a world matrix. These produce `prop` instances with `scatter: true`. A wrapper ref that follows the scatter
     marker is placed by the item matrices, not by the entity.
   - **Material swap** `0x73F86CAC`: see _Per-instance materials_.
3. uids come in three forms: plain (high u32 in 1..0xFFFFFF), flagged (top byte 0x80–0x84, e.g. prefab-instance entity
   uids), and small (< 2³²). Core `scanRefs` misses the last two, so `scanUids` handles all three.
4. **Classification.** The robust core centre is the median of the instance centres. The radius is
   `clamp(2 × p90 distance, 150, 400)` m. An instance is `backdrop` when it lies beyond the radius, is wider than 2 × radius,
   sits more than 150 m off the median height, or is more than 400 m tall. Of the rest, an instance whose scaled local extent is under 1.5 m becomes `prop`.
   `bounds` excludes backdrop and fragments, while `boundsAll` (augmented) includes them.

### Per-instance materials (for unit 11)

- Each entity's swap records are a counted list of 28-byte entries:
  `u16 seq, u16 0xFBF8, u32 0, u32 0x73F86CAC, u64 original, u64 replacement`.
  `materialUids` holds the wrapper slots with every swap whose original matches already applied. The wrapper's own slots are kept in
  `wrapperMaterialUids`, which is set only when a swap changed something.
- The swaps apply to every visual of the entity: wrappers, visual lists, pieces and scatter.
- The u16 is a sequential sub-object id, not a slot index. No entity on Clubhouse or Villa swaps one original to two
  different replacements.
- Group-entity swaps (27 on Clubhouse) all target the group's own visuals, so nothing propagates to children.
- **Placeholder:** `0x1FEC94B339` ("Override Me Flag", green albedo).
  - On Clubhouse it is a wrapper default in 4 entities. After the swaps, 0 instances still use it; the R6_REAL test asserts this.
  - Clubhouse has 1,030 swap records. They change materials on 3,599 instances (fragments included); on Villa the figure is 6,549.
- Class `0xAABDCF7C` (material uid plus tint colours, 3.5k on Clubhouse) is not emitted. It mostly repeats
  wrapper materials, and it looks like per-instance tint parameters.

## Key numbers (Y11S3 install)

|                                                               | Clubhouse `407193663917`                           | Villa `409325881472`                           |
| ------------------------------------------------------------- | -------------------------------------------------- | ---------------------------------------------- |
| Entities / layers / group entities                            | 13,833 / 73 / 273                                  | 15,920 / 54 / 404                              |
| Placements, default call (no fragments)                       | **11,187**                                         | **16,396**                                     |
| Placements, `fragments: true`                                 | **27,434** (≥ 23k ✓, research 23,428)              | 41,760 (research 31,438)                       |
| static / breakable / prop / backdrop                          | 4,368 / 2,004 / 4,669 / 146                        | 4,951 / 2,487 / 6,318 / 2,640                  |
| Scatter / fragments / mirrored                                | 2,110 / 16,247 / 0                                 | 7,036 / 25,364 / 0                             |
| Breakable objects / groups (groups without pieces)            | 1,997 / 330 (121)                                  | 2,487 / 556 (187)                              |
| Unresolved visuals / bad matrices / skipped scatter lists     | 0 / 0 / 11                                         | 0 / 0 / 22                                     |
| Unique meshes / materials                                     | 4,499 / 715                                        | 6,569 / 546                                    |
| Forges used (`forges`)                                        | 33 (prefabs from most PvP map forges + mesh banks) | 18                                             |
| Walk time (warm index)                                        | 5.8 s                                              | 3.6 s                                          |
| Thin-box floor peaks                                          | 0.5, 4.3, −0.2, −4.4 m                             | **14.6 m (3,520 m²)**, 10.6, 10.0, 6.0, 18.2 m |
| Pawn-cloud support: identity, then mirrorX / mirrorY / rot180 | **92.4 %**, then 73.1 / 65.8 / 69.7 %              | **88.9 %**, then 51.1 / 49.2 / 60.9 %          |

Notes on the table:

- The Villa 2F peak of 14.6 m matches research (14.5 m) and the replay 2F z ≈ 14.6 ✓.
- Every breakable has an intact visual. Its pieces fill the same space (intact-vs-pieces IoU median 1.00, p10 0.87–0.89), which is why
  fragments are opt-in.
- Groups without pieces reference only materials and `0x8C335D91` / `0x4A27C837` / `0x2FDE1A62` /
  `0x4E057822`, with no wrapper or mesh at any depth. They look like runtime (procedural) destruction, and they are counted in
  `detail.piecelessBreakableGroups`, not as unresolved.

### Mirroring and V orientation: MIRROR_X stays `false`

- **Map vs replay.** Pawn samples (from `.fixtures/clouds/<map>.json`, cleaned) stand on architecture boxes 92 % / 89 % of the time as-is,
  against ≤ 73 % / ≤ 61 % for every mirrored or rotated hypothesis (`footprintAlignment`). There is no mirror between map and replay data.
- **Handedness of the frame:**
  - Text textures are stored bottom row first.
  - Over 397 Clubhouse meshes, the tangent-frame determinant `det[dP/du, dP/dv, N]` is positive for 88 % of textured area.
  - Together these mean readable, non-mirrored texturing in a right-handed frame, so `MIRROR_X = false` was kept and only the header was documented.
- **Winding.** `(b−a)×(c−a)` agrees with the stored vertex normals for 99.9 % of LOD0 area (400 Villa meshes), so front faces are
  CCW. `addUpFacingArea` relies on this to exclude ceilings.
- **V orientation.** Mesh v indexes the stored texture rows directly (v = 0 is the first stored row, which is the GL convention).
  - Upload BCn raw and keep v as stored.
  - The "v' = 1 − v when the source stores D3D v" clause in `DecodedMesh.uv0` therefore does not apply.
  - PNG tools that write the first stored row at the top show textures upside down. That is an export artefact.

## E2E evidence

Commands run (outputs are in `%TEMP%\r6-e2e\09\clubhouse` and `…\09\villa`):

```
bun run --cwd packages/forge cli world 407193663917 --out %TEMP%\r6-e2e\09\clubhouse
bun run --cwd packages/forge cli world 409325881472 --out %TEMP%\r6-e2e\09\villa
```

- `clubhouse\top.png`, `side.png`, `slice-4.5.png`, `summary.json`
- `villa\top.png`, `side.png`, `slice-14.5.png`, `summary.json`

The pawn-cloud markers (red) fall inside the building footprints and the rooms of the 2F slice. The previews show architecture boxes,
coloured by height, framed on the cloud ± 25 m.

Gates:

- `bun run typecheck` ✓
- `R6_WORKER=1 bun run test` ✓ (52 passed)
- `R6_REAL=1 vitest run packages/forge/src/world` ✓ (21 passed)
- `bun run check-owned 09` ✓
- `bun run lint`: only the pre-existing `docs/units/BRIEF.md` format error, which is coordinator-owned.

## Contract changes (additive only; no file under `packages/shared/src/contracts` edited)

- **`PlacementInstance`** gains optional fields through `declare module '../contracts'` in `world/placements.ts`:
  - `localBounds`, `worldBounds`, `wrapperUid`
  - `fragment`, `scatter`, `mirrored`
  - `wrapperMaterialUids`
- **`MapPlacements`** gains optional `breakables` (`BreakableInfo[]`, indexed by `breakableGroup`), `boundsAll` and `detail`
  (`MapPlacementDetail`).
- `readMapPlacements` takes an optional 3rd parameter, `ReadPlacementsOptions` (`fragments`, `scatter`, `packageName`,
  `propMaxExtent`). The existing 2-argument calls are unchanged.
- **`MapForgeInfo`** (`world/index.ts`) gains optional `codeName`, `pvp` and `bytes`.
- New exports:
  - `MAP_PLACEMENTS_VERSION` (currently 2), `visiblePlacements`, `mapCodeName`
  - `buildPlacements`, `collectEntities`
  - `forgeWorldSource`, `memoryWorldSource`, `readExact`, plus their types
- `worldToThree.ts`: the header comment only. `MIRROR_X` is unchanged (`false`).

## Integration needs

- **Unit 12 (MapScene):**
  - `matrix` is a row-vector 4×4 in the replay frame, so `Matrix4.fromArray(matrix)` works directly under the world root rotation.
  - `materialUids` holds the per-slot materials with swaps applied.
  - Fragments are absent unless `fragments: true` is passed; use `visiblePlacements` if you opt in.
  - Honour `mirrored` (flip the front face). There are 0 mirrored instances on Clubhouse and Villa, but the flag is set per instance.
  - `backdrop` covers distant surroundings and terrain; `prop` covers small objects and scatter clutter.
  - Cache key: `MAP_PLACEMENTS_VERSION` plus `forges`. `forges` lists every forge read or referenced: world, layers, entities, wrappers, lists,
    groups, meshes and materials. It does **not** include the texture forges that materials point to.
  - Unit 12's measured mesh offsets (`nLods` at +80, `nIslands` at +88) concern unit 10 and `map3d.md`.
- **Unit 11 (materials):** use `materialUids` as the source of truth. `wrapperMaterialUids` holds the defaults when swaps
  applied. `collectMapMaterials` can call `readMapPlacements(forge, worldId)` as is.
- **Units 10 / 12 (V convention):** keep v as stored and upload BCn raw. The coordinator may want to reword the
  `DecodedMesh.uv0` comment, because the flip clause would turn every map texture upside down.
- **Units 07 / 08:** textures are stored bottom row first, so flip rows when writing PNGs for humans.
- **Unit 10:** `cli world --meshes` uses `decodeMesh`. Against the stub it falls back to boxes; with a real decoder it also
  produces triangle floor peaks.
- **Core (coordinator):** with containers holding more than 65,535 sub-files, `forge.read` can return a sibling, because `entrySub` is u16. The world code uses
  `readExact` as a workaround: it checks the uid and falls back to the matching sibling. The general fix belongs in
  `ForgeReader.read`. Until it lands, other `forge.read` callers (e.g. `decodeMesh`) remain exposed.

## Dependencies needed

None.

## Known gaps

- Scatter lists with 36-byte items (11 on Clubhouse, 22 on Villa) are skipped. Their layout has no matrix, and is probably packed
  positions with a rotation.
- Tint records `0xAABDCF7C` are not parsed into placements.
- The prop/backdrop split is a heuristic: the 1.5 m prop threshold and a 150–400 m core radius.
- The floor-height check uses thin placement boxes. The triangle-accurate histogram needs unit 10's decoder.
