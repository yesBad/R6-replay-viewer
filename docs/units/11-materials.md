# Unit 11 — Materials & textures

Branch `worktree-agent-a31bca557126c958b`. All code is in `packages/forge/src/material/`.

## What was built

- **`readMaterial(forge, uid)`** resolves a `MaterialDef`. The chain is: Material `0x505A2021` → TextureSelector records (28 B, marker `0x3B9A54D9`) and header spec refs → TextureMapSpec `0x87CE3D94` (role) → TextureMap `0x07CA0C90`. It fills:
  - Texture refs by role: albedo, normal, spec, mask, plus emissive and detail.
  - Base colour (clamped to 0..1).
  - Alpha mode:
    - The decal shader class (5) gives `blend`, or `mask` when alpha-tested.
    - The glass class (18) gives `blend`, with colour alpha set to 0.35.
    - The alpha-test flag (p41) gives `mask`, with `alphaCutoff = alphaRef / 255` (from p42).
  - `doubleSided`: set by the two-sided flag (p30), by non-decal cut-outs and by glass.
  - `hint`: one of `decal`, `glass`, `emissive` or `light`.
- **`readTextureMap(forge, uid, tierCap)`** picks the best tier ≤ cap and assembles one contiguous mip chain, largest first.
  - A TextureMap header lists 5 tier uids. Tier 0 holds the small mip chain; tiers 1–4 each add 1–3 top levels.
  - The result is a `TextureData` (format, size, sRGB, raw BCn data, mips).
  - It also accepts compiled tier uids directly.
  - Cube/array surfaces return face 0.
- **Format-code table** (`formats.ts`, CLI `material --formats`): every code seen in the build is listed, with its evidence. Unknown or unsupported codes, and size mismatches, are collected in `formatReport` and printed by the CLI.
- **Debug PNG dumps** (`dump.ts`): one `<uid>.<role>.png` per role, `<uid>.albedo-alpha.png`, and a contact sheet `<uid>.sheet.png`. BC5 normals get Z reconstructed.
- **CLI** `material` (`cli.ts`):
  - `material <uid…>`
  - `--texture <uid>`
  - `--sweep [--world ID | --map NAME] [--deep] [--tier N] [--dump N]`
  - `--list`
  - `--formats`
- **Map material collection** (`collectMapMaterials`): uses unit 09's `readMapPlacements` when it returns instances. Until then it falls back to an entity scan of the map forge: entities → mesh wrappers `0x7DFEB735` (material list: count at p29, u64 uids at p33) plus direct material refs.
- **Tests**:
  - `material.test.ts`: 15 synthetic-record tests.
  - `material.real.test.ts`: 4 `R6_REAL=1` tests. They cover the Clubhouse chain, tier assembly, alpha/hint cases, and the sweep with ≥ 90 % albedo and BC5 normals.

## Key findings and numbers

- **Clubhouse** (`--sweep`, entity scan of `datapc64_pvp04_clubhouse_mod.forge`; 17,965 entities, 1,187 wrappers): **540 materials**, all of which parse.

  | Measure                                  | Count | Share      |
  | ---------------------------------------- | ----- | ---------- |
  | Role-0 albedo                            | 487   | **90.2 %** |
  | Albedo from emissive map (no role 0)     | 25    | 4.6 %      |
  | Any colour texture                       | 512   | 94.8 %     |
  | Constant colour only (LEDs, flat paints) | 27    | 5.0 %      |
  | Textures but no albedo                   | 1     |            |
  - Normal maps: 418 materials. Texture-map formats for normals: **BC5 323, BC7 1**.
  - Alpha modes: opaque 432, blend 54, mask 54. 62 materials are double-sided.
  - Hints: decal 51, glass 8, emissive 62, light 3.
  - 1,208 texture maps in total. Formats per role:
    - Albedo: BC1 232, BC3 167, BC7 1.
    - Spec: BC1 352, **code 7 × 11 (unsupported, reported)**.
    - Masks: BC4.
  - 5,408 selector records (3,618 empty), **0 unresolved specs**.
  - `--deep --tier 2`: 1,197 maps assembled (1.35 GB), 11 failed (the code-7 specs).
- **Villa** (`--map villa`): 486 materials. Role-0 albedo 94.0 %, any colour texture 97.7 %, no unknown codes.
- **Core u16 sub-index bug** (coordinator note).
  - `forgeSource` checks the uid of every sub-file it gets back against the uid it asked for. On a mismatch it takes the right sub-file from `Resource.siblings` by uid.
  - `kindOf` is asked twice, so the reader's header-filled cache returns the true kind.
  - These are counted separately in `MaterialSweep.subIndexBug`.

  | Map       | Materials affected | Of those, role-0 albedo | Wrong-uid reads          | Recovered |
  | --------- | ------------------ | ----------------------- | ------------------------ | --------- |
  | Clubhouse | 6                  | 4                       | 26 (19 without `--deep`) | 26 (all)  |
  | Villa     | 5                  | 4                       | 18                       | 18 (all)  |

  Over materials untouched by the bug, Clubhouse's albedo rate is 483 / 534 = 90.4 %, and the real test asserts it separately.

  Before recovery, 3 Clubhouse uids (e.g. `0x0069C86732`) were read as kind `0x0D94BADC` from `datapc64.forge` and looked like non-materials. They now resolve.
