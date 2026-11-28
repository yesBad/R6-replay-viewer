# Unit 41: replay decals (`decals`)

Branch `t3/render-replay-decals` (local, no remote), from tag `phase4`.

Bullet holes, surface impacts, blood splatters, blood trails and pools from the replay are drawn on the map
with the game's own decal textures. The chain is: replay entry → decal definition → decal material →
textures. They appear at their replay time, are exact when seeking either way, and go away when their
surface does.

## What was built

| Part                | Files                                                                                                                                       | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract (additive) | `packages/shared/src/contracts/decals.ts`, export in `contracts/index.ts`                                                                   | `DecalLibrary` / `DecalDefInfo` / `DecalMaterialInfo` / `DecalLibraryStats`, `decalDefUid(k, type)`, `decalLibraryUrl()` (`r6asset://cache/decals/…`).                                                                                                                                                                                                                                                                                                                                                                             |
| Forge               | `packages/forge/src/decal/{def,seeds,library,index}.ts`                                                                                     | `parseDecalDef` (kind `0x65F6B5B2`). 54 seed uids, expanded to every decal definition stored next to them (101 on this build). `buildDecalLibrary` resolves def → Material (shader class 5) → textures: albedo, or the role-3 mask when there is no albedo, plus the BC5 normal. Textures are deduplicated and tier-capped with the MapScene `sanitizeTexture`. `writeDecalLibraryDir` builds into a temp dir and swaps it in, writing `library.json` last. `DECAL_LIBRARY_VERSION = 2`.                                           |
| Main process        | `apps/desktop/src/main/assets/{decals,decals.worker,decalsMock}.ts`, additive wiring in `assets/index.ts`                                   | `DecalLibraryService.ensure()`: deduplicated; stale/fresh is judged on version, install fingerprint and texture tier; it waits for a fresh forge index and gives up after 3 failures. It builds in its own worker (`decals.worker.ts`, forge opened read-only and closed after the build). It is triggered after every `ensureMapScene` and once 5 s after start (not under e2e). Under `R6_MOCK` it writes a procedural library in the real format (two rgba8 2×2 atlases: holes, blood speckles) under the real definition uids. |
| Renderer            | `apps/desktop/src/renderer/src/features/decals/*`                                                                                           | `model.ts`: replay misc → decal records with removal times, plus `DecalTimeline` (the time fold). `frame.ts`: placement math. `library.ts`: library and textures through `buildMapTexture`. `material.ts`: `MeshStandardMaterial` + unit 37's `patchMapFragment` + a decal patch (atlas cell, per-instance fade, blood tint). `conform.ts`: large decals follow the surface. `system.ts`: one `InstancedMesh` per definition, seek-exact visibility, cap, conform budget. `index.ts`: `register()` and the `decals` test hook.     |
| Tests               | 31 renderer unit tests, 10 forge, 6 main; R6_REAL: 2 forge, 1 corpus; e2e `41-decals.spec.ts` (mock), `41-decals-real.spec.ts` (real shots) | See Evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### Rendering details

- **Placement.** N = replay surface normal. V = the replay in-plane tangent when present (stretched blood:
  the shot direction projected on the surface). Otherwise V is a reference axis (world up on walls, +Y on
  floors) turned about N by a seeded angle. U = V × N, so the quad's front faces N. Extent =
  `def.size × scale` along (U, V). Centre = hit point + 2 mm along N, on top of polygon offset (−1, −4).
  Render order 3, after the map's own decals (2). Variant = seeded atlas cell. The seed is an FNV-1a hash of
  def, millimetre position and time, so it is stable across loads.
- **Time fold.** visible(t) = { d : d.t ≤ t < d.removeAt }, capped to the newest 2,048 (corpus maximum: 932
  world decals in a round). A key that counts the change points ≤ t means instance buffers are rewritten
  only when the visible set changes. Timed definitions update their alpha every frame while visible.
- **Removal.** Every removal is a pure function of the round:
  - `destruction` `break` without a piece list on the decal's target (map entity uid or replay entity id);
  - a `hole` whose radius covers the decal (except the hole made by the same shot that left the decal);
  - the despawn of a map-barricade replay entity (`misc barricade data.despawn`);
  - a timed definition's fade end.
  - A `break` with `pieces` keeps the decal, because the replay does not say which piece it is on.
  - Hidden breakables (`settings.render.showBreakables = false`) hide decals targeting them.
- **Skipped targets.** Decals on players (`pawnEntityId` targets) are not world decals. Decals on replay
  devices (drones, gadgets) would float, because devices are not drawn as geometry; `deviceDecals: true`
  keeps them until the device moves more than 10 cm or despawns.
