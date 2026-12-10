# Unit 78: version profiles, dispatch, truncated files, `cli versions` (`rec-version`)

Unit 78 makes the parser say what it can read before it reads it. Each `.rec` gets a **version profile**
from its header identity (`version`, `code`, container version): `full`, `legacy` (unit 79) or
`unsupported`. Every parse entry point routes on that profile. The unit also reports a clear
`UnsupportedReplayError` for files it cannot read, salvages truncated and unfinished files instead of
crashing, and adds `cli versions`, a per-match inventory.

Corpus result (35 matches, 205 rounds, `MatchReplay/`): every match is `full` on the `Y11S3` profile.

- **Builds:** 23 matches on build 10030685 and 12 on 10048442 (as in BRIEF-PHASE5).
- **Unfinished rounds:** two, R02 and R05 of `Match-2026-11-30_21-40-24-4668`. Both now parse as header-only
  rounds with the damage reported; neither crashes.
- **`cli match` before vs after, all 35 matches:** scores, kills and K/D/A are identical. The only
  differences are the added version/format fields and the two unfinished rounds' duration and notes (see
  Findings).

## What was built

### Version profiles: `packages/rec-parser/src/core/formatSupport.ts`, `core/profiles.ts`

- **`formatSupport(identity)`** applies the support rules. It has no channel imports, so the container
  reader can use it without an import cycle. The rules, in order:
  1. **`full`, profile `Y11S3`:** container version 8 and a season ≥ Y11S3.
     - `verified: true` only for builds 10030685 and 10048442.
     - Any other build, a missing code, or a **newer season** (e.g. `Y12S1`) is still `full`, but
       `verified: false`, with a reason ("Y12S1 is newer than the verified Y11S3 layout; decoded with the
       Y11S3 profile (unverified)"). Decoder failures then show per round in `diagnostics.decoders`.
     - A container-8 header whose `version` is not a season string is tried the same way.
     - **Decision on an unknown newer version: try `full` and report; never refuse.**
  2. **`legacy`:** whatever unit 79's `isLegacyFormat({ version, code, containerVersion })` claims. The
     profile id is `legacy:<season>`.
  3. **`full`, unverified:** an earlier Siege X season (Y10S1–Y11S2) on container 8 that unit 79 does not
     claim.
     - Basis: `version.ts` says Siege X replays use this layout.
     - Unit 79 can take these seasons over, because the legacy check comes first.
  4. **`unsupported`:** anything else with a readable identity, always with a reason:
     - a pre-Siege-X season on container 8 that unit 79 does not claim;
     - an unknown container version ("container version 9 is not a known layout (known: 8)").
- **`profileFor(identity)`** returns `{ id, support, reason?, season, verified, constants? }`; `constants`
  is set for `full`.
- **`Y11S3`** (frozen) holds the Y11S3 parse constants, grouped:
  - channel ids;
  - property-tree tokens, props, links, classes;
  - weapon hashes and slot hashes;
  - player-tree / loadout fields;
  - entity record classes;
  - pawn layout (IK bones, camera magic, flags, speed marker, pre-camera component);
  - possession bits;
  - device tags;
  - destruction tags and sizes;
  - decal and ping sizes.

  The channel decoder sources belong to their units, so the profile **references their exported constants**
  rather than moving them. The profile and the decoders therefore hold the very same objects, and decoding
  is byte-identical (a test checks `Y11S3.constants.weapons.hashes === WH`, etc.). The moves for the
  coordinator are listed under Integration needs.
- **`ctx.profile`:** `DecodeContext` gets `profile?: ProfileResolution` through `declare module
  '../contracts'` (`contracts.ts` is not mine). Round assembly and the CLI `dump` set it.

### Header validation: `core/container.ts`

- **`readHeader`** throws `UnsupportedReplayError`:
  - for a bad magic: `not a Siege replay: bad magic "RIFF…" (expected "dissect\0")`;
  - for an unknown container version: `container version 9 is not a known layout (known: 8); version
    Y12S2_Patch1, season Y12S2, build 11223344`, with `.version` and `.season` set.

  Version and code are found by a layout-independent scan for `u64 len + "version"` / `"code"`, so they are
  reported even when the KV header has another layout. A short prefix still throws `RangeError`, because
  `openRecHeader` grows its read on it. A header that is cut in the whole file is now a plain Error that
  names the file. The KV reader rejects implausible counts and lengths (> 4096 pairs, > 1 KiB keys,
  > 1 MiB values) as corrupt instead of reading garbage.
- **`inspectHeader(bytes)`** is the non-throwing probe the dispatch uses: magic, container version,
  identity, the KV header when it reads, and the error otherwise. **`openRecProbe(file)`** is its Node
  wrapper.
- **`readContainer`** refuses a layout whose profile is not `full` (`UnsupportedReplayError`;
  `{ anyVersion: true }` opts out). Tools that open a container directly (`PacketStream.open`, the desktop
  parse worker) therefore cannot decode a legacy file as Siege X by accident.

### Truncated and unfinished files: `core/container.ts`

`readContainer` no longer throws past the header. It keeps what the file holds and describes the damage in
`RecContainer.truncated` (`{ size, at, section, frameData: 'none' | 'partial', kind: 'cut' | 'unfinished',
reason }`).

- **Frame table cut:** the frames read so far are kept.
- **Stream / locator tables:**
  - A count above 4096 is `unfinished`.
  - A table that runs past EOF is `cut`.
  - A locator into the tables is `unfinished`; a locator past EOF is `cut`. Bad locators are dropped.
- **Frame-stream descriptor** missing or invalid: `frameData: 'none'`.
- **Frame blob cut:** `decompressBlobPartial` keeps the complete zstd chunks. `parseFrameStream` stops at a
  record that runs past the data (it threw before), so the records before the cut decode normally
  (`frameData: 'partial'`).
- **A complete file reads exactly as before.** The new checks only fire on values that no complete corpus
  file has, as the identical `cli match` output on all 203 complete rounds shows.

### Dispatch: `match/index.ts`, `core/summary.ts`

- **`parseRound`** routes on `profileFor(inspectHeader(bytes))`:
  - `full`: the existing path.
  - `legacy`: `parseLegacyRound(bytes, { file, matchId, roundIndex })` (unit 79's stub on this branch).
  - `unsupported`: **throws `UnsupportedReplayError`** with the version and season. A bad magic also
    throws it. **Chosen over a header-only round:** a single round is opened on purpose, and a clear error
    is the useful answer. The library still lists these matches through `summarizeMatch`.
- **`parseRoundFromStream`** reads the profile and the damage from the stream itself. This covers callers
  that skip `parseRound`, such as the desktop parse worker. It sets:
  - `diagnostics.profile`, `format`, `formatReason`;
  - `diagnostics.truncated`, the container report `ok: false` with the description, and a warning.

  A stream without frame data becomes a header-only round with the frame-table duration. A partial stream
  runs the decoders on the records it has.
- **`parseRoundCached`** goes through `parseRound`: unsupported rounds throw, and damaged rounds are not
  cached (container `ok: false`, as before).
- **`summarizeRound` / `summarizeMatch`:**
  - A KV header the container-8 reader can read: summarized from it, ~1 ms.
  - `legacy` in another layout: summarized from `parseLegacyRound`. If that fails, the round is marked
    `unsupported` with the legacy error.
  - Otherwise: an identity-only summary (version / code, no players), dated from the
    `Match-YYYY-MM-DD_HH-MM-SS` folder name.
  - `MatchSummary` gets `season`, `code` (first round), `format` and `formatReason`.
  - A match normally has one profile. In a mixed match, the summary takes the best supported round's
    profile so the readable rounds stay openable, and the reason names the odd rounds.
- **`parseMatchFolder`:**
  - Throws `UnsupportedReplayError` when every round is unsupported.
  - An unsupported round inside a readable match becomes a header-only round with `diagnostics.format =
    'unsupported'`, so round indices stay aligned with the summary.
  - `ParsedMatch` gets `season`, `code`, `format`, `formatReason` and `truncatedRounds`.
- **Round cache version: not bumped.** The cache layout is unchanged; the new diagnostics fields are
  optional JSON in the existing body. The default parser id already hashes the parser sources, so entries
  written before this change are re-parsed anyway.

### CLI: `cli/versions.ts`, `cli/format.ts`, `cli.ts`

- **`cli versions <dir> [--parse] [--json]`** reports, for each match folder under `<dir>` (or `<dir>`
  itself): version, season, build code(s), profile, support, round count, truncated rounds, time and
  failures.
  - Without `--parse` it reads headers and container tables, and walks the frame blob's chunk headers
    without decompressing (`checkBlobChunks`): 35 matches in about 2.5 s.
  - `--parse` runs `parseRound` on every round and adds failed decoders.
  - It prints no player names.
- **`cli match`** prints a version line (`version Y11S3_Alpha04 · season Y11S3 · build 10048442 · profile
  Y11S3 · format full`) and a `Truncated files: round 2, 5` line. Each damaged round's note reads
  `truncated (locator table; header only)`. The JSON report gets the same fields.
- The CLI prints `unsupported replay: …` instead of a stack trace for an `UnsupportedReplayError`.

### Tests

- **`core/profiles.test.ts`** (16 tests): the support rules, profile constants by reference, header
  validation, and truncation.
  - Truncation is checked by cutting a synthetic file every 7 bytes from the header end to EOF: nothing
    throws, the kept records are whole and in order, and each section and kind is named.
  - Also covered: the corpus-style garbage locator count, a locator past EOF or into the tables, and the
    chunk-chain check.
- **`match/dispatch.test.ts`** (11 tests): `full` / `full`-unverified / `legacy` / `unsupported` routing of
  `parseRound`, `parseRoundCached`, `summarizeMatch`, `parseMatchFolder` and `cli versions`, with unit 79
  mocked. Also mixed matches, unfinished and partial rounds.
- **`cli/cli.test.ts`:** the version line and the truncated-round notes.
- **`core/recFixture.ts`** builds synthetic `.rec` files with the rec-format.md §1 layout. Its zstd frames
  are raw blocks, so no compressor is needed.
- **`channels/destruction/melee.real.test.ts`** (fixed):
  - Each truncated round is checked to assemble with the damage reported (container `ok: false`, no melee
    events without frame data).
  - It is then skipped and listed, in the console and in `melee-corpus.json`.
  - The test asserts that truncated rounds stay under a tenth of the checked rounds.

## Findings

- **R02 and R05 of `Match-2026-11-30_21-40-24-4668` are unfinished, not merely short.**
  - **R02** (696,939 B): the KV header and the **complete** frame table are there (57,619 frames, 182.93 s),
    and so are its 11 stream infos.
  - **R05** (744,376 B): likewise (61,216 frames, 202.68 s; 10 stream infos).
  - In both, the **locator count holds uninitialised memory**: R02 `0x334243B0` = 859,980,720, R05
    `0x62A40060` = 1,654,915,168. Pointer-like `… e1 01 00 00` values follow.
  - After that come a few small static blobs. The file ends with a frame-blob chunk header whose
    `zLen = 0xFFFFFFFF` (R02 `rawLen` 6,503,716, R05 7,301,324), so no frame data was ever written.
  - The game did not finalise these two files. Both are now **header-only rounds**: players, operators,
    scores and the header winner are right; there are no tracks or events. Before, they were "frame stream
    unreadable: read past end".
  - The round duration now comes from the frame table: R02 is 182.93 s (`3:03`), where the header times gave
    184.46 s (`3:04`). R05 shows `3:23` in both.
- **No other file is damaged.** The other 203 rounds have valid tables, and their frame-blob chunk chains
  end exactly at EOF (`cli versions`).
- **Builds** (`cli versions`): 23 matches on 10030685 (2026-11-21 … 11-25) and 12 on 10048442
  (2026-11-26 … 11-30). Every match is `Y11S3_Alpha04` and every round has the match's code; no match mixes
  builds.
- **Baseline vs after**, `R6_REAL=1 bunx vitest run --project rec-parser`:
  - Before: 1 failed / 169 passed. The failure was `melee.real.test.ts`, `RangeError: read past end
    (744372+8 > 744376)`.
  - After: 21 of 21 files pass, 198 passed / 1 skipped. The melee test lists R05 as skipped and unfinished
    (`%TEMP%\r6-e2e\43\melee-corpus.json`, `truncated`). R02 is not checked there, since that test reads
    only the first and last round of each match.
- **`cli match` diff, 35 matches** (`diff-match.txt`, `diff-text.txt`), with timings and the added fields
  ignored:
  - **34 matches are identical.**
  - In `Match-2026-11-30_21-40-24-4668` there are exactly 4 differences, all in the two unfinished rounds:
    R02 duration 184.46 → 182.93 s, R05 202.711 → 202.68 s (frame table instead of header times), and their
    two container notes ("frame stream unreadable: read past end …" → the unfinished-file description).
  - **Scores, per-round kills and per-player K/D/A are identical for all 35.**
  - The text output adds the version line on all 35 (23 × build 10030685, 12 × 10048442), plus the
    "Truncated files" line and the round notes for match 4668.
- **`cli versions --parse`** (every round parsed): no decoder fails on any of the 203 complete rounds. The
  only failures listed are the two unfinished rounds.

## E2E evidence (`%TEMP%\r6-e2e\78\`)

| Path                                                       | What                                                                           |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `base-vitest.txt` / `after-vitest.txt`                     | `R6_REAL=1 bunx vitest run --project rec-parser` before / after                |
| `base\<match>.txt`, `.json` / `after\<match>.txt`, `.json` | `cli match` (text and `--json`) for all 35 folders, before / after             |
| `diff-match.ts`, `diff-match.txt`, `diff-text.txt`         | JSON and text comparison (timings and added fields ignored)                    |
| `diff-added-fields.json`                                   | season / code / format / profile / truncated rounds per match after the change |
| `versions.txt`, `versions.json`                            | `cli versions MatchReplay` (headers + container tables)                        |
| `versions-parse.txt`, `versions-parse.json`                | `cli versions MatchReplay --parse` (every round parsed)                        |
| `gate-test.txt`, `after-vitest-prereview.txt`              | `R6_WORKER=1 bun run test`; real run before the review fixes                   |
| `run-match.sh`, `run-after.sh`                             | the scripts that produced the above                                            |

## Contract changes (additive)

- **`packages/shared/src/contracts/replay.ts`:**
  - New `RoundTruncation` (`size`, `at`, `section`, `frameData`, `reason`, `kind?`).
  - New `RoundDiagnostics` (`warnings`, `decoders`, plus optional `profile`, `format`, `formatReason`,
    `truncated`).
  - `RoundData.diagnostics` is typed `RoundDiagnostics`: the same two required fields, plus the optional
    ones. It imports `type ReplayFormatSupport` from `./depot`.
- **`packages/rec-parser/src/contracts.ts`** is untouched. `DecodeContext.profile?` is added by module
  augmentation in `core/profiles.ts`.
- **`packages/rec-parser/src/core/version.ts`** (coordinator, reported) is untouched.
- **New rec-parser exports:**
  - from `core/profiles` / `formatSupport`: `profileFor`, `formatSupport`, `identityFromKV`,
    `unsupportedError`, `Y11S3`, `PROFILES`, `KNOWN_CONTAINER_VERSIONS`, `FULL_SINCE`, `SIEGE_X_SINCE`,
    `VERIFIED_CODES`, and the types;
  - from `core/container`: `inspectHeader`, `openRecProbe`, `hasRecMagic`, `decompressBlobPartial`,
    `describeDamage`, `seasonOf`, `ReadContainerOptions`, `HeaderProbe`, `ContainerDamage`, and
    `RecContainer.truncated` / `FrameStream.truncated`;
  - from `core/summary`: `summarizeParsed`, `matchProfile`, `startTimeFromMatchFolder`;
  - `ParsedMatch.season/code/format/formatReason/truncatedRounds` (optional).
- **Behaviour changes on existing signatures:**
  - `readHeader` / `readContainer` / `PacketStream.open` throw `UnsupportedReplayError` (an `Error`) for a
    bad magic, an unknown container version, or a non-`full` profile.
  - `readContainer` salvages truncated files instead of throwing `RangeError`.
  - `summarizeMatch` returns the new fields.

## Integration needs

- **Coordinator: let the channel decoders read their constants through `ctx.profile.constants`.** It is
  not done here: the decoder sources are other units' files, and the task said not to edit them. The
  profile references these exports, by module:

  | Module                                      | Exports (and private constants to export first)                                                                                |
  | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
  | `channels/properties/hashes.ts`             | `PROP`, `LINK`, `CLASS`                                                                                                        |
  | `channels/weapons/hashes.ts`                | `WH`, `SLOT_BY_HASH`                                                                                                           |
  | `channels/loadout/{index,playerTree}.ts`    | `PT`, `SLOT_FIELDS`, `PAWN_WEAPON_COMPS`                                                                                       |
  | `channels/entities/pawnPayload.ts`          | `BONE`, `CAM`, `CAM_MAGIC`, `SPEED_MARKER`, `PRE_CAM_COMPONENT`; private `PRE_CAM_LENGTH` (62), `FOOT_ENTRY` (40), `CAM_KNOWN` |
  | `channels/entities/calibrate.ts`            | private `KILLFEED_HASH`, `H_KILLER`, `H_VICTIM`, `H_HEADSHOT`                                                                  |
  | `channels/devices/{classify,entityScan}.ts` | `TAG`, `ENT_UPDATE`, `ENT_SPAWN`, `ENT_SPAWN_MAP`, `ENT_DESPAWN`                                                               |
  | `channels/destruction/parse.ts`             | `TAG_DESTRUCTIBLE`, `TAG_DEPLOYABLE`, `COMP_TRANSFORM`, `DESTROYED`, `HIT_HEAD`, `ENTRY_SIZE`, `MAX_*`                         |
  | `channels/possession/parse.ts`              | `POSS`; private `NO_PAYLOAD`, `KNOWN_BITS`                                                                                     |
  | `channels/misc/index.ts`                    | `DECAL_SIZE`, `PING_SIZE`, `DECAL_KIND_IMPACT`, `DECAL_BLOOD`                                                                  |

  Many helpers take no context (`parseSpawnPayload`, `parsePossessionRecord`, `parseCameraBlock`…), so the
  move means threading the constants through them. I suggest doing it when a second full profile exists.
  Until then `Y11S3.constants` is the single place that names them.
- **Unit 79 (legacy):**
  - `isLegacyFormat` receives `{ version, code, containerVersion }`. `containerVersion` is the `u32` after
    the magic, which may be meaningless for an older prefix. `version` / `code` come from the KV header
    when it reads, otherwise from a layout-independent scan.
  - The legacy check comes before the Siege-X-unverified rule, so claim Y10S1–Y11S2 there if the Y11S2
    overhaul makes them yours.
  - `parseLegacyRound`'s result gets `diagnostics.profile/format/formatReason` filled when you leave them
    unset.
  - `formatSupport.ts` imports `../legacy`. Keep the legacy module from using `core/container` exports at
    module top level: that would be an import cycle.
  - Coded against the stub: `isLegacyFormat` → false, `parseLegacyRound` throws.
- **Unit 76 (library) and unit 81 (library UI):**
  - Use `MatchSummary.format/formatReason/season/code` from `summarizeMatch`.
  - `parseRound` / `parseMatchFolder` throw `UnsupportedReplayError` (`.format = 'unsupported'`, `.version`,
    `.season`) for unreadable formats.
  - `RoundData.diagnostics.truncated` marks a damaged round (`frameData: 'none'` = header only).
- **Unit 77 (`apps/desktop/src/main/workers/parseProgress.ts`):**
  - Dispatch works unchanged there. `readContainer` throws for legacy and unsupported files, so the worker
    falls back to `parseRound`. `parseRoundFromStream` handles truncation itself.
  - For an unfinished round with no frame data, the decoders are skipped (header-only), so the decode and
    assemble progress steps are not reported. This is the same as before, when `readContainer` threw and
    the worker called `parseRound`. Optionally report the end when `ps.container.truncated?.frameData ===
    'none'`.
- **Coordinator, `docs/research/rec-format.md` §1:** add the unfinished-file layout from Findings
  (uninitialised locator count; chunk header `zLen = 0xFFFFFFFF`).
- **Coordinator, lint:** `ownership.json` at `phase5` is not Biome-formatted, so `bun run lint` reports one
  format error there. `bun run format` rewrites it; I restored it, since it is frozen. My packages lint
  clean.

## Dependencies needed

None.

## Known gaps

- **Only the Y11S3 layout is verified.** Newer seasons and Y10S1–Y11S2 are tried with it and marked
  unverified. Whether Y11S2 (the fork's "format overhaul") really shares it is unit 79's to settle.
- **The decoders do not read `ctx.profile.constants` yet** (see Integration needs).
- **An unfinished file's static blobs are not used.** R02/R05 hold a few small static blobs after the
  garbage locator table, but without locators their streams cannot be identified safely. They carry no
  frame data either way.
- **A file with the magic but no readable KV header on container 8** still throws (a plain Error with the
  file name). `summarizeMatch` fails for that match, as before.
- **The legacy routing is tested against a mocked unit 79 only.** (Since then `MatchReplay/` has Y9S3, Y10S4
  and Y11S1 replays; they decode with full layouts, see [unit 137](137-y9s3-full.md) and
  [rec-y10s4.md](../research/rec-y10s4.md).)
