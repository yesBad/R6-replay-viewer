# Weapon attachments and optics (unit 55)

How a replay's weapon attachments map to forge records, models, sockets and sight optics, and what the game
data does not say. Code: `packages/forge/src/attachment/**` (decode and export),
`apps/desktop/src/renderer/src/features/optics/**` (composition and reticles),
`packages/shared/src/contracts/attachments.ts` (manifest). Evidence below is from the reference round
(Outback R02, 17 weapons, 97 attachment uids) unless noted.

## 1. Replay side

`Loadout.attachments` (rec-parser `channels/loadout`) lists `{ slot, part, uid }` per player weapon. `slot`
is the inventory slot (2 = primary, 3 = secondary). `part` is a hash that names the attachment slot.
`uid` is a forge record. Every listed weapon has one entry per part, including "none" choices:

| part hash  | role          | record kind of `uid` | notes                                                     |
| ---------- | ------------- | -------------------- | --------------------------------------------------------- |
| `02302D3D` | `weapon`      | `7FF0E4DF`           | references the weapon item (`1C5C0E2D`)                   |
| `486B73A0` | `sight`       | `F547EDC2`           | optic, or `IRON SIGHT [PLACEHOLDER]`                      |
| `9DCD3281` | `barrel`      | `8AA20BD3`           | suppressor / flash hider / compensator / muzzle brake / … |
| `94C8A274` | `grip`        | `4582DD6F`           | vertical / angled / stub grip, or `HORIZONTAL GRIP`       |
| `6490DD28` | `underBarrel` | `74AC0BDB`           | laser, or `REMOVE`                                        |
| `CEFA4DB2` | `magazine`    | `116951D7`           | the weapon's magazine model                               |
| `40FCADEE` | `charm`       | `5F5123B0`           | not drawn: its model is not in the install (§8)           |
| `33E7DDEF` | `skin`        | `00FF18A8`           | the player's equipped weapon skin (unit 85, §8)           |

`8AA20BD3` is the kind unit 39 named `KIND_SKIN_SET` (weapon item → "skin sets"). Here it is the barrel
item kind. A barrel record holds one skin per weapon skin, which is why it looked like a skin set.

The replay names the sight. A weapon always has a sight entry, so the "keep the weapon default when the
replay does not name the sight" case did not occur in the corpus. It is still handled: no sight entry
means no sight part, and the weapon draws as exported.

## 2. Record chain

```text
attachment item (kind above)
 ├─ name record      5743597F (sights) / 5D2F43CC (others) → tagged strings
 │   └─ category     2AD039C6 (sights): "Magnifying" | "Non-Magnifying" | "IRON SIGHT [PLACEHOLDER]"
 ├─ appearance       7FE5F877 → visual entities 3ADFCF6C → bindings 7DFEB735 + skeletons 8A6E72CB
 └─ skins            0D94BADC (one flagged default) → appearance → materials
```

- String tag: `u32 0x5FC9CE4D, u32 length` (characters, no NUL), then the characters. The first non-empty
  string is the display name (`EosHolo`, `RedDot`, `Reflex`, `SCOPE 2.5x B [PLACEHOLDER]`, `Suppressor`,
  `Flash`, `Compensator`, `Muzzle Brake`, `Heavy`, `Stub Grip`, `Laser On`, …). `REMOVE` is the "none" item
  of a slot (no model).
- Magnification is not stored as a number anywhere we found. The only source is the name ("2.5x" → 2.5).
  Non-magnifying and iron sights are 1. A magnifying sight without a number in its name stays unknown.
- Some items carry several appearances. The first with bindings or skeletons is the model; the others are
  empty stubs.
- A visual entity's matrix at +4 is an editor layout translation (identity on every drawn part). It is
  ignored and counted (`movedEntities`).
- Weapon part: `7FF0E4DF` → weapon item `1C5C0E2D`. The model comes from the item's first non-empty
  appearance group (same code as the character weapons). The sockets come from the weapon appearance →
  `E261EA92` → entities → skeletons.

## 3. Sockets and placement

Skeleton node hashes (CRC32 of names we do not have; roles from where the nodes sit):

