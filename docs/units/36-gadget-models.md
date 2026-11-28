# Unit 36: gadget models

Devices and barricades now use the game's own models instead of grey proxies. Every spawn resource uid in a replay (`DeviceTrack.assetUid`, misc `barricade.assetUid`) resolves to a textured GLB built from the user's install. The asset service builds it on demand and the renderer draws it under the replay pose. Proxies are only the fallback.

## What I built

- **Forge, `packages/forge/src/gadget/`**
  - `records.ts`: resource kinds of the gadget chain (§Chain) and small matrix helpers.
  - `resolve.ts`: spawn uid → item → appearance → prefab entities → render parts. It also returns the category, operator, loadout slot and the default skin's materials. It works on any `WorldSource` (real forge or synthetic).
  - `build.ts`: `buildGadget` / `buildGadgets` write `<cache>/gadgets/<uid>/` with `manifest.json` (`GadgetAsset`), `model.glb`, `build.json` (cache key and stats) and an optional `preview.png`.
    - Builds use LOD0 only.
    - Rigid parts are baked into the prefab-root frame.
    - Skinned parts (drones, some throwables) become a glTF skin over the rebuilt rig in bind pose.
    - Materials and textures come from the character `MaterialLoader`, so the texture tier is honoured.
    - Drone wheels are detected geometrically (`detectSpins`) and listed as `spin` nodes.
    - `GADGET_BUILD_VERSION = 2`.
  - `names.ts`: the `uid → name / category` table (§Names). `lookupGadgetInfo(forge, uid)` names a uid without building it.
  - `cli.ts`: `cli gadget <uid…>` builds, `gadget inspect` prints the chain, and `gadget sheet` makes contact sheets of the previews. All accept `--uids-file`.
  - `assetVersions.ts`: `gadgets` → `gd<GADGET_BUILD_VERSION>`, so stale caches are rebuilt when the builder changes.
- **Asset service, `apps/desktop/src/main/assets/**` (additive)**
  - New job kind `gadgets`. As with `characters`, the key is a comma-separated uid list and each uid gets its own output directory and stamp (`MULTI_KEY`).
  - `ensureGadgets(uids)` mirrors `ensureCharacters`: it waits for active jobs, submits one job for the missing uids, applies a per-uid failure cooldown and returns `null` for uid `0` or non-uids.
  - `status().gadgets`, cache dir `gadgets/`, clearable, size by kind, and the texture tier counted in freshness.
  - In mock mode, `writeMockGadget` writes a manifest with no model (`error: 'mock mode'`) and the mock executor handles `gadgets` jobs.
  - IPC: `assets:ensureGadgets` in `index.ts`.
- **Extract worker, `main/workers/extract.worker.ts`**: `kind === 'gadgets'` → `buildGadgets` (`core/jobs.ts` is frozen). Everything else still goes to `runJob`.
- **Renderer**
  - `data/gadgets.ts`: `loadGadgets(uids)` (one IPC call; failures resolve to null and are retried next round), `gadgetModel(uid)` (GLTFLoader, cached per uid), `readyGadgetModel`, `instantiateGadget` (SkeletonUtils clone for skinned models, materials shared), `gadgetInfo(uid)` for names, the `useGadgets(uids)` hook, and `clearGadgetCache`.
  - `features/characters/devices.ts`: same `DeviceProxies` API (`group`, `count`, `update`, `clear`, `dispose`), so `characters/index.ts` is untouched.
    - It reads the round from `usePlayback` to map entity → `assetUid`.
    - Each device shows its proxy until the model has loaded, then swaps to the model.
    - Team ownership is a 9 mm team-coloured indicator light on top of the model, because the game draws no outline on gadgets. Reinforcements and barricades get no light; proxies keep their accent parts.
    - Drone wheels spin by the signed distance rolled ÷ wheel radius.
    - The device being viewed through is still hidden.
    - Map security cameras (uid `0`) are not drawn a second time (§Map cameras).
    - Barricades come from `round.misc` (§Barricades), and the module exports a `barricades` API for unit 35.
    - Test hook: `__r6test.call('devices')`.
- **Tests**
  - `packages/forge/src/gadget/gadget.test.ts`: synthetic chain covering the item / projectile descriptor / pieces-only prefab, child-entity matrices, the scatter skip and errors, plus the name table, matrix helpers and wheel detection.
  - `gadget.real.test.ts` (R6_REAL): 6 known uids, with name, category, size range, GLB, preview and drone spin checked.
  - `apps/desktop/src/main/assets/gadgets.test.ts`: on-demand builds, per-uid stamps, key validation, code-version staleness, clearing, mock mode and the mock executor.
  - `gadgets.real.test.ts` (R6_REAL): every corpus uid through `ensureGadgets` with the worker's own code path. It writes `%TEMP%\r6-e2e\36\corpus-gadgets.json`.
  - `cache.test.ts`: the expected size-by-kind keys now include `gadgets`.
