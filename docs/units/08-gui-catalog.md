# Unit 08 — GUI catalog & HUD icons

Branch `worktree-agent-a1cbc915c9c9d2d3d`. Verified against the installed Y11S3 build.

## What I built

All files are in `packages/forge/src/catalog/`.

| File               | What it does                                                                                                                                                                                                                                                                                                                      |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gui.ts`           | Resolves the GUI image chain: image object `0x87CE3D94` → descriptor `0x07CA0C90` → texture tiers. It decodes with a choice of tier (`smallest`, `largest` or a max width) and reads tiers lazily. It flips images upright and strip-decodes big textures (see the WASM OOM finding). It also decodes uncompressed format code 0. |
| `pixelFont.ts`     | An original 3×5 bitmap font (digits, A–Z, symbols) for captions. No third-party font.                                                                                                                                                                                                                                             |
| `sheet.ts`         | Contact sheets. It computes the grid layout, fits and resizes thumbnails (box filter), and classifies each image as glyph, alpha, opaque or empty. Thumbnails render over a dark checkerboard so white HUD glyphs stay visible.                                                                                                   |
| `known.ts`         | The `KnownIconsFile` schema, `ICON_KEYS` (checked at compile time to cover every `IconKey`) and `validateKnownIcons`.                                                                                                                                                                                                             |
| `known-icons.json` | Curated, uids only: all **23/23 IconKeys** and **24 map art** images keyed by worldId. Each entry carries an `alt` fallback list and a confidence note. `unresolved: []`.                                                                                                                                                         |
| `index.ts`         | See the API list below.                                                                                                                                                                                                                                                                                                           |
| `cli.ts`           | The `cli catalog` command (subcommands below).                                                                                                                                                                                                                                                                                    |

`index.ts` exports:

- `buildGuiCatalog(forge, opts)` writes `<class>-NNN.png` sheets and `catalog.json` (uid, object, descriptor, tiers, size, forge, class, format, sheet and cell).
- `enumerateGuiImages`, `refsForUids`, `safeResolve` and `resolveForgeName`.
- `extractKnownIcons(forge, cacheDir, opts?)` writes `ui/icons/<IconKey>.png` and `ui/mapart/<worldId>.png`. It returns `KnownIcons` built with `iconUrl()` and `mapArtUrl()`, plus `missing`.
- `decodeKnownRef` and `KNOWN_ICONS`.

`cli catalog` subcommands:

- `[sheets]` takes `--forges --class --uids --thumb --per-sheet --min-size --max-size --limit`.
- `extract [--cache]`
- `show <uid…> [--max-width]`
- `info <uid…>`
- `validate`
- `help`

Unknown options and bad uids are rejected with a usage message.

**Tests**: 29 in total, 26 without real data.

- `sheet.test.ts`: layout geometry, fit and resize, classification, the font, and a sheet render round-tripped through PNG.
- `gui.test.ts`:
  - descriptor and image-object parsing, rejection of bad payloads, and cycles
  - resolving and flipping the chain with a fake forge
  - lazy reads of tiers
  - BGRA8 decoding
  - strip decode compared with a direct decode on a 1024×1030 BC1
- `known.test.ts`:
  - the JSON matches the schema
  - every IconKey is mapped or listed as unresolved, and the majority are mapped
  - map art keys are worldIds in `@r6/game-data`
  - negative validator cases
  - forge-name and malformed-uid handling
- `catalog.real.test.ts` (`R6_REAL=1`, about 8 s):
  - renders a 60-image catalog and decodes its sheets
  - every curated uid resolves
  - the full extraction gives 23 icons and 24 map art with `missing: []`, and each PNG's size matches its entry

## Key findings and numbers

### Descriptor layout

The descriptor `0x07CA0C90` has the marker `77 7D 69 6F` at payload offset 57. Fields after the marker:

| Offset        | Field                 |
| ------------- | --------------------- |
| +8            | width                 |
| +12           | height                |
| +20           | tierCount             |
| +24           | slots (5)             |
| +28           | slots × u32 byte size |
| +28 + 4·slots | slots × u64 tier uid  |

- The descriptor's width and height are the size of the largest tier.
- The image object `0x87CE3D94` is a 19 B payload with the descriptor uid as a u64 at offset 11.
- **Tiers are listed smallest → largest** in all 5,194 descriptors checked (ui and ondemand playgo).

### Tier kinds

Descriptor tiers use 7 resource kinds: `0x9468B9E2` (Low, `*_guitextures0`), `0x05A61FAD` (Medium, `*_guitextures1`), `0xD7B5C478` (`*_textures0`), `0xF9C80707`, `0x9F492D22`, `0x59CE4D13` and `0x3876CCDF`. All of them are compiled texture payloads.

### GUI textures are stored bottom-up

Every texture reached through a descriptor must be flipped vertically, whatever the tier's kind. This was confirmed on text textures ("ANTI-CHEAT", "R6|SHARE"), letters, digits, the hourglass and the warning triangle. The `0xD7B5C478` round-outcome tiers are upright only when flipped. Before I found the flip, I had misread several icons (a padlock as the defuser, for example).

### texture2ddecoder.js WASM OOM

- The decoder aborts with `Aborted(OOM)` at about 2048² (16 MB output). After that, **every later decode in the process fails**.
- 1536² works repeatedly.
- My first catalog run had 1,725 failures after one 3960×2552 BC1.
- `decodeTextureSafe` fixes this by decoding in strips of block rows of at most 1 M px each (BCn blocks are independent), and by picking a mip by max width.

### Format codes not in core's `FORMAT_CODES`

- **Code 0 is uncompressed BGRA8** (4 B/px, verified by colour on a 1-UP mushroom and an operator render). The catalog decodes it itself.
- **Code 15 is 1 B/px in GUI tiers.** Core maps it to `rgba16f` (8 B/px), so it gets no mips and can't decode. Example: 431312594273/274 (1392×1056).

### Catalog numbers

| Forge                                | GUI images | Details                                          |
| ------------------------------------ | ---------- | ------------------------------------------------ |
| `datapc64_ui_playgo.forge` (default) | 2,193      | 25 sheets in about 22–25 s                       |
| `datapc64_ondemand_playgo.forge`     | 62,186     | store cards, charms, operators, gadgets, map art |

For ui_playgo:

- **Formats**: bc7 1,619, bc3 287, bc1 282, bgra8 4, failed 1 (code 15)
- **Classes**: glyph 1,394, alpha 466, opaque 309, empty 23, failed 1

### Map art

Map art is the 3840×2160 aerial key art in ondemand_playgo. For 16 of the 24 maps the art uid is **worldId + 25k…71k** (16 hits in a (worldId, worldId+300k] window), each confirmed visually. The other 8 were matched by eye:

- kanal
- yacht
- bank
- kafe
- house
- emerald plains
- casino
- bartlett

Extraction keeps the largest tier or mip that is ≤ 1920 wide, so the PNGs are 1920×1080.

### HUD icon families

| Uid family                      | Size              | Contents                                                                       |
| ------------------------------- | ----------------- | ------------------------------------------------------------------------------ |
| `4532967536xx`                  | 64×48 event icons | death, plus (dbno), crosshair (kill), diamonds, assist hand, teamkill triangle |
| `3646328079xx`                  | 52×52 scoreboard  | assist, ⊘, death, kill, ping bars, star (score)                                |
| `3620414822xx`                  | 72×84             | round outcomes (elimination, objective, time)                                  |
| `197499385275` / `197499385281` | 336 px            | attack / defense                                                               |
| `13365106xxxx` / `13365107xxxx` | —                 | generic gadgets (barbed wire, claymore, frag, reinforcement)                   |

## E2E evidence

Everything is under `%TEMP%\r6-e2e\08\`.

- **Command 1**: `bun run --cwd packages/forge cli catalog --out %TEMP%\r6-e2e\08` → `glyph-000..013.png`, `alpha-000..004.png`, `opaque-000..003.png`, `empty-000.png`, `failed-000.png` and `catalog.json`.
  - I Read the sheets.
  - `glyph-005.png` holds the event icon family (#541–#547).
  - `glyph-006.png` holds the round outcomes (#619–#621) and the camera (#632).
- **Command 2**: `bun run --cwd packages/forge cli catalog extract --out %TEMP%\r6-e2e\08` → `cache\ui\icons\*.png` (23) and `cache\ui\mapart\*.png` (24).
  - The output line was `icons 23/23, map art 24, missing none`.
  - I Read the icon PNGs through `review-icons.png` and `review-mapart.png`, which put every extracted PNG on a checkerboard. A raw white icon Reads as white on white.
- **Identification and debug sheets**:
  - `cand1..6\` (icon candidates)
  - `aerial*\`, `maprefs\`, `ondemand\` (map art search)
  - `orient\` (flip check)
  - `fmt0\sel-000.png` (format 0 BGRA check)
  - `show\`

## Contract changes

**None.** Nothing in `@r6/shared` changed. Everything below is additive and inside the owned `catalog/` module:

- `extractKnownIcons` gained an optional third parameter, `opts`.
- `KnownIcons` gained an optional `missing?: string[]`.
- `GuiCatalogOptions` gained optional fields.
- There are new exports.

**Behaviour note**: the scaffold stub's doc comment said `forges` defaults to "all _guitextures_ forges". The default is now `datapc64_ui_playgo.forge`. The `*guitextures*` forges hold only tier data, with no descriptors or object uids. Enumerating them gives tens of thousands of anonymous tiers. `--forges` still accepts any forge, including the short forms such as `ui_playgo`.

## Integration needs

1. **Unit 07 (`extract/index.ts` `runUiJob`)**:
   - Call `extractKnownIcons(forge, cacheDir)` and copy `icons` and `mapArt` into the `AssetManifest`. Log `missing`, which is empty on Y11S3.
   - Operator role images are GUI descriptors too, so they are **stored bottom-up**. Decode them with `resolveGuiImage` + `decodeGuiImage` from `@r6/forge`, which flip them, or flip the rows yourself.
2. **Core texture (`core/texture.ts`, coordinator)**:
   - `decodeTextureRgba` should strip-decode as `catalog/gui.ts` `decodeTextureSafe` does (or call it). Today any texture of 2048² or more aborts the shared WASM decoder, and every later decode fails, for every unit (world and material textures included).
   - Add format code `0` as `bgra8`.
   - Re-check code `15`: it is 1 B/px in GUI tiers.
3. **HUD, scoreboard and library units**:
   - Use `iconUrl(key)` and `mapArtUrl(worldId)`.
   - The `roundWin.*` and `roundLoss.*` icons are the same glyphs; tint them with the team colour.
   - Icons are white on transparent; tint with CSS (`mask-image`) or a canvas.
   - Map art is missing for clubhouse, oregon and close_quarter, so a fallback is needed there.
4. **`docs/research/forge-format.md` §5** (coordinator) could take the descriptor layout, the tier kinds, the bottom-up storage and format code 0 from the findings above.

## Dependencies needed

None. `pngjs` and `texture2ddecoder.js` were already dependencies of `@r6/forge`.

## Known gaps

- **Low-confidence icons**, identified by eye:
  - `suicide`: a 24 px skull, the only skull found.
  - `defuserPlanted`: the tall 20×52 variant of the defuser plug.
  - `dbno`: a plus sign.
- **Medium-confidence icons**: `drone`, `headshot`, `gadget` (a generic frag; an operator's own gadget icon is better when known) and `reinforce`.
- **Map art not found** for clubhouse (407193663917), oregon (434715462383) and close_quarter (376550097074). Unconfirmed candidates: 129822637043 and 305979381870.
- **Medium-confidence map art**: kafe and calypso_casino.
- **One GUI image fails to decode**: 431312594271, format code 15, which needs the core fix above.
- **Build-specific uids.** The uids are only verified on Y11S3. After a game update, stale uids show up in `extractKnownIcons(...).missing` and in `cli catalog validate`/`extract`. Re-curate them with `cli catalog --uids …` and the contact sheets.
- **Map art is aerial key art**, not an in-game minimap or blueprint.
