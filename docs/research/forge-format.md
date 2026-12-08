# `.forge` archive format (Siege X, Y11S3 build)

Install: `C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege` — 314 `.forge` files, 77.5 GB.
The implemented reader is `packages/forge/src/core/*` (container walker, index, Oodle, resource reader, textures).
Use it; don't re-implement container parsing.

## 1. File header (LE)

| Offset                                                                                                                                                                                                                                                                                                                                                                                                                                | Field               | Value                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------- |
| 0x00                                                                                                                                                                                                                                                                                                                                                                                                                                  | magic               | `scimitar\0`                                                   |
| 0x09                                                                                                                                                                                                                                                                                                                                                                                                                                  | u32 version         | 34 (most files); 33 for some April-2026 meshshape/gidata files |
| 0x0D                                                                                                                                                                                                                                                                                                                                                                                                                                  | u64 FAT location    | 0x22 (v34) / 0x1E (v33)                                        |
| 0x15                                                                                                                                                                                                                                                                                                                                                                                                                                  | u64 global meta key | 0x10                                                           |
| 0x1D                                                                                                                                                                                                                                                                                                                                                                                                                                  | u8                  | 1                                                              |
| 0x1E                                                                                                                                                                                                                                                                                                                                                                                                                                  | u32 (v34 only)      | 6 or 8                                                         |
| FAT entries (20 B: `u64 offset, u64 uid, u32 size`) are plaintext in v33 but **obfuscated in v34** — not needed.                                                                                                                                                                                                                                                                                                                      |
| Meta table (320 B/entry) is zeroed: names are stripped. A trailing package descriptor (`06000000 2eeb8bab 332a0472 01000000 0d8202ef bf327354 01000000` + plaintext package name, e.g. `PVP04_ClubHouse_MOD`) holds at descriptor+0x5C a u64 equal to the replay `worldid`. Y11S4 re-hashed the two type ids (`06000000 21ff05e1 67690845 01000000 8f687bf1 925c8120 01000000`, §7); `findPackageDescriptor` also matches the layout. |

## 2. Data containers

Magic u64 `0x1015FA9957FBAA37` (bytes `37 AA FB 57 99 FA 15 10`):

```
u64 magic | u16 3 | u16 0x0F | u8 0 | u16 0x8004 | u32 chunkCount
chunkCount × { u32 unpacked, u32 packed }
per chunk: u32 checksum, data[packed]        (packed == unpacked → stored, else Oodle Leviathan `8C 0C`)
```
Chunks ≤ 256 KiB. **Asset layout:** each asset starts on a 4 KiB boundary and is two containers:

1. TOC container (usually stored; **15,285 of 857,798 are Oodle-packed**): `u32 count` + count × `(u64 uid, u32 size)`; the size has flags in the high bits — **mask `& 0x3FFFFFFF`** (`0x40000000` seen in texture & sound forges); texture/sound TOCs end with **16 extra bytes** (hash).
2. Data container holding the concatenated sub-files.
   Index by hopping container headers (never use the FAT). Whole install: 94.6 s, 857,798 entries, 4.52 M resources, 1.887 M unique uids. textures0 (3.8 GB) indexes in 1.3 s with the size mask.

### Sub-file header

```
u16 nameLen, u16 2, u32 ?, name[nameLen] (hashed/obfuscated), u32 kind @at, u64 uid @at+4
payload usually starts with `kind` again at at+12
```
The sub-file uid equals its TOC uid. Type ids mostly are NOT CRC32 of class names anymore — follow references instead of hard-coding where possible. Duplicates across forges are byte-identical (3,176/3,182) — dedupe by uid; for sound, prefer the newest forge (patch forges override).

## 3. Oodle

No `oo2core*.dll` ships with Siege (statically linked; exe packed). Use the user's own DLL found on disk:
`D:\SteamLibrary\steamapps\common\Battlefield 2042\oo2core_8_win64.dll` (verified byte-exact), also Destiny 2 `bin\x64\oo2core_9_win64.dll`, NFS Heat `oo2core_6_win64.dll`.

```
OodleLZ_Decompress(src, srcLen, dst, rawLen, 0,0,0, null,0, null,null, null,0, 3) -> i64 written
```
Loaded via koffi (works in Node, Electron, Bun). Never bundle or redistribute the DLL.

## 4. Textures