- **e2e, `apps/desktop/e2e/36-gadgets.spec.ts`**
  - Mock round: devices draw as proxies (no models) and there are no console errors.
  - R6_REAL: on a real round, it seeks to several times, waits for models, and aims the camera at up to N devices and 2 barricades using `engine.setCamera`. The viewpoint is the most open direction found with `engine.raycast`. It also takes a follow3p shot.

## Findings and numbers

### Corpus (`R6_REAL=1`, corpus with edge cases)

The run covered 31 rounds and 1,738 device tracks; 1,478 of those tracks have a spawn uid. Cold build at texture tier 2:

|                                            |                                                                                  |
| ------------------------------------------ | -------------------------------------------------------------------------------- |
| Distinct uids (devices + misc barricades)  | **175**                                                                          |
| With a model                               | **174 (99.4 %)**                                                                 |
| Total build time                           | 41.6 s                                                                           |
| Build time per uid                         | median 137 ms, p90 333 ms, max 2.2 s (reinforcements, from pre-fractured pieces) |
| Second `ensureGadgets` (served from cache) | < 5 s                                                                            |
| Triangles (LOD0)                           | min 252, median 5,894, p90 10,080, max 19,022                                    |
| Models with ≥ 1 texture                    | 174 / 174 (510 textures)                                                         |

Adding the extra phase-4 match (R02 of `Match-2026-11-26_20-04-49-3440`) gives 188 distinct uids, 187 with a model.

**Model rate by device kind** (distinct uids with a model / total; track uses with a model / total):

| kind                | uids    | uses      |
| ------------------- | ------- | --------- |
| drone               | 39 / 39 | 219 / 219 |
| gadget              | 49 / 49 | 540 / 540 |
| projectile          | 67 / 68 | 654 / 670 |
| camera (with a uid) | 6 / 6   | 26 / 26   |
| blackEye            | 1 / 1   | 23 / 23   |
| misc barricade      | 13 / 13 | 651 / 651 |

Overall, 98.9 % of device tracks that have a uid get a real model. The one failure is `385049526209` (16 projectile uses): its item has no prefab entity behind its appearance.

The 260 device tracks without a uid are map security cameras (uid 0).

**Names**: 169 of 175 uids get a specific name (`source: 'table'`). The other 6 are generic ("Device"), because nothing in the data identifies them.

### Chain

The spawn uid is an item in `datapc64.forge`. There are three item kinds:

- `0x963A496D`: operator gadget item. It refers to its operator `0x11A20649` and to a shared category record `0x04868BFE`.
- `0x39FF90CE`: generic object (barricades, reinforcements, launcher rounds).
- `0x52F685F5`: projectile. Its appearance is behind a `0xB75B4226` descriptor.

From the item, the chain is:

1. Appearance `0x7FE5F877` (u64 @8).
2. Prefab refs `0xE261EA92`, in offset order: `[0]` world/deployed, `[1]` first-person held (skinned, with animations), `[2]` empty.
3. Prefab entity `0x3ADFCF6C` (matrix @4, components @68).
4. The entity's components: mesh wrappers `0x7DFEB735`, visual lists `0x49191185`, skeletons `0x8A6E72CB`, child entities and breakable groups `0xADBF7FFE` (inline pieces).

Matrices and frames:

- Child entity matrices are in the prefab's editor frame, so a child's transform relative to the root is `root⁻¹ · child`.
- The root itself is treated as identity. Roots carry editor offsets such as `T = (2.5, 0, 0)`, while the meshes are centred on the origin.
- The pivot is therefore the prefab root, which is the entity root that the replay positions.

Reinforcements have no intact visual; only pre-fractured pieces exist, so the pieces are drawn.

**Default skin.** Drones' own appearance material is a texture-less placeholder (purple base colour, shader class 19). The item's first skin record (`0xC53D0123`, @97 in drone items, before the list of more than 100 cosmetic skins) has an appearance whose material is the real default finish. A texture-less material slot is replaced by that skin's material. This happened for 36 drone uids; every other gadget already had textures.

### Names

Names are resolved in this order:

1. Exact uid table: barricades, the defuser, owner-derived entries, and the reinforcement uid family (step 623).
2. Operator slot 5 → that operator's unique gadget, slot 8 → drone.
3. Category record. One record is shared by every operator's copy of a general gadget; each was named from which operators carry it in the corpus, and the names were checked against the previews.
4. Replay hints (`gadget` / device kind).
5. A generic name, suffixed with the operator when one is known.

