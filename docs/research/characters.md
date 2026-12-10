# First-person view data & character/weapon models

## 1. View data in the replay (see rec-format.md §2 for byte layouts)

Decoding sample: `Match-2026-11-22_16-09-54-21624` R01 — 60,195 frames over 207 s; 123 zstd chunks at file offset 739746 → 63,700,041 B; 10 sections; `E3C4A520` = 55 MB, 6074 records. Pawn update every ~10 frames (~28.6 Hz, 35 ms). Validation set: 42 kills from 4 matches.

| Data                                  | Source                                                 | Confidence                              |
| ------------------------------------- | ------------------------------------------------------ | --------------------------------------- |
| Feet position (world, Z up)           | `E3C4A520` class `0xFE857360`, mask `0x180`            | High                                    |
| Body facing (yaw only)                | mask `0x280` quaternion                                | High (= view yaw ±0.5° in 96 %)         |
| **View direction (yaw, pitch, roll)** | camera block flag `0x2` quaternion                     | **High** (kill aim p50 2.4°, p90 11.7°) |
| Eye position                          | feet + up × h(stance) + right × lean                   | Medium — calibrate heights              |
| Stance 0/1/2                          | camera block `0x4000`                                  | Probable                                |
| Lean 0/1/2 (tilt = quaternion roll)   | camera block `0x8000`                                  | Probable                                |
| ADS zoom multiplier                   | camera block `0x8`                                     | High that it's zoom                     |
| Speed m/s                             | camera block `0x80000`                                 | High                                    |
| Foot IK targets (walk cycle)          | `0x58988870` LeftFoot / `0x9B14362C` RightFoot         | High                                    |
| Hand IK → held item entity            | `0xB675F36C` LeftHand / `0x75F94D30` RightHand         | High (switch), medium (which weapon)    |
| Shots                                 | property tree magazine decrements (rec-format.md §4.2) | Medium-high                             |
| Reload                                | magazine increases                                     | High (end), start unknown               |
| Kill / death                          | kill feed + possession `0x400` → 0                     | High                                    |
| DBNO / health                         | not decoded                                            | Unknown                                 |
| Viewed device                         | possession `0x100` (+ `0x1000` look angles)            | High                                    |
| Drone pose                            | masks `1c0`/`1e0`/`3c0`/`3e0`                          | Medium                                  |
| Black Eye / fixed cameras             | `3c0`/`3e0` then `0x280`; fixed cams `0x420` (no pose) | Medium / low                            |
| Player → operator                     | header `heroname` → archive                            | High                                    |

Example: the recording player's weapon switch at frame 25971: hand targets change from `f00cfdda` to L `f00ce260` / R `f00cfdb8`.
Walk cycle (recording player, R01, walking −Y at ~3.0 m/s; cycle ≈ 200 frames = 0.69 s):

```
frame  LeftFoot(x,y,z)       RightFoot(x,y,z)      root
31905  (-0.16,-0.14,0.09)    (-0.14,-0.40,0.22)    21.23,28.02,31.30
31974  (-0.20,-0.59,0.24)    (-0.03, 0.06,0.10)    21.40,27.31,31.30
32062  (-0.17, 0.23,0.12)    (-0.02,-0.60,0.20)    21.49,26.48,31.30
```
Kill-time references (R01): kills at frames 27252, 28974, 38192, 44926, 50779, 53138, 57690, 59385.
Validation targets (unit 03): R01 exact numbers above; no exceptions on any round incl. payloads < 6 B; ≥ 92 % camera blocks and ≥ 99 % possession records parse exactly; every kill maps to an attacker body; kill aim p50 ≤ 2.5°, p90 ≤ 12° over ≥ 40 kills; body vs view yaw ≥ 95 % within 0.5°; speed field vs measured r > 0.95.

## 2. Camera recommendations