- **Tier layout.**
  - Example: normal `0x0BF0AD8504`, BC5 1024².
    - Cap 4 gives tier 4 with 11 mips.
    - Cap 0 gives 128² with 8 mips.
    - Albedo at cap 2 is BC1 512², tier 1, sRGB.
  - Header p16 is the sRGB flag. It is set for albedo/emissive and clear for normal/spec/mask.
- **Shader classes** (ShaderDefines `0xD01611C7` p4): 0 standard (464), 5 decal, 16 custom/grid, 18 glass, 19 lights, 21, 23. p15 is the emissive flag.
- **"OVERRIDE ME" textures.** Some wrapper material lists hold placeholder materials such as `0x3A98539B63` ("WOOD NO PEN / OVERRIDE ME"). The real material comes from a per-entity override. Unit 09's placements should supply it.

## E2E evidence

Commands:

```
bun run --cwd packages/forge cli material 0x0BF0AD84F2 0x0C8984E5C7 0x10DEF024CD 0x010B9EAD70 0x0069C86732 --out %TEMP%\r6-e2e\11
bun run --cwd packages/forge cli material --sweep --deep --tier 2 --dump 8 --out %TEMP%\r6-e2e\11
bun run --cwd packages/forge cli material --sweep --map villa --out %TEMP%\r6-e2e\11
```

Outputs:

- `%TEMP%\r6-e2e\11\0bf0ad84f2.sheet.png`: plaster wall. Albedo, BC5 normal (flat lavender) and spec all look right.
- `%TEMP%\r6-e2e\11\0c8984e5c7.sheet.png`: bullet-hole decal atlas. The BC3 albedo has a clean alpha mask, and the BC5 normal shows the crack relief.
- `%TEMP%\r6-e2e\11\010b9ead70.sheet.png`: hay cut-out. The alpha mask and BC5 normal match the albedo.
- `%TEMP%\r6-e2e\11\10def024cd.sheet.png`: glass.
- `%TEMP%\r6-e2e\11\0069c86732.sheet.png`: a material recovered from the u16 bug (colour swatch).
- `%TEMP%\r6-e2e\11\sweep\*.sheet.png`: 8 sampled Clubhouse materials. Examples:
  - `0eb85270df`: noise detail plus BC5 normal.
  - `3a98539b63`: the "OVERRIDE ME" placeholder.
- `%TEMP%\r6-e2e\11\sweep-407193663917.json` (Clubhouse) and `sweep-409325881472.json` (Villa).

Gates:

- `bun run typecheck`: OK.
- `R6_WORKER=1 bun run test`: 49 passed, 8 skipped.
- `R6_REAL=1` material tests: 19 / 19.
- `bun run check-owned 11`: OK.
- `bun run lint`: only the pre-existing, coordinator-owned `docs/units/BRIEF.md` format error.

## Contract changes

- `contracts.ts` is **not edited**.
- `MaterialDef` gains **additive optional fields** through module augmentation in `material/material.ts`: `emissive?`, `detail?`, `shader?`, `shaderClass?`, `albedoFromEmissive?` and `textures?: MaterialTextureRef[]`.
- `readTextureMap(forge, uid, tierCap, opts?)` gains an optional 4th parameter `{ report?, role? }`. Existing callers are unaffected.

## Integration needs

- **Unit 12 (mapscene / renderer)**:
  - Treat `TextureData.srgb` as the colour-space flag.
  - BC5 normals carry XY only: rebuild Z in the shader.
  - Map `alphaMode` / `alphaCutoff` / `doubleSided`.
  - For `hint: 'decal'`, use polygon offset, no depth write and single-sided.
  - For `hint: 'glass'`, use blend with `color[3]` (0.35).
  - For `emissive`, use the emissive map (≈ albedo when `albedoFromEmissive`).
  - Code-7 spec maps are unresolvable: fall back to constant roughness.
- **Unit 09 (world / placements)**:
  - `collectMapMaterials` uses `readMapPlacements` when it returns instances. Until then, the entity scan stands in.
  - Per-instance material overrides are needed, so wrapper placeholders ("OVERRIDE ME") are replaced.
- **Core**: fix the u16 `entrySub` index for assets with > 65,535 sub-files. `forgeSource` works around it by checking the uid and recovering from siblings.

## Dependencies needed

None. Decoding uses core `decodeTextureRgba` (texture2ddecoder.js, already a dependency).

## Known gaps

- **Format code 7** (≈ 1 % of spec maps; a 32-bit packed layout) is unsupported and reported. Codes 8, 9, 11, 12 and 17 appear only on tiny engine defaults and are reported too.
- **Code 4** is treated as BC3; its alpha may actually be BC2. **Code 0** (RGBA8) channel order and the 16 code-15 samples that don't match are unverified.
- **Base colour** (header floats) may be linear rather than sRGB; this is unverified.
- **Two-sided flag** (p30) is heuristic. Cut-outs and glass are forced double-sided.
- **Header offsets** (p12 colour, p30, p41/p42) are verified on the Y11S3 layout only, against the standard/decal/glass samples above.
- **Detail maps** (record role 3 on non-emissive shaders) are exposed, but their UV scale isn't parsed.