The four barricade uids differ only in width (all door height): `…92` 1.18 m, `…90` 1.42 m, `…91` 2.18 m, `…89` 2.60 m.

Generic objects with no operator record were named from the corpus owner survey (`OWNER_UIDS`) and the model preview. Entries marked **likely** are inferred from shape or timing only:

- Hatch Reinforcement `406076330074` (likely): a 2 × 2 m panel, deployed by many defenders.
- Trax Stinger `396495645780` (likely): ownerless hexagonal pads that spawn in clusters right after Gridlock's Trax canister.
- Kiba Barrier, KS79 Lifeline Grenade, Crossbow Bolt, Breaching Round, Pest, Candela, X-KAIROS Pellet, Cluster Charge Bomblet (likely), Armor Panel, Shumikha Grenade, Airjab.
- Denari, Rauora and Noor items, named by owner.

Noor's gadget name is not known, so it shows as "Device (noor)".

### Barricades

Barricades are `misc` objects of kind `barricade`: map default barricades, plus pre-spawned deployable shields, Black Mirror, Armor Panels, D.O.M. panels and Kiba walls. All 13 of these uids build. The pivot is the **top** of the panel, and the model hangs 2.1 m down the model's −Y axis. The replay entity rotation (for example `(0.707, 0, 0, 0.707)` plus yaw) stands the panel up in its frame.

The unit 33 misc decoder does not export that rotation yet, so **without `data.qx..qw` a barricade is not drawn**: its orientation in the doorway is unknown, and a flat panel would be wrong. With the evidence patch (§Integration needs), 21 of 21 barricades on R02 were oriented and drawn, and each sat flush inside its door or window frame in the screenshots.

A barricade is visible while `t < data.despawn` and it is not broken by a `destruction` event with its `entityId`. The latest `break` / `repair` at or before `t` decides, so seeking is exact. `barricades.setHidden(id, true | false | undefined)` overrides this for unit 35.

### Map cameras

Security cameras with uid 0 are map props. On R02's map (worldId 441825219764), 7 of the 8 replay camera positions have the camera meshes (`22439858518` + `22439858489`) in the map placements at exactly the replay position. The map scene already draws them, so the device layer draws nothing for them.

The 8th camera (57.6, 11.1, 47.9) has no placement within 3 m. It is probably in a placement fragment the probe did not read, so it is not drawn by either layer.

## e2e evidence