- **Conform.** Decals of 0.35 m or more (blood, trails, pools) cast a ray grid along −N through the decal
  box (`def.depth`), with cells ≤ 10 cm and at most 14 per axis. Vertices land on the hit surface. Triangles
  with a miss, or straddling a step larger than 0.6 cells, are dropped, so the decal follows floors and
  walls and is cut at edges. The job is resumable within 3 ms per frame and puts decals visible now first.
  It uses the map's own `MapRaycaster` (`map.root.userData.raycaster`, replay frame at an identity root);
  `ctx.raycast` is the fallback, because it updates every world matrix per ray (~1 ms on a real map, against
  72 µs for the direct path).
- **Shading.**
  - Untinted definitions use albedo × colour, with alpha from the texture (BC3 alpha / BC1 punch-through)
    and `alphaTest` at the material cutoff for `mask` materials.
  - Tinted definitions (blood, trail, pool) replace the colour with a blood tint. Opacity is the texture
    alpha, or for the BC1 blood atlas (no alpha) a smoothstep threshold of luminance.
  - Mask-only materials (pool, timed decal) use the role-3 texture as the map: alpha = shape, rgb × base
    colour.
  - BC5 normals, AO and roughness come through unit 37's patch. Decals receive shadows and are clipped by
    the overhead floor clip (global clipping planes).

## Findings (numbers)

### Replay decal channel `6F97875F`

Each record is a u32 count followed by count × 82 B entries:

| Offset | Field                | Meaning                                                                                                                                                                            |
| ------ | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| @0     | u64                  | Target: map entity uid, or a small replay entity id.                                                                                                                               |
| @8     | u32 `type`           | Low dword of the definition uid.                                                                                                                                                   |
| @12    | u32 `k`              | High dword of the definition uid: **uid = k << 32 \| type** (verified for all 49 corpus uids).                                                                                     |
| @16    | f32 rgba             | [1,1,1,1] on impacts. [1,1,X,0] on blood, trails and pools, where X is 1.0–3.38 and correlates with the stretch; meaning unknown.                                                  |
| @32    | pos                  | Hit point.                                                                                                                                                                         |
| @44    | normal               | Unit surface normal.                                                                                                                                                               |
| @56    | in-plane tangent     | 0 on impacts. On 434 of 749 blood entries it is parallel (\|cos\| 0.99–1) to the shot direction projected on the surface.                                                          |
| @68    | f32[2] 2-D scale `c` | Impacts always [1,1] (15,645 of 15,645). Blood ≈ [1.55,1.62], or up to [1.04,5.15] when stretched (`c[1]` runs along the tangent). Trail and pool ≈ [0.52,0.535]. k = 93: [0.5,1]. |
| @76    | f32                  | 0.05, except 1.0 on k = 93. Not the size; meaning unknown.                                                                                                                         |
| @80    | u8[2]                | [0] is a constant flag per surface material (21 of 43 impact types set it); [1] = 1 on impacts.                                                                                    |

- No removal records exist: decals persist for the round unless their surface goes away or their
  definition is timed.
- The static snapshot carries the t = 0 decals: 133 in the corpus, left by the previous round.

### Families (corpus)

- `k = 2`: 43 bullet-impact types, one per surface material.
- `k = 3 F51CEB4C`: blood.
- `k = 6 0E39E93E`: blood trail while crawling.
- `k = 88`: elongated holes, 4×1 atlas.
- `k = 92 65757536`: blood pool, tinted (interpretation).
- `k = 93 1F866913`: timed cyan decal (fade in 0.25 s / hold 1.25 s / fade out 0.5 s; gadget unknown).
- `k = 104`: impact on a light-class material.

### Decal definition (forge kind `0x65F6B5B2`, 70 B)

| Offset    | Field                                                                                                                                                                                     |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| p4        | Material uid                                                                                                                                                                              |
| p12       | flags                                                                                                                                                                                     |
| p16       | Base size in m: 0.06 holes, 1.0 blood, 1.5 pool, 2.0 trail, 0.3 timed                                                                                                                     |
| p20       | 0.15 blood / 0.001 trail; jitter?                                                                                                                                                         |
| p24       | Projection depth in m: 0.1 holes, 1.0 others                                                                                                                                              |
| p28 / p32 | Atlas **rows / columns**. 256×64, 512×256 and 1024×128 textures have p28 = 1, p32 = 4 or 8, so p32 counts cells along the width. This swap was found during this unit; library version 2. |
| p36       | Timed flag, with fade in / hold / out floats at p37 / p41 / p45                                                                                                                           |
| p49       | Tinted flag: exactly the blood, trail and pool definitions                                                                                                                                |

### Library (Y11S3 install, tier 2)

- 101 definitions (75 textured), 101 materials, 61 textures, 6.28 MB; built in 476 ms.
- 0 unresolved materials or textures.
- 26 definitions are normal-only (no colour texture): the game only perturbs the surface normal, which a
  forward renderer cannot do. The corpus never uses them.