| hash       | role                                   | where                                        |
| ---------- | -------------------------------------- | -------------------------------------------- |
| `B6C65665` | weapon root                            | weapon skeletons                             |
| `7C0ED6ED` | sight mount                            | weapon + every sight                         |
| `CF87BB02` | aim point (on the reticle / iron post) | sights; pistols' second weapon skeleton      |
| `8750526E` | long-gun iron sight mount              | weapon                                       |
| `A0DF02C8` | barrel mount                           | weapon + barrels                             |
| `092BA12D` | muzzle                                 | weapon (child of the barrel mount) + barrels |
| `857FE71D` | magazine mount (`827FEB59` on Maestro) | weapon + magazines                           |
| `650079B4` | rounds inside a magazine               | magazines only (no weapon node: not placed)  |
| `0EDA5D4C` | grip mount                             | weapon + grips                               |
| `001521A9` | under-barrel mount                     | weapon + lasers                              |
| `48189745` | laser emitter                          | lasers                                       |

- Unit 71: the pawn's attach sockets have names. Record `50757935782` lists attach names, and their CRC32
  match pawn skeleton nodes: `D5ADDA99` `SOCKET_ATT_LHand`, `0A7DF37A` `SOCKET_ATT_RHand`, `53A4F2D1`
  `SOCKET_ATT_LHandGun`, `3A95D1C8` `SOCKET_ATT_RHandGun`, `59B3A6EA` `SOCKET_FP_Shield`; also `B6C65665`
  `Root`. The weapon socket `DF9A0D3A` and the 3P socket `02325860` match no name found
  (docs/research/animation.md, unit 71).
- A weapon has several skeletons: one rooted at the weapon root and sub-skeletons rooted at a socket
  (`7C0ED6ED@0`). They are merged through the first shared node. Weapon-rooted, larger skeletons win.
- Attachment meshes are authored in their mount frame. Sights have identity inverse binds. Placement of a
  vertex: `v_mount = IB × v` when the bound bone is the mount, else `nodesInMount[bone] × IB × v`.
  Boneless parts sit in the mount frame. Inverse binds are column-major.
- Mount of an attachment: its bindings' bone (rounds `650079B4` skipped), else the role default.
- The weapon socket wins. When the weapon has no such socket, the attachment's own weapon-rooted skeleton
  says where its mount sits (`mountInWeapon`). Outback: 56 attachments placed, 1 unplaced (a magazine on
  mount `8C7E1437` that its weapon does not have).
- Iron sights of long guns have no model of their own in the sight slot (`IRON SIGHT [PLACEHOLDER]` has no
  bindings): the weapon model carries them. Pistols aim over the `CF87BB02` node of their second weapon
  skeleton: z = 0.096 to 0.104 m above the grip frame.

## 4. Sight optics

All values below come from the sight models' materials and geometry.

- **Reticle:** the material with shader class 25. Its albedo texture is the reticle mask (alpha), its
  colour is the reticle colour and its alpha cutoff is the threshold. The quad's uv map is fitted (affine,
  least squares) so the renderer can sample the mask on any surface.

  | sight   | reticle colour    | cutoff   | quad (mm)        | texture | aim above mount (mm) |
  | ------- | ----------------- | -------- | ---------------- | ------- | -------------------- |
  | EosHolo | 1, 0, 0           | 0.992    | 6 × 6            | 256²    | 43.8                 |
  | RedDot  | 1, 0, 0           | 0.992    | 2 × 2            | 256²    | 18.1                 |
  | Reflex  | 0.024, 1, 0       | 0        | 1.8 × 1.8        | 256²    | 30.6                 |
  | 2.5x B  | 1, 0, 0 (2 quads) | 0, 0.992 | 6 × 7.1, 6 × 4.9 | 256×512 | 38.5                 |

  The 2.5x reticle is one texture on two quads: the lower one (stadia, cutoff 0) and the upper chevron
  (cutoff 0.992). The aim node sits at the chevron tip (z 38.5 mm), as on a real ACOG.
- **Aim point:** node `CF87BB02`, always at the reticle height. It sits on the reticle centre for the
  holo and red dot. For the reflex it is 3.6 mm in front of the reticle (y 42.5 vs 38.9 mm). For the 2.5x it
  is 15 mm behind the reticle plane (y 29.7 vs 44.6 mm), at the chevron tip. Sight line height above the
  grip frame: 0.096 to 0.213 m.
- **Lens glass:** there is no glass flag in the data. Lenses are recognised by shape: planar groups
  (thickness along Y ≤ 6 mm, mean normal |y| ≥ 0.85), untextured and not an ID material. The side comes
  from the normal (+Y front, −Y rear). The 2.5x rear lens is 25 mm across, its front lens 43 mm. Holo
  windows are 35 × 27 mm.