All paths are under `%TEMP%\r6-e2e\36\`.

- `gadget-shots\`: from `36-gadgets.spec.ts` on R02 at t = 10, 30, 56, 96, 104 and 135 s. Each time has `t<t>-follow3p.png`, close-ups `t<t>-<kind>-<uid|entity>.png`, and `t<t>-devices.json` (hook stats). At every time, **every visible device was a real model**: 8/8, 13/13, 18/18, 28/28, 25/25 and 22/22, with 0 visible proxies. The 8 hidden "proxies" are the map cameras.

  Close-ups I checked:

  | Shot                          | What it shows                                                |
  | ----------------------------- | ------------------------------------------------------------ |
  | `t10-drone-407956311459`      | Textured black drone on its wheels, with the blue team light |
  | `t30-gadget-417911064055`     | Reinforcement filling its wall section                       |
  | `t10-barricade-4027548669`    | Barricade flush in its frame                                 |
  | `t56-gadget-311807951223`     | Defuser case                                                 |
  | `t96-gadget-307477103266`     | Claymore upright on its legs                                 |
  | `t96-projectile-396495645780` | Trax stinger pads                                            |
  | `t30-gadget-238373641786`     | Mute jammer against a wall                                   |
  | `t96-follow3p`                | Reinforcements and panels in normal play                     |

  `t30-camera-238373641564.png` (Evil Eye) is blocked by a map prop.

- `shots\`: the coordinator `real-shots.spec.ts` on the same round, at t = 10, 56 and 96 s, in fpv, follow3p, overhead and free views. There are no regressions; gadgets are too small to see in overhead.
- `build\sheet-1.png`…`sheet-3.png`: contact sheets of all 188 corpus uid previews (geometry only) with name, category and triangle count. `build.log` is the CLI build log.
- `real\gadgets\<uid>\`: GLBs and previews from `gadget.real.test.ts`.
- `corpus-gadgets.json`: per-uid rows and the summary from the corpus test.
- `unit33-barricade-q.patch`: the local evidence patch (not committed).
- Mock run: `apps/desktop/e2e/artifacts/36-gadgets/mock-overhead.png` (gitignored).

## Contract changes (additive)

- **New `packages/shared/src/contracts/gadget.ts`**:
  - Types: `GadgetCategory`, `GadgetInfo`, `GadgetSpin`, `GadgetAsset` (`format: 'r6-gadget'`, `version: 1`), `GadgetRef`.
  - `gadgetUrl(uid, file)`.
  - Declaration merging:
    - `IpcInvokeMap['assets:ensureGadgets']: { args: [U64[]]; result: Record<U64, GadgetRef | null> }`
    - `AssetStatus.gadgets?: Record<U64, JobState>`
- `contracts/index.ts`: `export * from './gadget'`.
- `contracts/assets.ts`: `AssetKind` and `JobKind` gain `'gadgets'`, and the layout comment gains the `gadgets/<assetUid>/…` line.
- `ipc.ts` is unchanged (declaration merging is used instead).

## Integration needs

1. **Unit 33 (replay misc)**: export the barricade entity rotation. Without it, barricades stay undrawn. This is the change I applied locally for the evidence:

   ```ts
   // channels/misc/index.ts, after `if (ends.length) obj.data = { despawn: … }`
   if (life.q.length >= 4) {
     const r4 = (v: number) => Math.round(v * 10000) / 10000;
     obj.data = { ...obj.data, qx: r4(life.q[0]), qy: r4(life.q[1]), qz: r4(life.q[2]), qw: r4(life.q[3]) };
   }
   ```

   The renderer reads `data.qx/qy/qz/qw` (numbers or numeric strings).

   Optionally, add `DeviceTrack.assetUid?: U64` to `contracts/replay.ts`. It is a runtime field of the devices decoder (unit 04 report); the renderer reads it with a cast. Pre-spawned shields, Black Mirror and similar objects currently exist only as misc barricades (one pose each). That is enough to draw them, but they have no movement or destruction track.
2. **Unit 35 (destruction)**: `import { barricades } from 'features/characters/devices'`.
   - `list()` / `get(entityId)` return `BarricadeState`: `entityId`, `assetUid`, `pos`, `q`, `despawn`, `intactAt(t)`, `visible`, and `object` (the posed group in the replay frame).
   - `setHidden(entityId, hidden | undefined)` hides or shows one; `undefined` returns it to the replay's own state.
   - `destruction` events with `entityId` (`break` / `repair`) are already folded by the device layer.
3. **Unit 32 (data)**: `data/gadgets.ts` is standalone. Optionally re-export `useGadgets` / `gadgetInfo` from `data/index.ts`.
4. **Unit 39 (characters)**: no change is needed; the `DeviceProxies` API is unchanged. `dispose()` now also clears the gadget model cache.
5. **Unit 40 / HUD / kill feed / sound**: gadget names come from `gadgetInfo(uid)` (renderer), the `useGadgets(uids)` hook, or `lookupGadgetInfo(forge, uid)` (forge).
6. **Unit 41 (shared `main/assets`)**: my edits are additive. They are the `gadgets` entries in `DEMAND_BOOST`, `JOB_KINDS` and `MULTI_KEY`, `tiered`, `normalizeRequest`, the generalised characters branches in `runJob` (now `MULTI_KEY`), `ensureGadgets`, the status block, and cache.ts (`assetDir`, `CLEARABLE`, `listKeys`, `cacheBytesByKind`). The Settings › Assets UI can offer `clearCache('gadgets')`.
7. **Unit 34 (map scene)**: destroyed map cameras (uid 0) belong to the map scene layer.

## Dependencies needed

None. Only three.js's own `GLTFLoader` and `SkeletonUtils` (bundled with three) are used.

## Known gaps

- Barricades are not drawn until unit 33 exports the rotation.
- `385049526209` has no model (no prefab entity).
- Two uids have a skinned part inside a child entity with its own transform, and that transform is ignored (logged): `391794748337` X-KAIROS pellet and `388352500293`.
- Only the default skin is used. The replay does not say which cosmetic skin a player equipped.
- The wheel spin direction (sign of the rolled distance along the model's +Y) is not verified visually, because stills cannot show it. Spin is applied only to drones.
- Moving parts other than wheels stay in bind pose: Evil Eye / Black Eye turrets, jammer antennas, and the claymore laser. A camera's rotation is applied only through the entity root `q` the replay gives each device.
- Devices with no owner (the defuser, Trax pads) get the neutral amber light.
- One of the 8 map camera positions on R02 has no map prop nearby (§Map cameras).
- Names marked _likely_ above are inferred; Noor's gadget name is unknown; 6 uids keep generic names.
