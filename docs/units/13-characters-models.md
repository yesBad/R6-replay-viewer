# Unit 13 — Character & weapon models (`characters-models`)

Owner paths: `packages/forge/src/character/**`.

## What was built

`buildCharacter(ctx, heroName, opts?)` turns a replay `heroname` into `<cacheDir>/characters/<heroName>/`:

| File                                    | Content                                                                                                                                                                                                                                                                                                          |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`                         | `CharacterAsset`: skeleton (hash, Mixamo name, parent, inverse bind, bind position), sockets, heights, part and weapon URLs. Always rewritten, and always written last.                                                                                                                                          |
| `body.glb`, `head.glb`                  | Third-person skinned parts. They share one rig: every rig node is a glTF node with TRS and `extras.hash`, and each binding is one mesh with its own standard glTF skin.                                                                                                                                          |
| `body_lods.glb`, `head_lods.glb`        | The game's own LOD 1…n of the third-person parts (the mesh resource's later island-table LODs, about half the triangles per level): same rig and skin joints, nodes `<node>_lod<k>` with extras `r6lod`, untextured materials named like LOD0's. `CharacterPart.lods` lists the URL and the triangles per level. |
| `fparms.glb`                            | First-person body (group 2 of the body appearance). It has its own rig.                                                                                                                                                                                                                                          |
| `weapon_<slot>.glb`                     | Rigid weapon models (slot 2 primary, 3 secondary, …), LOD0.                                                                                                                                                                                                                                                      |
| `build.json`                            | Cache key (build version, forge-set key, texture tier, previews) and per-part statistics.                                                                                                                                                                                                                        |
| `preview_front.png`, `preview_side.png` | Optional bind-pose previews. Without decoded geometry these show a stick figure of the skeleton.                                                                                                                                                                                                                 |

The pipeline modules, all in `packages/forge/src/character/`:

- `records.ts`: pure parsers for operator `0x11A20649`, item, appearance `0x7FE5F877`, binding `0x7DFEB735` and skeleton `0x8A6E72CB`.
- `forgeRead.ts`: uid-verified sub-file reads (see Integration needs).
- `resolve.ts`: heroname → operator record → slot items → appearance groups → model containers `0x590E73FB`, scanned recursively, → bindings and skeletons.
- `rig.ts`: rebuilds the bone hierarchy. It merges the main skeleton with attachment and sub-skeletons by bone hash, places each skeleton's relative frame through a node it shares with an already-placed skeleton, and builds the manifest skeleton.
- `glb.ts`: LOD extraction (`extractLod0`, `extractLod`), skin weights, bind-pose bake, and the `@gltf-transform/core` writers.
- `materials.ts`: unit 11 materials and textures converted to embedded PNGs.
- `preview.ts`: bind-pose previews.
- `cli.ts`: `cli character <heroName…> [--out dir] [--force] [--tier N] [--no-preview]`, plus `character list` and `character inspect <heroName>`.

In production, geometry comes from unit 10 `decodeMesh` and materials from unit 11 `readMaterial` / `readTextureMap`. Tests can inject a different decoder through `opts.deps`.

## Key findings and numbers

- **Chain** (verified for all 65 corpus heronames): name `0xD0EC9CCC` → operator `0x11A20649`.
  - The name uid is a u64 at `base+888`, where `base = 8 + depCount·8`.
  - There are 23 slots at `base+32+s·37`: tag `0xC0D41B08`, item u64, slot byte at +12.
  - The item kind is body `0x03590DC3`, head `0x9095ABAE`, weapon `0x1C5C0E2D` or gadget `0x963A496D`. The appearance uid is the u64 at +8.
  - The appearance has 7 groups at +79. Group 0 is third person and group 2 is the first-person body.
  - Variant operator records refer to their base record; the base record is preferred.
- **Binding:** n × 80 B starting at 20, each `{0xF8321ADC, boneHash, 16 f32 inverse bind (column-major), 8 B}`. Then the mesh uid at `end+1`, the material count at `end+9`, and the material uids from `end+13`.
- **Skeleton:** node = `{u64 uid, 0x71EDFDE3, boneHash, 02 + parentUid | 03, …, 0x8D37C90B, model pos4 + quat, local pos4 + quat}`. The hierarchy is the parent-uid graph.
- **Bone hashes** are CRC32 of Mixamo names, e.g. Hips `0xDED10611`, Head `0x07C159A2`, LeftFoot `0x58988870`. They are the same family as the replay IK targets.
- **Thermite (423855929):**
  - Body skin has **103 joints**, with **Hips z = 1.0098** (model frame: metres, Z up, +Y forward, left = −X).
  - Head 1.641 m; LeftHand (−0.489, 0.154, 1.138).
  - The manifest has 110 bones: the 103 body joints plus Head and the chains that connect them, parents first.
  - Head top 1.843 m, eye height 1.728 m.
  - Weapons: primary 0.89 m (unit 10 verified the same mesh independently at 0.89 m), secondary 0.212 m.
  - Build time: about 0.8 s cold (index scan included), 0.1–0.2 s for later operators.
- **Other operators:**
  - Mute: body 133 joints, 174 manifest bones, primary 1.025 m.
  - Ash: 108 manifest bones.
  - Every operator built so far has Hips z = 1.010.
- **Skinning truth:** skeleton poses are authoritative; the game skins with pose × inverse bind × vertex.
  - The main body mesh's inverse binds match the skeleton to under 0.1 mm.
  - Some attachment meshes are authored in another frame. The thigh holster is bone-local (inverse bind = identity) and moved 0.87 m. One headgear piece is in a rotated frame and moved 2.6 m.
  - The builder bakes `W·IB` into the vertices and writes `inverse(W)` as the glTF inverse binds, so every part lines up in bind pose.
- **Sub-skeleton frames:** sub-skeletons store poses relative to their own root. The first-person rig is a 99-node model-space skeleton plus a 119-node arm skeleton rooted at identity.
  - Skeletons are ranked by how many of their poses agree with the binding inverse binds, then non-sub-skeletons before sub-skeletons, then joint count.
  - Each later skeleton is placed through a shared, already-placed node.
  - Result: the first-person meshes re-pose by only 2–15 mm.
- **Manifest order:** bones are listed parents first, like the mock skeleton. Map them to GLB skin joints by node name or `extras.hash`, not by index.

## E2E evidence

- **CLI** (production deps, unit 10 stub decoder, so skeleton only), Thermite, Mute and Ash:
  - Command: `bun run --cwd packages/forge cli character 423855929 423855857 423855921 --out %TEMP%\r6-e2e\13`
  - Output: `%TEMP%\r6-e2e\13\characters\<hero>\manifest.json`, `build.json`, `preview_front.png` and `preview_side.png`.
  - Thermite's stick figure is a clean A-pose. Mute's profile is upright, with extra harness and backpack bones.
- **Real-data test with geometry** (`R6_REAL=1`, test-only probe decoder): `%TEMP%\r6-e2e\13\real-test\characters\<hero>\`, for 423855929 Thermite, 423855857 Mute, 423855921 Ash and 9147189187 Valkyrie.
  - Files: `body.glb`, `head.glb`, `fparms.glb`, `weapon_2.glb`, `weapon_3.glb`, and front/side previews.
  - The previews read as people: helmet, goggles, backpack, holster and knee pads are in place, and hands and feet sit at the bone markers.
  - The first-person body is upright.
- **Tests:**
  - `character.test.ts`: 24 synthetic-record tests. They cover the parsers, rig merge and frames, skeleton ranking, the manifest, LOD and skin extraction, the bake, a GLB re-read with a bind-pose identity check, material and texture dedupe, and the full `buildCharacter` run on a fake forge (cache, tier, previews, invalid heronames).
  - `character.real.test.ts`: 6 `R6_REAL=1` tests.
    - Thermite: 103 joints, Hips z 1.010 ± 0.005.
    - GLB re-read: IBM counts match, indices are in range, normals are unit length, weights sum to 1, parts are upright.
    - Weapon lengths are plausible.
    - Three more operators each build in under 60 s.
- **Gates:** `bun run typecheck` and `R6_WORKER=1 bun run test` pass, and so does `bun run check-owned 13`. `bun run lint` fails only on the pre-existing `docs/units/BRIEF.md` format error, which belongs to the coordinator.
- **App e2e spec:** I added none (`apps/desktop/e2e/13-*.spec.ts`). This unit has no UI. The app consumes characters through units 19 and 26.

## Contract changes

None. `buildCharacter(ctx, heroName)` keeps its signature. The optional third parameter `opts` (deps override, previews) is additive.

## Integration needs

- **Core forge reader (coordinator):**
  - `ForgeIndex.entrySub` is u16, and `datapc64.forge` assets hold up to 178,729 sub-files, so `forge.read` / `kindOf` can return the wrong sub-file there.
  - `character/forgeRead.ts` works around this. `readSub` and `kindOf` verify the uid and fall back to a per-asset uid map.
  - Remove the workaround once core stores u32 sub indices and verifies `sub.uid === uid`.
  - Units 10 and 11 still read through core, so the core fix also matters for meshes and materials.
- **Core `scanRefs`** skips uids below 2^32. Character records reference such uids (e.g. heronames), so `records.ts` has its own `scanU64Refs`.
- **Unit 10 `decodeMesh`:**
  - Return LOD0 in `lods[0].submeshes`, with `joints` as indices into the binding's bone list. A `bonePalette` is honoured if present.
  - UVs are GL-flipped per the contract. The writer flips them back for glTF.
  - Only the top 4 influences are used; three.js skins with 4.
- **Unit 11:** `readMaterial` and `readTextureMap`. Textures are capped at the job tier and at 2048 px, then embedded as PNG. Slots with no definition get neutral default colours.
- **Game data (unit 06):** `OPERATORS[].heroNames` fills `operatorKey` and `name`. The match is on the raw key or its decimal form.
- **Renderer (unit 26) and asset service (unit 19):**
  - GLBs are in the game model frame (Z up), so apply `worldToThree` at the root.
  - `head.glb` shares node names with `body.glb`. Re-bind its skin to the body's nodes by name, or animate both rigs the same way.
  - Manifest bones are parents first. Sockets are node names.
  - The directory and URL key is the caller's heroName as given (trimmed and made path-safe). An unknown or invalid heroName gives a proxy (mock) skeleton plus `build.json.error`; it does not throw.
  - `buildCharacter` no longer reports `ctx.progress` itself; `jobs.ts` reports per-hero progress.

## Dependencies needed

None (uses the existing `@gltf-transform/core`).

## Known gaps

- Until unit 10 merges, production output is skeleton only: the manifest and stick-figure previews, with no GLBs. Those builds are marked incomplete and rebuild on the next request.
- Gadgets (slots 5–10) and melee models are not exported. Weapons are written without attachments or skins.
- The first-person rig is exported as a separate full body. Choosing arms only, or a hand socket, is left to the renderer.
- Materials are base colour and normal only. There are no masks or skin and hair shaders.
