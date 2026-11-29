# Unit 07 — UI art, fonts & UI job (`ui-art`)

Owned: `packages/forge/src/{operator,fonts,extract}/**`. Branch `worktree-agent-a72d98a929f82e032`.

## What was built

| Module                   | Purpose                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operator/descriptor.ts` | UI image chain: `parseImageDescriptor` (0x07CA0C90), `descriptorUidOf`, `resolveImageChain` (image object / descriptor / texture uid → tier texture uids), `imageSizeOf`, `readTexture`.                                                                                                                                                                                                                       |
| `operator/index.ts`      | `extractOperatorImage(forge, uid, cacheDir, opts?)` → `<cacheDir>/ui/operators/<uid>_<tier>.png`, tiers numbered smallest → largest over the tiers that decoded; reuses cached PNGs whose IHDR size matches; rows flipped (`flipY`, default true; orientation below).                                                                                                                                          |
| `operator/heroes.ts`     | `scanHeroImages` / `heroImagesFromRecord`: every hero record (0xD0EC9CCC, = replay `heroname`) in `datapc64.forge` → its icon (`roleimage`) + portrait (`roleportrait`) image objects.                                                                                                                                                                                                                         |
| `fonts/sfnt.ts`          | From-spec sfnt reader: table directory validation, `findSfnt` (magic `00 01 00 00` / `OTTO` / `true` + directory), carve length, table + whole-file checksum verification, `name` (Windows/Unicode/Mac Roman), `OS/2` weight/italic, `head.macStyle`.                                                                                                                                                          |
| `fonts/index.ts`         | `extractFonts(forge, cacheDir, opts?)` → `<cacheDir>/ui/fonts/<Family>-<Style>.<ttf                                                                                                                                                                                                                                                                                                                            | otf>`as`FontEntry[]`(URLs via`cacheUrl`), deduplicated by sha1, cached files rewritten only if the bytes differ. `extractFontsDetailed` adds uid / PS name / sha1. |
| `extract/index.ts`       | `runUiJob(ctx, opts?)`: fonts → hero scan → operator PNGs → unit 08 icons/map art → `<cacheDir>/ui/manifest.json` (atomic write), progress phases `fonts, scan, operators, icons, done`, abort-aware. Partial runs (`--only`, `--uids`) merge into the manifest on disk. Hero scan cached in `ui/operators/heroes.json` (keyed by `datapc64.forge` size+mtime); PNG layout version in `ui/operators/.version`. |
| `extract/known.ts`       | roleimage/roleportrait/heroNames uids from `@r6/game-data` `OPERATORS` (field names read defensively: `roleImage*`, `rolePortrait*`, `heroNames`).                                                                                                                                                                                                                                                             |
| `extract/subfiles.ts`    | `forEachSubFile`, `scanU64` (keeps uids < 2^32), `indexedSize`, **`readExact` / `kindExact`** (see index bug below).                                                                                                                                                                                                                                                                                           |
| `extract/sheet.ts`       | `contactSheet` (alpha-composited grid) for visual checks.                                                                                                                                                                                                                                                                                                                                                      |
| `extract/cli.ts`         | `bun run --cwd packages/forge cli ui [--out dir] [--force] [--only fonts,operators,icons] [--uids a,b] [--sheet] [--json]`.                                                                                                                                                                                                                                                                                    |
| `extract/testing.ts`     | Test helpers: in-memory `Forge` (real `ForgeIndex`, fake reader), payload builders (image object, descriptor, BC1 GUI texture, synthetic TrueType with valid checksums, font resource, hero record), corpus header probe.                                                                                                                                                                                      |

Operators in the manifest = game-data uids ∪ `ctx.key` (comma-separated uids, e.g. from the library) ∪ icon + portrait of every hero record.

## Key findings and numbers (Y11S3 install)

- **Image chain** (all 156 corpus uids): object 0x87CE3D94 payload `kind, u32 3, u8, u8, u8, u64 descriptor @11`. The descriptor is usually a sibling in `datapc64_ondemand_playgo.forge`, but sometimes lives in `datapc64.forge` (e.g. Sledge's icon). Descriptor after marker `77 7D 69 6F` (m): `m+8 w, m+12 h, m+20 tierCount, m+24 cap (5), m+28 cap×u32 byte sizes, then cap×u64 tier uids` (listed twice). Tiers: Low 0x9468B9E2 (`…guitextures0`) / Medium 0x05A61FAD (`…guitextures1`); BC7 (code 16) or BC3 (code 5). Many uids are < 2^32, which `ForgeReader.scanRefs` skips, so the chain is followed by offset rather than by scanning.
- **Hero records** (0xD0EC9CCC, 318 with images): 8 image refs in a fixed order, `0: 192² icon (=roleimage) · 1: 1040×1776 full body · 2: 436×736 / 328×552 portrait (=roleportrait) · 3: 1720×1300 · 4: 400×224 · 5: ~440×424 · 6: 256² · 7: 400²`. The scan finds the icon and portrait of **every operator in all 171 local replay rounds (78 icons + 78 portraits)**. The corpus test covers 31 rounds with 65 + 65 uids.
- **Orientation**: every operator image is stored **bottom-up**, the square icons as well as the photographic renders (portraits, full body, banners), the same as all GUI textures (unit 08). `extractOperatorImage` flips every image (`flipY`, default true). Checked visually on all 434 images after the flip: Capitão's crossbow bolt points up, Rook's vest and the 3D bust icons are upright, and the event icons' badges sit bottom-right. An earlier rule (`flipY: 'auto'`, flip only non-square images) left every square icon upside down; `OPERATOR_CACHE_VERSION` 4 re-decodes those caches.
- **Fonts**: 27 sfnt resources (kind 0x9770EC87, `kind, u32 length, sfnt`) in `datapc64_ui_playgo.forge`, giving 26 unique files (one CJK SC OTF is duplicated). **All tables and whole-file checksums are valid (= 0xB1B0AFBA)**. Scout family: `Scout` 400 · `ScoutCond` 400 / 400 italic / 700 · `ScoutCondMonoNum` 700 · `ScoutMonoNum` 400 · `ScoutMonoNumCond` 700 · `ScoutWGL` 400 · `ScoutCondWGL` 700. Noto fallbacks: Sans, Sans Cond, CJK JP/SC/TC, KR, Thai, Kufi Arabic. Also `R6ArabicThai`, `MDChamGothicL_NC` and `DFGGothicP-W5`. The Scout `*-Bold` files declare usWeightClass 450, so the CSS weight follows the style name (700).
- **Naming rules**: family = nameID 16, else nameID 1 with its `-Regular` suffix removed (`Scout-Regular` → `Scout`). A width in nameID 17 (`Condensed Bold`) keeps nameID 1 (`Noto Sans Cond`). Style = nameID 17, else nameID 2. Same-name collisions get a `-<uid>` suffix.
- **Timing**: a full job takes 9.2 s cold and 1.2 s cached. Output: 434 operator images, 702 PNG tiers (91 MB) and 26 fonts (84 MB).

### Core bug found (not in my paths): u16 sub-file numbers

`ForgeIndexData.entrySub` is a `Uint16Array`, but two assets in `datapc64.forge` hold **74,690 and 178,729 sub-files**. Sub numbers above 65,535 wrap, so **`forge.read(uid)` / `kindOf` / `texture` return the wrong sub-file for 122,347 entries**. Examples: Thermite's hero record 423855929 and Sledge's icon descriptor. Other forges checked are clean (ondemand_playgo 0/193k, ui_playgo 0/450k). I work around it with `readExact` (verifies `sub.uid`, falls back to a per-asset uid map). **Coordinator fix**: in `ForgeReader.read`, check `sub.uid === uid` and fall back to `subs.find`, or widen `entrySub` to u32 (index v2). This affects units 06, 13 and any unit that reads `datapc64.forge` records.

## E2E evidence

`bun run --cwd packages/forge cli ui --out %TEMP%\r6-e2e\07 --sheet`:

- `%TEMP%\r6-e2e\07\ui\manifest.json`: 26 fonts and 434 operators (267 × 96+192 icons, 128 × 436×736, 38 × 328×552, 1 × 200+400); icons and mapArt are empty (unit 08 is a stub).
- Contact sheets: `%TEMP%\r6-e2e\07\operators-icons.png` (all icons decode with correct colours and alpha) and `%TEMP%\r6-e2e\07\operators-portraits.png` (all upright after the flip).
- Sample PNGs read: `104189662110_0/1.png` (Maestro 96/192), `2461366799_1.png` (Sledge 192), `1494825845_1.png` (Thermite 192), `27880706920_0.png` (Thermite portrait 436×736, upright).
- Verification script: 0 of 156 replay uids missing, 0 of 702 PNG size mismatches, 26 of 26 fonts with every table checksum OK and whole-file checksum OK. Family names come from the `name` table.
- Tests: 33 synthetic + 6 `R6_REAL=1` (verified chains 104189662110 → 96 + 192 and 104189662136 → 436×736; corpus coverage; fonts valid; full job).

## Contract changes

None in `packages/shared/src/contracts/**`. Additive changes inside my stubs (names and existing parameters unchanged):

- `extractOperatorImage(forge, uid, cacheDir, opts?)`: optional `{ force, flipY, log }`. `OperatorImageResult.tiers[].file` is the cache-relative path (`ui/operators/<uid>_<n>.png`, like `FontEntry.file`).
- `extractFonts(forge, cacheDir, opts?)`: optional `{ forges, force, signal, log, onProgress }`.
- `runUiJob(ctx, opts?)`: optional `UiJobOptions`. For `kind: 'ui'`, `JobContext.key` / `JobRequest.key` may carry comma-separated extra operator image uids.
- New exports in `operator/`, `fonts/` and `extract/` (not re-exported from `packages/forge/src/index.ts`, which is unchanged).

## Integration needs

- **Coordinator / core**: fix the u16 `entrySub` wrap (above). `docs/units/BRIEF.md` fails `biome check` formatting at the scaffold commit, so `bun run lint` exits 1 for every unit. My paths are clean.
- **Unit 06 (game-data)**: optionally add `roleImageUids` / `rolePortraitUids` / `heroNames` to `OperatorInfo`; they are picked up automatically. The hero records give an exact `heroname → roleimage/roleportrait` map (`HeroImages`) if you want icons without replays.
- **Unit 08 (gui-catalog)**: `extractKnownIcons` provides `icons` and `mapArt`; I merge them as-is. `resolveImageChain`, `readTexture` and `flipRowsInPlace` are reusable. Note that photographic GUI art is stored bottom-up.
- **Unit 19 (asset service)**: run the `ui` job with `key` = roleimage/roleportrait uids from library headers (optional; hero records already cover all 171 local rounds). The fonts are about 84 MB because of the CJK fallbacks; all are kept because player names can be CJK.
- **Unit 20 (design system)**: register `@font-face` from `manifest.fonts` (`family`, `weight`, `style`, `url`): `ScoutCond` 400/700 + italic for display/HUD, `ScoutMonoNum` / `ScoutCondMonoNum` for numbers, Noto for CJK, Thai and Arabic fallback.
- **Units 21–29**: `manifest.operators[roleImageUid].tiers` (smallest → largest; 96 for cards, 192 for HUD) and `operators[rolePortraitUid]` (436×736). `operatorImageUrl(uid, n)` matches the file names.

## Dependencies needed

None (uses pngjs, texture2ddecoder.js and node:crypto).

## Known gaps

- **mapArt** comes only from unit 08. I found no worldId → map-art record. Only a playlist record (0xC854D43F) lists worldIds with 660×404 / 2640×1616 art, and that art is not per map.
- The other six hero image slots (full body, banners) are not extracted. They could feed a richer UI later.
- `operators` also holds about 280 extra variant icons and portraits (event or elite records) that are not in any replay. They are cheap (about 0.2 MB each) and cached.