- CompiledTextureMapData payload: magic `3D4B0CC3`, u32 size+4, u32 7, raw BCn at magic+12. Trailer at magic+8+size: `w, h, 1, 0, mipShift @+16, 0, 1, 0, format @+32, 1, 0, texType @+44`. Real size = `w >> mipShift`. Images may hold a single mip or a full chain.
- Format codes (measured): 2/3 = BC1, 4 = BC3, 5 = BC3 (likely), 6 = BC5 (normal; rebuild Z), 7 = unknown/rare, 14 = BC4, 15 = probably RGBA16F (8 B/px), 16 = BC7 (6 B/px for cubemaps).
- Tier types: `0xD7B5C478` Low / `0xF9C80707` Medium / `0x59CE4D13` High / `0x9F492D22` Ultra / `0x3876CCDF` Future — tier k lives in `…textures{k}.forge` (100 % of 738 checked); tier 0 ≈128 px, tier 4 up to 4096 px. GUI: `CompiledLowResolutionGuiTextureMap 0x9468B9E2`, `CompiledMediumResolutionGuiTextureMap`, in `*_guitextures0/1.forge`.
- RainbowForge names still valid: `CompiledMeshObject 0xABEB2DFB`, `CompiledMesh 0xFC9E1595`, `CompiledTextureMap 0x13237FE9`, `CompiledTextureMapData 0xC30C4B3D`, `CompiledMeshShapeDataObject 0x9231EE0F`.
- BCn → RGBA via `texture2ddecoder.js` (MIT, WASM; returns BGRA). GPU path: WebGL2 `EXT_texture_compression_s3tc` (BC1/3), `EXT_texture_compression_rgtc` (BC4/5), `EXT_texture_compression_bptc` (BC7).

## 5. UI asset chains (verified)

- **Operator icon** `roleimage` 104189662110 (0x184230139E): object of type `0x87CE3D94` in `datapc64_ondemand_playgo.forge` (0x4396000) → references 0x184230139F, a `0x07CA0C90` descriptor; after marker `777d696f`: w=192, h=192, 2 tiers, sizes 0x2400/0x9000, data uids 0x18423013A5 (96×96 Low GUI tex in `datapc64_merged_playgo_bnk_guitextures0.forge` @0x5A04000) and 0x18423013A6 (192×192 Medium in `…guitextures1.forge` @0x116E3000). Format 16 = BC7.
- **Portrait** `roleportrait` 104189662136 → same chain → 436×736 BC7 (uid 0x18423013BF in guitextures0 @0x5A07000). Thorn's ids also resolved.
- **Fonts**: 27 complete TTF/OTF inside type `0x9770EC87` sub-files in `datapc64_ui_playgo.forge` (find sfnt header `00010000` / `OTTO`): ScoutCond (Regular/Bold/Italic), Scout-Regular, ScoutMonoNum, ScoutCondMonoNum, ScoutWGL, Noto family. Scout is commercial (Font Bureau): extract at runtime, never bundle.
- **GUI textures**: ~280k across forges (211k in `mtx`), hashed names → visual catalog needed for HUD icons.
- **Videos**: 30 loose VP8 WebM under `videos\` (12 hub backgrounds in `videos\ui\` 2560×1440, `videos\bootflow\y10s4_bootflow_logo.webm` 1920×1080, battlepass/intros). Directly playable in Chromium.
- No loose fonts/images; `localization.lang` only selects language; `streaminginstall.ini` maps files to install chunks.

## 6. `.depgraphbin`

One Oodle container: flag byte (2) + 24-byte `(u64 parent uid, u64 child uid, u64 flags)` edges. Bank: 22,486 edges, 37 parents → 13,381 children. It is the map's dependency list into the shared `merged_bnk` forges. Clubhouse: 13,670 children (161 unresolved) → mesh 4,632, meshshape 2,756, textures 5,915, sound 168, GI 13.

## 7. Class-id dialects (Y11S4)

Sub-file kinds and the component ids inside payloads are 32-bit class hashes. Y11S4 (replay code 10050079)
re-hashed every class id of the reflected objects in its **data** forges: World `0xB4F9751B` → `0x65C5B9B0`,
layer `0xFAEB9AB4` → `0xA63AB50E`, entity `0x3ADFCF6C` → `0xE195240F`, wrapper `0x7DFEB735` → `0x9F29B3C5`,
material `0x505A2021` → `0xAAE211B3`, AABB component `0x6B2336E6` → `0x96048FDC`, … (139 of 139 kinds in the
Chalet forge changed; layouts did not). **Bank** forges kept theirs (CompiledMeshObject `0xABEB2DFB`,
texture tiers `0xD7B5C478`…, GI blob `0xDA9D16FF`), and forges byte-identical to the previous build still
carry the old ids, so one build mixes both. The reader translates per sub-file: a sub-file whose header kind
is a known re-hashed id gets the canonical (Y11S3) kind and every re-hashed 4-byte value in its payload
rewritten (`packages/forge/src/core/classIds.ts`); every other sub-file is left as is. The table comes from
`cli classids` (same-uid resources of both builds: header kinds, plus same-length payloads at equal
offsets); re-run it if a later build re-hashes again.

## 8. Prior art / licences

- TrueShadow01/R6-Extractor — Python, **GPL-3.0** (works on current build: operator models → glTF, textures → PNG, WEM via vgmstream). Read for understanding only, never copy.
- parzivail/RainbowForge — C#, **no licence**, archived 2022. Names only.
- kazonix/Prism_V2 (RainbowForge fork), Fialsss/Reliquary (GPL-3.0 + attribution).
- Holdi601/3DHeat-Ext-R6-Maps — Python, **MIT** © 2026 Holdi601 (map geometry → glb in replay frame). Code reuse allowed with notice.
- powzix/ooz (GPL-3.0) — do not use.