### Corpus resolution (`decals.real.test.ts`, 30 corpus rounds)

- 16,764 decal entries → 15,385 world decals; 718 on players and 661 on devices are skipped.
- **100 % of the definitions resolve and 100 % are drawable.**
- Per round: 294–932 world decals.
- Removals: 11 barricade despawns and 4 timed fades. No break or hole removals: the `phase4` replay decoder
  emits no `destruction` events yet (unit 33), so the rule is covered by unit tests only.
- Per-round table: `%TEMP%\r6-e2e\41\corpus-resolution.json`.

### Outback R02 (`Match-2026-11-26_20-04-49-3440-R02.rec`)

- 409 entries → 371 decals (356 impacts, 15 blood); 23 on players and 15 on devices skipped.
- 17 definitions; 22 textures (2.5 MB GPU).
- The library loaded 5.2 s after the map: build in the worker plus forge open.
- Visible decals by time: t10 5, t30 74, t60 149, t90 213, t120 332, end 371.
- 14 decals conformed (3,375 rays, 242–277 ms in total over two runs, in ≤ 3 ms slices).
- Draw calls: at most one per visible definition (17) plus one per conformed decal.

## Evidence

- **Unit tests** (`R6_WORKER=1 bun run test`: 103 files and 1,166 tests pass, 19 files skipped):
  - `features/decals/model.test.ts` (17 tests): misc parsing, uid, normal/tangent and scale fallbacks,
    sorting, pawn/device skips, every removal rule (break, partial break, hole vs own-shot hole, despawn,
    entity id, fade, device move), injection, timeline exactness forward and backward, cap (newest win),
    key changes, a 5,000-decal scale check, fade curve.
  - `placement.test.ts` (11 tests): frame orthonormal and right-handed for 5 normals × 3 seeds, size ×
    scale, tangent on V, reference axes, instance matrix ≡ framePoint, atlas cells; conform on a flat
    floor, an edge, a step, an occluder, no hits, resumable job ≡ one-shot; material plan modes and alpha
    test.
  - `system.test.ts` (3 tests): stub engine context and an in-memory library. Appear, conform, break removal,
    seek back, instance placement, hidden breakables, cap, missing library then loaded, injection.
  - Forge `decal.test.ts` (10 tests), main `decals.test.ts` (6 tests).
- **R6_REAL tests:**
  - `packages/forge/src/decal/decal.real.test.ts`: library build, ≥ 95 % of seeds textured (all are), known
    definition shapes, contact sheet `%TEMP%\r6-e2e\41\library\contact-sheet.png`.
  - `apps/desktop/src/main/assets/decals.real.test.ts`: the corpus resolution above.