- **Tube interior:** black, non-planar groups deep along Y in sights. Drawn opaque black, double-sided.
- **Brightness and glass opacity** are not in the data. The renderer draws the reticle unlit at intensity 1,
  not tone mapped, so it reads in the dark. Glass is drawn at opacity 0.1. Both are guesses.
- **Reticle colour customisation:** the game lets players pick a reticle colour. The replay does not record
  it, so the data default above is used.

## 5. Default skin

Attachments and weapons draw in their item's default skin: the item's direct `0D94BADC` refs, the one with
the default flag and an appearance with materials. ID materials (untextured, max − min of the colour > 0.5)
take the skin's materials. Some weapons have no default skin we can find (Outback: 238373619834,
238373619867, 238373619912). They keep their own materials. The equipped skin (`33E7DDEF`) is applied by
unit 85 (§8).

Unit 85 found that the weapon body's "default skin" (`defaultWeaponSkin`, unit 39) is the default skin of the
weapon's first barrel item: its textures are laid out for the barrel mesh (the K1A's is the flash hider's
UV sheet), not for the body. The body's own default finish is not in the install (§8), so this stand-in is
kept: it gives the body a dark gunmetal look, with details that do not line up with the body.

## 6. Replay zoom and magnification

| sight                  | replay `zoom` while aiming | magnification (name) |
| ---------------------- | -------------------------- | -------------------- |
| non-magnifying / iron  | 0.900                      | 1                    |
| 2.5x A / B             | 0.420                      | 2.5                  |
| 3.5x A (Hibana, Villa) | 0.439                      | 3.5                  |

A tan model (`tan(fov/2)` scaled by zoom) gives 2.38× and 2.28× for these zooms, which contradicts
3.5x > 2.5x. The linear model in `features/camera/fov.ts` (fov × zoom) is kept. We found no forge source
for the zoom, so the 3.5x zoom stays unexplained (the game may magnify part of it inside the scope).

## 7. In-engine footage

Comparison frames are from `<game>\videos\` tutorial footage, extracted under `%TEMP%\r6-e2e\55\videos`.
That is the 2015 build, so the models differ from the current ones.

- ACOG-type ADS (`tutorial01` 17.2 s, `tutorial02` 18.5 s): the eyepiece opening spans 0.28 to 0.33 of the
  screen height and the housing ring about 0.45. The reticle is a small red mark at screen centre.
- Our 2.5x B in ADS (Ash, Outback 47.25 s): the opening spans about 0.08 of the height. The eye sits
  0.31 m behind the rear lens (rig ADS grip offset 0.22 m + eyepiece 0.065 to 0.088 m in front of the
  grip). In the 62° viewmodel framing, a 25 mm opening at 0.30 of the height needs the eye about 7 cm
  behind the lens. If the game draws the viewmodel at the zoomed world FOV, it needs about 20 cm. Either
  value is derived from footage, not read from game data.
- Hip fire (`tutorial01` 26.2 s): the scope housing sits on the right of the frame over the receiver,
  which matches our hip framing.

## 8. Equipped skins (unit 85)

Code: `packages/forge/src/attachment/skin.ts`; builds keyed `<uid>-<skin record>` (`attachmentSkinKey`).
Evidence: the Y11S3.3 install and the 35 Y11S3 matches in `MatchReplay/` (684 loadout weapons).

```text
loadout part 33E7DDEF → equipped skin 00FF18A8  {…, 5 × u64 weapon skin @113}
                          slots: barrel, grip, sight, under-barrel, magazine