- Time from the frame table; replay → always interpolate between neighbours (no render delay).
- Position: centripetal Catmull-Rom through feet positions; cut when gap > 0.25 s or > 3 m.
- Rotation: slerp (short path). Hold-last rule: insert a copy of the previous value at (next sample − 35 ms) after still gaps (> 1.6 s).
- Eye = feet + up·h(stance) + right·lean; smooth ~120 ms. Heights: stand 1.60–1.70, crouch ~1.10, prone ~0.40, lean ±0.30 — calibrate by minimising kill-aim error per stance (`cli calibrate-eye`).
- Lean roll already in the quaternion — don't add synthetic roll.
- FOV: three.js `fov` is vertical degrees like Siege. Game default 60; user's `C:\Users\<user>\Documents\My Games\Rainbow Six - Siege\<profileId>\GameSettings.ini` `DefaultFOV` (90 on this machine). ADS: `fov = 2·atan(tan(base/2)·zoom)` (keep a switch to `base·zoom`). Near plane 0.05 m.
- Death: freeze at the kill frame, show killer view ~2 s or follow possession `0x100`. DBNO (once decoded): camera ~0.35 m + vignette.
- Drone/cam (unit 128): drone eye at the lens bone `b_6E33F3D7` (0, 0.025, −0.007) m from the body origin, rotation = drone yaw × possession `0x1000` pitch; fixed cams: eye 0.12 m below the mount, mount orientation × (`0x1000` yaw, pitch); Black Eye and placed gadget cameras: eye on the lens (0.059 m / 0.09 m along device +Z), gravity-levelled gimbal (rec-format.md §2.3).
- Free cam: pointer lock, WASD, Space/E up, Ctrl/Q down, Shift ×4, Alt ×0.25, wheel = base speed; third-person 2.5 m back with raycast.
- Aim indicator (Y11S4): ray from eye along view dir, stopped at first wall hit (three-mesh-bvh), dot + 3 m cone; flash on shot; kill line attacker→victim.

## 3. Models (forge chain, verified for all 9 operators of R01)

Files: `datapc64.forge` (77 MB: names, operators, items, appearances; scan ~1 s), `datapc64_ondemand.forge` (622 MB: model containers, animations), `datapc64_ondemand_playgo.forge` (512 MB: model containers), `datapc64_merged_playgo_bnk_mesh.forge` (86 MB: mesh geometry).

1. Header `heroname` = uid of a name record (type `0xD0EC9CCC`) in `datapc64.forge` (Thermite = 423855929 = 0x19438739).
2. Operator record (type `0x11A20649`): u32 dependency count at +4; base = 8 + count×8; name uid = u64 at base+888.
3. 23 slots at base + 32 + s×37, each tagged `0xC0D41B08`, item uid u64 at +4, slot index at +12: slot 0 body (`0x03590DC3`), 1 head (`0x9095ABAE`), 2/3/12 weapons (`0x1C5C0E2D`; 12 melee), 5/6/8/10 type `0x963A496D` (gadgets?).
4. Item +8 → appearance record (`0x7FE5F877`); at +79: 7 groups of `{u32 n, n × u64 modelUid}`.
5. Model container (`0x590E73FB`, ondemand forges) contains: mesh binding `0x7DFEB735` (u32 bone count at +8; from +20, 80-byte records `{u32 0xF8321ADC, u32 boneId, 16 × f32 inverse bind}`; then a separator byte and the u64 geometry uid), skeleton `0x8A6E72CB`, materials `0x505A2021`, specs `0x87CE3D94` / `0x07CA0C90`.
6. Geometry = CompiledMeshObject `0xABEB2DFB` in `datapc64_merged_playgo_bnk_mesh.forge`.

| Operator / item                                           | Model uids                                                    | Notes                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Thermite op `0x37802D16D4`, body appearance `0x8FB56AA94` | group 0 `0x156B7354B0`; group 2 `0x156B7354AF`                | group 0 in ondemand @207266433 (also ondemand_playgo @70230554): 103-bone binding, geometry `0xF1318FA82` @ bnk_mesh 24973359, skeleton 107 nodes (69,691 B). Group 2 (ondemand_playgo @70214099) = probably first-person body: 3 bindings 92 (arms/hands/fingers), 30 (shoulders/spine/head), 19 (hips/legs/feet). |
| Mute / Valkyrie / Snake                                   | `0x156B735329/…328`, `0x156B735314/…313`, `0x64BF1AE60F/…610` | same structure                                                                                                                                                                                                                                                                                                      |
| Weapon item `0x37802D20BE` → appearance `0xB7931A1D`      | groups 0–3 → `0x5F5BD877ED`                                   | ondemand_playgo @287572027: 4-bone binding, geometry `0x53984EB76` @ bnk_mesh 12505135                                                                                                                                                                                                                              |
| Weapon item `0x37802D20BF`                                | `0x5F5C24E9B2`                                                | —                                                                                                                                                                                                                                                                                                                   |