- **Mock e2e** `apps/desktop/e2e/41-decals.spec.ts` (passes):
  - Injects 32 replay-shaped decals, snapped by raycast onto the mock building's north wall and floor.
  - Checks the library loads (mock, 0 texture failures, 0 unknown definitions).
  - Visible counts are 0 / 12 / 26 / 32 at t 5 / 21.5 / 60 / 120, and 12 again after seeking back.
  - All 26 visible decals are drawn and both large decals are conformed.
  - `engine.pick` at a hole's pixel returns `decals:<def> < decals < world`.
  - No console errors.
  - Screenshots: `apps/desktop/e2e/artifacts/41-decals/{t005-none,t021-half,t060-all,t120-late,t021-closeup,t060-room}.png`.
  - Copies and `evidence.json` in `%TEMP%\r6-e2e\41\`.
- **Real-data shots** `apps/desktop/e2e/41-decals-real.spec.ts`:
  - It copies `real-shots.spec.ts`, uses its own seed-cache copy `%TEMP%\r6-e2e\41\assets`, and writes to
    `%TEMP%\r6-e2e\41\shots\`.
  - `cluster-NN-before.png` / `-after.png` show the 7 densest decal clusters of Outback R02 from their
    surface normal (free camera), just before the first decal of each cluster and just after its last.
  - `t60-*.png` / `t120-*.png` repeat the baseline views (compare with `%TEMP%\r6-e2e\phase4\baseline\`).
  - `evidence.json` holds stats per time and per cluster.
  - What I read in them:
    - Rows of small dark bullet holes appear on the 2F wall between 0:34 and 0:26 (cluster 00).
    - Holes appear on floors and on a tablecloth (clusters 01, 05).
    - Blood shows on the office desk, the wall and the floor next to a body (cluster 03).
    - A blood splatter wraps a wall ledge and is cut where the surface steps (cluster 06).
    - The "before" shots show none of them.
- **Other e2e** re-run on this branch:
  - `24-engine` (map, context restore), `19-asset-service` (mock) and `smoke` pass.
  - `24-engine` stress scene failed at 23 fps against ≥ 58. It also fails at 18.9 fps with this unit's
    `register()` disabled, so it is machine load and not this unit.

## Contract changes (additive)

- New `packages/shared/src/contracts/decals.ts`: `DECAL_LIBRARY_DIR`, `decalLibraryUrl`, `decalDefUid`,
  `DecalDefInfo`, `DecalMaterialInfo`, `DecalLibraryStats`, `DecalLibrary`.
- `packages/shared/src/contracts/index.ts`: `export * from './decals';`.
- No existing type changed. `check-owned 41 --base phase4`: ok.

## Integration needs

1. **Unit 33 (misc decoder): expose the decal tangent and scale.** Without them the renderer falls back to
   corpus medians per definition (`FALLBACK_SCALE`). Stretched blood (16 % of blood entries) is then drawn
   round instead of elongated along the shot, and V is a seeded rotation. Suggested patch for
   `packages/rec-parser/src/channels/misc/index.ts` `parseDecals`:

   ```ts
   data: {
     type: hex32(type), k, size: r3(f(76)), nx: r3(f(44)), ny: r3(f(48)), nz: r3(f(52)),
     bx: r3(f(56)), by: r3(f(60)), bz: r3(f(64)), cu: r3(f(68)), cv: r3(f(72)),
   },
   ```

   Optional extras: `cr/cg/cb/ca` from @16..@31 and `u0/u1` from the u8 pair @80/@81. The renderer already
   reads `bx/by/bz` (ignored when zero) and `cu/cv`, so nothing else changes.
2. **Unit 36 or the coordinator: forge index export.** Add `export * from './decal';` to
   `packages/forge/src/index.ts`, then replace the relative imports
   `../../../../../packages/forge/src/decal/library` in `apps/desktop/src/main/assets/decals*.ts` with
   `@r6/forge`. Forge `index.ts` is not mine; the module's `index.ts` notes this.
3. **Coordinator (optional): asset code version.** Fold `DECAL_LIBRARY_VERSION` into `assetCodeVersion` if
   the asset status should report decal staleness. The decal service already checks its own version,
   fingerprint and tier.
4. **Unit 35 (destruction): keep the removal rule consistent.** Decals fold `destruction` events directly
   from `RoundData.events` per the contract (no runtime query API needed). If unit 35 interprets events
   differently (for example, partial breaks that hide the intact visual), the rule in
   `model.ts removalOf` should follow. A piece-accurate rule would need per-piece bounds in the manifest.
5. **Unit 33 / 35: entity id matching.** Removal matches decal targets against both `DestructionEvent.target`
   (map entity uid) and `entityId` (replay entity). Decals on deployed barricades and reinforcements use
   small replay ids.
6. **Unit 37 / 24: shared internals.** The decal material depends on `patchMapFragment` (shader chunk
   anchors `#include <map_fragment>` / `<uv_vertex>` / `<common>`) and on `map.root.userData.raycaster`
   having `raycast(origin, dir, far)` in the replay frame (with a fallback to `ctx.raycast`).

## Dependencies

None added. `bun.lock` and package.json files are untouched.

## Decisions and known gaps

- **Guesses (stated, not data):**
  - The blood tint `#7a0b0b` and the luminance threshold for the BC1 blood atlas: the colour is not in the
    definition or the material.
  - Roughness: 0.55 for blood, 0.85 otherwise (spec maps are not decoded).
  - The k = 92 and k = 93 meanings: pool, and an unknown timed gadget effect.
- **Not recorded by the replay:**
  - The atlas variant and in-plane rotation (seeded; the game randomises both).
  - The replay `size` field (@76) and the rgba X channel: meanings unknown, unused.
  - Definition `jitter` (+20) is unused.
- **Device and player decals are skipped** (devices are not drawn as geometry). Partial breaks keep their
  decals.
- **Conforming is approximate:**
  - It uses a ray grid, not exact triangle clipping (map triangles are not exposed).
  - Steps finer than a 10 cm cell are blended.
  - Rays only hit the map (not characters or gadgets).
  - Small decals (holes) stay flat quads and can overhang an outside edge by up to 3 cm.
- **The `mapscene/builder.ts` hook was not used:**
  - Decals are global, not per map. A separate `decals/` cache with its own version, fingerprint and tier
    rebuilds independently.
  - A code-version change does not force map-scene rebuilds.
  - `MapSceneSource` (unit 34) has no raw reads for definitions.
- **The library appears a few seconds after the first map on a fresh install.** It is fetched only once a
  map is loaded, with ≤ 6 attempts per map: Chromium logs a 404 as a console error. A library rebuilt
  mid-session is picked up on the next round.
- **Normal-only definitions** (26 of 101, unused by the corpus) cannot be drawn in a forward renderer.