weapon skin 0D94BADC v0  {u32 tag, u32 0, u64 @8 (not an installed uid), …, rarity}
attachment item          → its child skins 0D94BADC v1 {…, u64 appearance @8, u64 parent weapon skin @41}
                            → appearance 7FE5F877 → skin material (textures in the item's UV layout)
loadout part 02302D3D → weapon part 7FF0E4DF
                          v1: u64 appearance @8 → the body's skin material, directly or through model
                              containers 590E73FB that may add extra meshes ("dressing", own ID material)
                          v0: u64 @8 is not an installed uid
```

- **Slot order.** Of the 191 equipped-skin records in the install, 70 repeat one weapon skin five times. In
  the other 121, the weapon skin of slot 0 has child skins only on barrel items (34 records where it is
  exclusive), slot 1 only on grips (45), slot 2 only on sights (32), slot 3 only on lasers (34) and slot 4
  only on magazines (28). So the slots are barrel, grip, sight, under-barrel, magazine.
- **Attachment skins.** An attachment item lists one child skin per weapon skin (a barrel about 194). The
  child whose parent (@41) is the role slot's weapon skin is applied like the default skin: its materials
  replace the item's ID material. There are 42,494 child skins in `datapc64.forge`.
- **Weapon body.** The weapon skin record has no installed appearance, and no child skin is owned by a body
  record. The body's skin is the replay's weapon part: a version-1 part carries an appearance with the body
  material (the K1A's dragon skin: one 512² atlas that covers the body's 0–1 UVs). When the part's model
  containers add a mesh (the K1A's sculpted receiver piece, UVs 1–2), its ID material takes the part
  material with the same shader and the body takes the other one. Version-0 parts (the default finish and
  most skins) have no installed appearance, so the body keeps its default.
- **Tint.** Textured class-19 skin materials carry a header colour: white on default finishes, and tans,
  greens, blues, black or orange on other skins (a sample of 608 child skins: 34 white, 153 other colours,
  421 class 16). The colour is applied as the albedo factor. That the game multiplies the albedo by it is an
  assumption: no shader code is in the data for class 19.
- **Coverage (Y11S3, 684 weapons, 2,614 parts):**

  | role         | skin applied           | default kept (no child skin) | none (`REMOVE` / no model) |
  | ------------ | ---------------------- | ---------------------------- | -------------------------- |
  | weapon body  | 158 (20 with dressing) | 377 (version-0 part)         | —                          |
  | barrel       | 346                    | 0                            | 87                         |
  | grip         | 188                    | 207                          | —                          |
  | sight        | 283                    | 130                          | —                          |
  | under-barrel | 196                    | 13                           | 242                        |
  | magazine     | 336                    | 51                           | —                          |

  The grip and sight "default kept" rows are mostly the horizontal-grip and iron-sight placeholders, which
  have no model, so nothing is drawn wrongly. Counts include default-skin children (a player on the default
  finish: barrel 39, magazine 39, sight 31, grip 15, laser 15).
- **Not in the install.** Version-0 weapon-part appearances, weapon-skin appearances, and charm models (a
  charm item's u64 @8 is not an installed uid; the "no charm" item names `!NONE`). The game probably
  streams these cosmetics; we found no forge that holds them.

## 9. Y11S4 reticles: shader class 26 and MSDF masks (unit 129)

Code: `reticleMask` and `msdfMask` in `packages/forge/src/attachment/build.ts`. Evidence: the Y11S4 install
(10050079) and its 381 loadout weapons from `MatchReplay/` (2,783 part keys with skins).

Two sights changed. On Glaz's OTs-03 EosHolo (`379128554145`) the reticle quad's material is now
`410419915720`, shader class **26** (Y11S3: class 25, texture `285665011321`, a 256² alpha mask). Class 26
has an empty albedo slot (texture-slot spec ref 0). In the material, at +138, where class 25 has
`u32 0xA2F206E1`, class 26 has:

```text
u32 0xCB9A78CE, u64 → component 610370C5, f32 −0.15, f32 0.15
component 610370C5  {u32 kind, u64 texture spec 87CE3D94, u8}
texture spec → map (`410419909526`, 128², RGB)
```

- **The map is a multi-channel signed distance field (MSDF):** the reticle is where the median of R, G and
  B is above 0.5. Decoded at 4× (512²) with a one-texel-wide edge, it matches the Y11S3 mask (ring, four
  ticks, centre dot) at the same quad size (6 × 6 mm), colour (1, 0, 0) and cutoff (0.992). The −0.15 and
  0.15 floats are probably the distance range; they are not used.
- **The Bearing 9's EosHolo** (`379793656710`) has both: the class-25 quad (texture `285665011321`) and a
  class-26 quad with the MSDF, at the same place and size. Both are exported as reticles.
- **All other sights** (RedDot, Reflex, the 2.5x scopes, the iron-sight placeholders and every other
  EosHolo) are still class 25 on Y11S4.
- **No other attachment changed format.** Every Y11S4 weapon body, barrel, grip, under-barrel and magazine
  in the corpus builds with the Y11S3 code; the class-id dialect is chosen per sub-file
  (`core/classIds.ts`), not from the build label.
