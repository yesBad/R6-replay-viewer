# Unit 39: characters-look

Operators now wear their real game materials in third person and first person. Melee swings play on the rig and on the viewmodel, and the victim flinches. Bodies, heads, first-person arms and gloves, and weapons (default skin) get albedo, normal and ORM textures. Class-16 layer tints and class-15 legacy tints are baked into the base colour.

## What I built

### Part A: the look (`packages/forge/src/character/**`)

**`layers.ts` (new): parsers and lookups.**

- Material remap tables in model containers: `parseMaterialRemaps` and `collectMaterialRemaps`, which map an ID material to its real material.
- Weapon default skins: `parseSkin` and `defaultWeaponSkin`. The chain is item → skin set → the free default skin → appearance → materials, with a fallback through referenced weapon items.
- Named shader params and layer blocks: `parseShaderParams` and `parseMaterialLayers` (tint, layer albedo, tiling, detail normal, mask switch).
- Legacy class-15 tint pair: `parseLegacyTint`.
- Bakes: `bakeLayerTints` (mask-weighted ×2 tints) and `bakeLegacyTint` (rgb × lerp(A, B, albedo alpha)).
- Facts and offsets are in `docs/research/characters.md` §4.

**`materials.ts`: `MaterialLoader` resolves each slot.**

- Resolution order: part remap table → the slot's own textured material → weapon default-skin materials → the ID material (untextured).
- PBR bake per material:
  - base colour, with layer or legacy tints baked in
  - normal (capped at 1024)
  - spec → glTF ORM (R = AO from spec B, G = 1 − gloss, B = metal from spec R; capped at 512)
- Opaque base colours are written as RGB PNGs.
- New stats: `remapped`, `skinned`, `real`, `tinted`, `layered`, `layeredChanged`.

**Other forge files**