Skeleton: bone ids = CRC32 of Mixamo-style names; 50/103 identified (Hips, Spine, Spine1, Spine2, Head `0x07C159A2`, shoulders, arms, forearms, hands, fingers 1–3, up/low legs, feet, toes). Same hashes as the replay IK targets. Bind pose (A-pose, Z up, +Y forward): Hips z=1.010, Spine2 1.222, LeftShoulder 1.486, Head 1.641, Hands (±0.489, 0.154, 1.138), Feet (±0.228, −0.014, 0.114). Parent indices in `0x8A6E72CB` not decoded — rebuild from Mixamo names.
Vertex format (from reading R6-Extractor — reimplement, don't copy): CompiledMesh `0xFC9E1595` followed by 20 × u32 header (field 3 bytes/vertex: 0x24/0x28/0x2C float positions, 0x18/0x1C int16 × scale; 4 vertex data size; 5 faces; 13 LOD count; 15 mesh pieces); attributes stored planar: positions, normal/tangent/binormal 4 B each (b/127.5−1), UV half2 (v flipped), joints + weights at the end (4 or 8 u8); u16 triangles; pieces 9 × u32 (first tri = rec[3]×64, count = rec[4]×64, material = rec[5]); bone palettes 268-byte records.

| Asset                                             | Feasibility                                                                                                                                                                                                             |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operator → model uids                             | Done (9/9)                                                                                                                                                                                                              |
| Mesh geometry, skin joints/weights, inverse binds | Feasible / done                                                                                                                                                                                                         |
| Bone hierarchy                                    | Partial (rebuild from names)                                                                                                                                                                                            |
| Textures                                          | Done (unit 39): remap tables → real layered materials, default weapon skins; see §4                                                                                                                                     |
| 3P weapon mesh                                    | Feasible                                                                                                                                                                                                                |
| 1P arms + viewmodel                               | Done (units 26, 54)                                                                                                                                                                                                     |
| Gadget/drone meshes                               | Likely same pipeline                                                                                                                                                                                                    |
| **Animations**                                    | **Decoded (unit 45)**: type `0x47B2697D`, 22,692 clips in 37 forges (687 MB), uncompressed f32 keys at 120 Hz. Layout in [animation.md](animation.md). The game's melee clips play on T2 bodies at replay melee events. |

Character rendering tiers: T0 capsule (r 0.3 m, height by stance) + view arrow + name tag; T1 static bind-pose mesh rotated by body yaw + fixed crouch/prone poses; **T2 animated rig**. Since unit 136 every quality preset draws T2 (`charTiers`); T0 remains for a failed rig and T1 only with the switch off. T2 began as a procedural rig: two-bone leg IK driven by replay LeftFoot/RightFoot targets (same hashes as skeleton bones), spine/neck pitch from view pitch, lean = spine roll, weapon on RightHand. Melee (unit 45): the game's clips for the swing, chosen by posture and hit/miss, aligned on the replay melee events: upper body standing, full body prone; see animation.md. First-person viewmodel: static arms + weapon at fixed camera offset with bob (speed), sway (turn), recoil kick per shot, ADS centering; no reload animation. Unit 54: the game's FP clips pose the `fparms` arms and the weapon (the weapon's own hip / aimed bases from its animation set, fire kick, nav sway, idle, sprint, reload aligned on the clip's ammo event, draw, knife, throw). The weapon sits on the FP socket `b_DF9A0D3A`, a child of the camera bone. Third-person reloads lay the same reload clip on the arms. Details are in [animation.md](animation.md) § First-person clips; the procedural viewmodel stays as the fallback.

Validation targets (unit 13): all 9 R01 operators found; Thermite body 103 joints, Hips z = 1.010 ± 0.005, Head 1.641, hands ±0.489; indices < vertex count; normals 1 ± 0.02; weights sum 1 ± 0.01; body height 1.7–1.9 m; weapon `0x5F5BD877ED` 0.5–1.0 m long; 10 operators < 60 s, cached.

Licences: R6-Extractor GPL-3.0 (facts only), RainbowForge none (don't copy `Magic.cs`), replay-tool facts only, r6-dissect forks MIT, 3DHeat MIT, three-mesh-bvh MIT. Mixamo clips must not be bundled.

## 4. Character materials (unit 39, Y11 install, measured on the 9 operators of the Outback round)

Code: `packages/forge/src/character/layers.ts` (parsers), `materials.ts` (bakes). All offsets little-endian.

- **ID materials.** Mesh bindings list _ID materials_: class 16 (cloth/gear) or 3 (skin), a saturated header
  colour (magenta, pure green, blue: editor slot colours) and only 8×8 placeholder textures. Not looks.
- **Remap table.** The appearance group's model containers (`0x590E73FB`) carry records
  `{u32 0x73F86CAC, u64 idMaterial, u64 realMaterial, u32 node}`. The scan also hits non-material pairs
  (`0x00160000 → 0xFBF8xxxx`), so both ends are checked to be materials (`0x505A2021`). Remaps to 0 are
  for unused slots. One remap per ID material; all 15 Blitz operator records share one body.
- **Real materials.** Role 0 albedo (BC3 1–2 k), role 1 normal (BC5), role 2 spec (BC1; read as R metal,
  G gloss, B cavity/AO, not verified against the shader), role 7 RGB layer mask (class 16).
- **Layer parameters (class 16).** Named shader params `{u32 nameHash, u32 tag (0 | 0x8C9802AD for
  textures), u16 0, u8 type (0x0A f32, 0x0D 4 × f32 colour, 0x1C u64 TextureMapSpec), 5 × 0, value}`
  (20 / 32 / 24 bytes). Three blocks: colour tint, layer albedo, tileU, tileV, 3 × f32 (0), detail normal,
  normal tiling. Hashes: layer 1 `0xB89D11A6 / 0x5CC18D4A / 0x26B0A71D`, layer 2 `0xDA050C32 /
  0x88579D79 / 0xD1B0685D`, layer 3 `0x5A5F42A7 / 0x9F0FCEAF / 0x515555D8`. Switch `0x7E59E3AB`:
  1 = mask R/G/B select layers 1/2/3; 0 = layer 1 over the whole surface (then its albedo is the base
  albedo, e.g. Ash). Tints are 8-bit picker values (0.5 / 0.502 = neutral); layer albedos are usually the
  8×8 mid-grey placeholder.
- **Unit 39's bake (a reading, not a decoded shader):** factor = w0 + Σ wᵢ · 2·tintᵢ · 2·layerAlbedoᵢ(uv·tile),
  in display space. Tinted regions hold ~50 % grey detail and the results match the full-body art
  (Thermite's black uniform and tan gloves, Ash's black vest). Unit 48 replaced it with the shader's own
  code for layered materials (§4.1); the layer "albedo" is the camo texture.
- **Legacy materials (class 15, launch-era operators: Blitz, Mute).** Length 1351, no named params. Two
  colours at fixed offsets: A @170 and B @186 (f32 RGBA, alpha 1). Fixed editor colours at 254
  (0.95, 0.15, 0.15, 1) and 270 (0.15, 0.95, 0.15, 1) serve as a layout check. Albedo alpha selects
  between A and B. Mute's suit B = (0.25, 0.30, 0.36) navy matches his art. Bake: rgb × lerp(A, B, alpha), a
  plain multiply. With ×2, Blitz (A = B = 0.5 everywhere) would stay light grey; his art is near-black.
- **Weapon default skin.** Weapon item → first skin set `0x8AA20BD3` (payload order) that has skins →
  skin `0x0D94BADC` with shop item u64 @84 = 0 and rarity (last u32) = 0 → appearance u64 @8 → class-19
  materials with real textures (albedo alpha = metal mask, alpha-test reference 0, so drawn opaque).
  Found for 15 of 17 weapons (none for Gridlock slot 3 or Mute slot 2). Weapons without one stay untextured.
  Unit 48 rechecked these two and Maestro slot 3:
  - Their `0x8AA20BD3` sets are empty (`0x37802CD0F0`, `0x37802CCD6E`, `0x37802CCAD8`: 0 skins). Working
    weapons list 194, with one default each.
  - Their bindings use the shared ID material `0x5F82132EC`. Maestro's second binding is the only
    exception.
  - The `0xF547EDC2` sets on every weapon item carry the same eleven default skins on every weapon, so
    they are shared (attachment) skins, not the weapon body.
  - The data has no default look for them.
- **Eyes** (class 16, shader `0x557005948D`, 1447 bytes): albedo is an R/G/B mask atlas plus 4 colour
  params. Decoded by unit 48 (§4.1).
- **Results** (`character look`, tier 1): real textured materials 136 / 138 slots. Ash 15/15,
  Thermite 14/14, Gridlock 16/16, Blitz 16/16, Tubarão 19/19, Noor 17/17, Maestro 16/17, Ela 16/16,
  Mute 7/8. Build 0.6–2.6 s per operator, ~20 MB of PNG each.
- **Animations:** not investigated further in unit 39. Weapon appearances reference many clips. Unit 45 later decoded
  the format: see [animation.md](animation.md).

### 4.1 Shader code (unit 48)

Code: `packages/forge/src/character/shaderSource.ts` (records), `layers.ts` (layered), `eye.ts`, `eyeFilm.ts`;
renderer `apps/desktop/src/renderer/src/features/characters/materials.ts` (matcap, film fresnel).

- **Where the code is.** Material `0x505A2021` payload +4 = u64 ShaderDefines record (`0xD01611C7`). It holds
  the `#define`s that name the material's params (`#define MaskRed_Color UM_CustomParamVector3`, …) and a code
  record `0xD8F8C3E5`: a list of param names (each with its crc32, which validates the parse) and the
  pixel body as HLSL text. A material's param records (§4) come in the same order as these names, so
  params are matched by position. Engine functions (`UM_DecodeSpecularMap`, `UM_DecodeNormalMap`, the
  lighting) are not in the data. In the 9 operators of the Outback round: 115 materials, 50 layered
  (`0x1397A32F38`), 5 eye (`0x557005948D`), 2 eye film (`0x2B188360D9`), 58 other (skin `0x841DC11F9`
  with a detail albedo + normal, hair `0x3051C028` with Kajiya-Kay shift / exponent params, weapons,
  legacy class 15). The class-15 records of Blitz and Mute have defines but no code record.
- **Layered gear (`0x1397A32F38`)**, linear space:
  - mask = ColorMask.rgb / max(Σ, 1); with `HasColorMask` = 0 the diffuse alpha picks one layer
    (round(a·2): 2 red, 1 green).
  - f = saturate(|mask|); tint = Σ colorᵢ·maskᵢ; camo = Σ camoᵢ(uvᵢ)·maskᵢ. Camo UVs: red rotates about
    0.5, then scales; green and blue scale, then rotate (degrees ÷ 57.2958).
  - Base = lerp(diffuse, overlay(camo, diffuse), f), with overlay(b, x) = b < 0.5 ? 2bx : 1 − 2(1−b)(1−x).
    Then × lerp(0.5, tint, f) × 2.
  - Detail normal = lerp chain from (0.5, 0.5) over the three layers' `.rg`, each at its own UV factor,
    blended onto the base normal by reoriented normal mapping (t = n + (0,0,1), u.xy = 1 − 2·raw,
    r = t·dot(t,u) − u·t.z).
  - Camo gloss / metal add `camo.a · mask · param`. All those params are 0 in this data.
  - The camo is the "layer albedo" of §4. Usually it is the 8×8 placeholder, BC1 value 128 flagged
    sRGB: linear 0.216, so overlay(0.216, d) = 0.43 d. A neutral tint (0.5) therefore darkens a
    masked region to 0.43× in linear terms. Ported literally. Whether the game samples this placeholder
    as sRGB is not in the data (a linear 0.5 would be neutral). The literal reading puts Tubarão closer
    to his art in all 4 measured regions (unit 48 report).
  - Base normals are standard GL (+Y): the Laplacian of the decoded height correlates −0.38 to −0.42
    with the cavity channel on two of Blitz's maps (`0xA87160A46`, `0xA87164C0E`), i.e. creases are
    cavities.
- **Eye (`0x557005948D`).** The atlas is not colour: R lerps between the two sclera / iris colours, A is
  the iris colour mask (0 in the pupil), B the cavity, G unused. Iris mask from `IrisUVRadius` around
  (0.75, 0.5), limbus darkening from `LimbusDarkScale` / `LimbusPow`, the normal map only inside the
  iris, gloss from `ScleraGlossiness` / `IrisGlossiness`. Full formula in `eye.ts`. The emissive term is
  a matcap ("SecondaryEnv", 256², 6 mips): MatcapUV = R.xy / (2√2 · √(R.z + 1)) + 0.5 with
  R = reflect(view, normal) in view space, × cavity, at lod 6 − 0.375 log2(2/a² − 2),
  a = max(0.02, 1 − gloss)². Engine roughness from gloss is saturate(0.9 − gloss/1.15) (EKSpecularCommon,
  quoted in the code; also used for all ORM bakes now). Refraction (`EyeMidPlaneDisplacement`, a BC6H
  midplane map) is left out.
  - The y sign of the game's view space is not in the data. The matcaps keep their catchlights in the
    upper half, so we flip y so that they reflect from above.
  - Iris means over the eye half (sRGB): 0.32/0.25/0.18 (brown, Tubarão / Noor) to 0.39/0.43/0.44
    (grey-blue, Blitz); sclera 0.65/0.53/0.52 for all.
- **Eye film (`0x2B188360D9`)**, the wet layer over the eye (Tubarão, Noor, …):
  - opacity = DiffuseColor.a · (1 − |1 − n·v|^FresnelExponent) · saturate(depthDist · DepthScale) ·
    vertex alpha;
  - metal 1, gloss 1; emissive = matcap · opacity.
  - depthDist is the distance to the depth buffer behind the film. We bake it per vertex: the distance
    to the nearest opaque triangle of the same model, × DepthScale.