- `glb.ts`: `MaterialInput.ormPng` is written as the metallic-roughness and occlusion texture.
- `index.ts`: each part passes its remap table; weapons pass their default skin. `readMaterialLayers` and `specMap` are the default deps. `build.json` records per-part `materials`, `realMaterials` and `skin`.
- **`CHARACTER_BUILD_VERSION` 4 → 5**, so stale character caches rebuild (the asset stamp is `ch5`).
- `lookPreview.ts` and `cli.ts`: `character look <hero…>` builds an operator and writes `look_<hero>.png` (front | back | the game's full-body art) and `look_<hero>_fp.png` (first-person arms and weapons). Previews come from a small textured software rasterizer that re-reads the written GLBs.

**Renderer (`features/characters/materials.ts`).** The team rim light now uses the geometric normal (`nonPerturbedNormal`). On the perturbed normal, the new game normal maps lit whole surfaces in the team colour.

### Part B: melee (`features/characters/**`)

**`timeline.ts`**

- `melee` events are indexed into per-player `melees` (swing times) and `meleeHits` (hits taken, with the attacker). Misses (`hit: false`), self-hits and out-of-range indices do not flinch.
- `meleeAt` returns swing progress u. The swing starts `MELEE_LEAD` = 0.17 s before `event.t` and lasts `MELEE_TIME` = 0.62 s, so the impact is at `t`.
- `meleeSwing(u)` returns the wind-up and strike curves.
- `flinchAt` returns the flinch envelope: it peaks about 60 ms after the hit and is gone by 0.45 s.
- All of these are pure functions of (now − event.t), so seeking is exact.

**`rig.ts`**

- `WeaponState.melee` is the swing progress (−1 or undefined when not swinging).
- In `holdWeapon`, the weapon draws back and to the right, then thrusts forward across to the left and rolls onto its side. ADS is dropped during the swing and the hands stay on the weapon by IK. This covers both third person (`solveRig`) and the first-person viewmodel (`solveViewmodel`).
- In third person the upper body twists into the strike and the neck undoes the twist, so the head keeps the view.
- `RigInput.flinch {amount, dir}`: the spine and head snap away from the attacker (back for a hit from the front, sideways for one from the side) and the hips shift slightly.
- `staticInput` (T1) clears both.

**`drive.ts`**

- `weapon.melee` comes from the timeline; there is no melee while dead or DBNO.
- `flinch` comes from `flinchAt`, with the attacker's body-frame direction from `attackerDirection` (positions at the hit time).

**`index.ts`**

- The stats gain `melees`, `flinches` and `viewmodel.melee`.
- New test hook `characters.mockMelee`: it adds local mock melee events to a **mock** round only (`mockMelee.ts`; `mock://` files). Player 0 hits the nearest living opponent at 75 s, and player 2 swings at nothing at 75.3 s. It stands in until unit 35 adds melee to `createMockRound`; real replays never get invented events.

## Findings and numbers

**Real textured materials per operator** (`character look`, tier 1; the `R6_REAL=1` test builds at tier 2):

| Operator | Real / slots | Remapped | Layered or legacy baked | Weapons with default skin                       |
| -------- | ------------ | -------- | ----------------------- | ----------------------------------------------- |
| Ash      | 15 / 15      | 12       | 6                       | 2 / 2                                           |
| Thermite | 14 / 14      | 11       | 7                       | 2 / 2                                           |
| Gridlock | 16 / 16      | 13       | 6                       | 1 / 2                                           |
| Blitz    | 16 / 16      | 12       | 9 (legacy)              | 1 / 1                                           |
| Tubarão  | 19 / 19      | 13       | 1                       | 2 / 2                                           |
| Noor     | 17 / 17      | 11       | 0                       | 2 / 2                                           |
| Maestro  | 16 / 17      | 13       | 9                       | 2 / 2 (one of its 2 slots has no skin material) |
| Ela      | 16 / 16      | 12       | 8                       | 2 / 2                                           |
| Mute     | 7 / 8        | 7        | 7 (legacy)              | 1 / 2                                           |

- Overall 136 / 138 (98.6 %). Before this unit, every body, head and arms slot was an untextured ID material (grey, with white gloves and a tan placeholder pistol in the baseline shots).
- Build takes 0.6–2.6 s per operator. About 20 MB of PNG per character.

**Bugs found on the way**

- pngjs writing RGB from RGBA input composites the pixels over **white**. Every albedo whose alpha holds a mask came out washed out (Blitz's uniform went from a 78 mean to 224). Fixed in `encodePngRgb`, which now sets alpha to 255 first; there is a unit test.
- Weapon skin materials are alpha-test with reference 0 (the albedo alpha is a metal mask), so they are now drawn opaque.

**Look against the game's full-body art** (side-by-side front | back | art):

- Thermite: black uniform, tan gloves, FBI patch.
- Ash: black vest and pads.
- Gridlock: tan and khaki.
- Tubarão: navy beret, yellow tank.
- Noor: olive, with the patch.
- Maestro: camouflage, red beret.
- Ela: camouflage jacket, olive trousers.
- Mute: navy suit, black vest, after the legacy tint.
- Blitz: dark vest and hoodie after the legacy tint, but grey jeans; his art crop shows only black gear behind the shield.

## Evidence (`%TEMP%\r6-e2e\39\`)

**Side-by-side comparisons**

- `compare\m_att.png`: Ash, Thermite, Gridlock, Blitz
- `compare\m_def1.png`: Tubarão, Noor, Maestro
- `compare\m_def2.png`: Ela, Mute
- `compare\m_legacy.png`: Blitz and Mute after the legacy tint
- Per-operator files: `build\look_<hero>.png` and `build\look_<hero>_fp.png`. The GLBs are in `build\characters\<hero>\`.

**Real app on the Outback round (R02), my own copy of the seed cache (`assets\`)**

- `shots\t{60,120}-{fpv,follow3p,overhead,free}.png`
- Before/after against the phase4 baseline: `compare\t60-fpv.png`, `compare\t120-fpv.png`, `compare\t60-follow3p.png`, `compare\t120-follow3p.png`
- What they show:
  - fpv: Tubarão's dark gloves and the black default-skin pistol, where the baseline had white gloves and a tan placeholder.
  - follow3p: the textured tank, beret and straps; Maestro in camouflage in the background.
- The first run after the version bump rebuilt all characters in the app. Its shots were taken before the bodies loaded (mannequins), so the shots were re-run on the warm cache.

**Mock e2e** (`apps/desktop/e2e/39-characters-look.spec.ts`, passes; copies in `e2e\`)

- `3p-melee.png`: the attacker mid-swing, `melees ≥ 1`.
- `fpv-melee.png`: the viewmodel weapon thrust across to the left and canted, `viewmodel.melee` ≈ 0.37.
- `3p-victim-flinch.png`: the victim, `flinches ≥ 1`.

**Tests**

- `packages/forge/src/character/layers.test.ts` (15 tests):
  - remap scan and merge
  - default skin and its fallback
  - param and layer parse, including the mask switch and unknown hashes
  - layer bake: neutral, masked and whole-surface
  - legacy parse and bake
  - spec → ORM
  - the RGB-PNG regression
  - loader resolution: remap, skin, placeholder, layered bake
- `packages/forge/src/character/layers.real.test.ts` (`R6_REAL=1`, 3 tests):
  - Thermite remaps all but one body slot to layered materials and its primary has a default skin.
  - Every Mute body material has a legacy tint.
  - All nine Outback operators build with ≥ 85 % real-textured slots each and ≥ 90 % overall.
- `apps/desktop/src/renderer/src/features/characters/melee.test.ts` (10 tests):
  - timeline indexing
  - `meleeAt` window and impact
  - swing curves (continuous)
  - flinch envelope
  - third-person thrust, twist and hands on the weapon
  - viewmodel thrust and return (ADS dropped)
  - purity
  - flinch direction
  - drive from events
  - mock events limited to mock rounds

**Gates**

- `bun run typecheck`, `bun run lint` and `R6_WORKER=1 bun run test` pass: 1144 passed, 90 skipped.
- `bun run check-owned 39 --base phase4` passes.

## Decisions (made without asking)

- **Layer blend.** ×2 multiply in display space, tint 0.5 = neutral (class 16). This fits all seven class-16 operators against their art.
- **Legacy blend.** rgb × lerp(A, B, albedo alpha), a plain multiply. Under ×2, Blitz's A = B = 0.5 would leave him light grey, against near-black art.
- **Spec channels.** R = metal, G = gloss, B = cavity/AO, roughness = 1 − gloss. This is the usual reading and is not verified against the game shader.
- **Melee timing.** `MeleeEvent.t` is taken as the **impact**: the swing starts 0.17 s earlier, so the victim's flinch lines up with the hit. If unit 33 finds `t` is the input time, only `MELEE_LEAD` changes.
- **Mock melee.** It lives in the characters feature behind a test hook, limited to mock rounds, rather than in `createMockRound` (unit 35 owns that).
- **Weapons without a default skin.** They stay untextured; no stand-in texture is painted.

## Contract changes

None. `MeleeEvent` is used as declared in `contracts/destruction.ts`. The `CharacterDeps` additions (`readLayers`, `resolveSpec`) and the `CharacterBuildInfo` fields are in-package (forge), optional and additive.

## Integration needs

- **Unit 33 (melee decode):** emit `MeleeEvent`s with `player`, plus `victim` and `hit` when known. Confirm whether `t` is the impact or the input time (`MELEE_LEAD` in `timeline.ts`).
- **Unit 35 (mock round):** add melee events to `createMockRound`. The `characters.mockMelee` hook and `mockMelee.ts` can then be deleted, and the e2e can seek straight to a mock melee.
- **Unit 37 (`material/**`):** `MaterialDef` does not expose role 7 (the layer mask) or the named shader params. I read them in `character/layers.ts` from the payload. If unit 37 decodes them, the character loader can switch over.
- **Coordinator (GPU memory):** each character ships about 20 MB of PNG, colour maps up to 2048. Ten operators plus the first-person set decode to about 750 MB of RGBA if every map is kept at full size. Consider texture-tier defaults or KTX2 later.
- **Coordinator (`real-shots.spec.ts`):** it does not wait for the `characters` feature. The first run after a character version bump screenshots mannequins (`ASSET_READY_TIMEOUT_MS` is 12 s and rebuilding nine operators takes longer in the app).

## Dependencies needed

None.

## Known gaps

- **Eyes.** The class-16 eye shader (`0x557005948D`) uses an R/G/B mask atlas plus 4 colour params; not decoded, so eyes read green up close.
- **Detail normals.** The layers' tiling detail normals are not baked (only the base normal map).
- **Blitz's jeans and helmet** stay light grey: the legacy tint pair is 0.5 on every material and nothing else in the material says more.
- **Missing default skins.** No default skin for Gridlock slot 3 and Mute slot 2; Maestro slot 3 has one of 2 skin materials. These stay untextured.
- **Team rim and outline.** These (unit 26, `settings.render.outlines`) still tint characters in the team colour. In the game, enemies have no outline.
- **First-person body.** The first-person view still uses the full fparms body (unchanged).
- **Melee shape.** The melee is a procedural bash, the same motion for every weapon; no gadget or knife variants. The viewmodel has no flinch when the followed player is hit.
- **Animations** (stretch goal): not investigated further.
