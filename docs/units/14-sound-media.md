# Unit 14: Sound media index and r6snd://

## What I built

### `@r6/forge`: `packages/forge/src/sound/media/`

- **`buildMediaIndex(forge, opts?)`** indexes every sound forge in the install (27 soundbank and 23 soundmedia forges). The newest forge wins, ordered by file mtime and then by name.
  - **Soundbank forges.** Banks are class `0x82688E42`; the index skims BKHD, DIDX/DATA, STID and the HIRC Sound/MusicTrack source fields. In-memory media are class `0x427411A3` (RIFF WEM or PLUG). Only the first data chunks of each asset are decompressed (`readAssetHead`); bank assets are read in full.
  - **Soundmedia forges.** Raw RIFFs are hopped on 4 KiB pages (`scanSoundMedia`). This reads 246 MB of headers instead of 2.65 GB.
  - **Linking.** Streamed and prefetch HIRC sources resolve to RIFFs through `cacheID == hash32`.
- **Entries.** `media` holds one entry per id:
  - A prefetch/stream `sourceID` maps to its complete soundmedia RIFF, not to the in-memory prefetch head.
  - A soundmedia RIFF that no bank references keeps `id = hash32`.
  - A truncated prefetch head with no complete copy is left out.
- **Addressing.**
  - `resourceUid !== '0'` means bytes `[offset, offset + length)` of that resource's payload in `forge`. In-memory media use `offset = 16`.
  - `resourceUid === '0'` means a raw file range of the soundmedia forge `forge`.
- **Persistent cache.** Pass `opts.cachePath`. The file extension picks the format:
  - `*.json` is the index as JSON. The app uses `<cacheDir>/sound/media-index.json`, the same file and format the sound job (`core/jobs.ts`) writes with `JSON.stringify(await buildMediaIndex(forge))`, so either writer's file is reused by the other. About 24 MB; it loads in about 60 ms (Bun).
  - Any other extension is "R6MI" v1 with 48-byte records, about 5 MB. The CLI uses this format.
  - The cache is keyed by every sound forge's name, size and mtime, plus `MEDIA_INDEX_REVISION`. A missing, stub, truncated or foreign file is rebuilt and replaced. Writes are atomic (temp file + rename).
  - Other options: `force`, `onProgress` and `signal`. Indexes built here also carry `key`, `extra` counters and `timings`.
- **`readMediaBytes(forge, entry)`** reads from the entry's own forge. Other exports: `mediaLookup`, `soundForges`, and `SOUNDBANK_FORGE_RE` / `SOUNDMEDIA_FORGE_RE`.
- **Header parsers.**
  - `riff.ts` reads codec kind, channels, rate, samples, size and `hash32` from WEM files, and the PLUG variants.
  - `bank.ts` (`skimBank`) reads BKHD, sources, STID names, event ids and DIDX media. It is not a HIRC model; that is unit 16.
- **CLI.** `bun run --cwd packages/forge cli sound-index [--out dir] [--force] [--sample n]` prints the counts against sound.md §7 and writes `summary.json` and `media-index.bin`. It exits 0 only when every target is met.

### Desktop main: `apps/desktop/src/main/sound/`

- **`handler.ts`** (the r6snd:// handler):
  - `media/<id>.ogg` and `media/<id>.wav`: playable audio. The Content-Type gives the real format, and the extension does not matter.
  - `plug/<id>.json`: `PlugInfo`.
  - Mock ids (`mockMediaWav` / `mockPlugInfo`, ≥ 900000) are served in every mode.
  - Converted bytes live in a byte LRU (64 / 128 / 256 MiB by system RAM, `budget.ts`, unit 95), and Range requests (206) are answered from it with `bytesResponse`. Concurrent requests share one conversion. A PLUG conversion also fills the `plug/<id>.json` cache.
  - Below the LRU, conversions persist on disk in `<cacheDir>/sound/decoded/<install fingerprint>-d<decoder version>/` (`diskCache.ts`, 768 MiB cap, LRU eviction; see [unit 95](95-audio-warm.md)). A later app start serves them without the sound worker.
  - Status codes: 404 for an unknown id or path, 503 (`Retry-After: 5`) when the backend is not available (no install, no Oodle).
- **`media.worker.ts` + `backend.ts`.** The sound worker (`?nodeWorker`) keeps koffi/Oodle off the main thread.
  - It opens its own `Forge` with a payload LRU of 48 MiB (≤ 8 GB RAM) or 96 MiB.
  - It loads or builds `<cacheDir>/sound/media-index.json`.
  - Paths come from `paths.ts` (`resolveSoundOptions`), read per call:
    - When unit 19's `assetService` is registered: its `cacheDir()`, `indexPath()` and `resolveOodle()` (the validated DLL).
    - The `assetService` lookup is optional (`ctx.use` is wrapped in try/catch and each member is probed). A missing, throwing or rejecting member falls back to `ctx.paths.cacheDir()`, `<cacheDir>/index/forge-index.bin` and `settings.assets.oodlePath`.
    - `R6_FORGE_INDEX` is used directly while the service's seeded copy does not exist yet.
  - Every call carries its options. When they change, the worker recreates the backend and closes the old one after its in-flight calls finish.
  - Conversion goes through unit 15's `wemToPlayable` / `plugToPlayable`.
  - `fallback.ts` covers PCM only, used when those return undefined or throw:
    - Wwise PCM 0xFFFE is rewritten to a canonical WAV, using WAVE_FORMAT_EXTENSIBLE with the Wwise channel mask when there are more than 2 channels.
    - A gunfire PLUG becomes a WAV plus its slice table.
- **`sound:catalog`** (`catalog.ts`) pages and filters banks, events and media.
  - Search tokens are ANDed over name, bank name, category, tags, decimal id and `0x` hex id. `bankId` filters the results, and `limit` is capped at 1000.
  - Real mode: banks come from the index (with leaf counts), and media items carry `[kind, source]` tags and a `previewUrl`. Events come from unit 16's `parseBank`; leaf count, duration and preview come from `resolveEvent`, after every bank is parsed and cached. Names come from `loadNames` on `<cacheDir>/sound/wwnames.txt` when that file exists.
  - Mock mode: one `MOCK` bank, the mock soundmap recipes as events (with categories) and the synthetic media.
- **`sound:saveTags`** (`tags.ts`) persists to `<userData>/sound-tags.json` as `{version: 1, tags: {"event|media|bank:<id>": {category?, weaponKey?, note?}}}`. `null` deletes a key. Keys are validated and the whole patch is rejected atomically. Catalog items show the overrides as `category` and the `weapon:<key>` / note tags.
- **`index.ts`** wires the handler, the IPC, the per-call backend options from `paths.ts`, a memoised game-dir resolver (settings first, then `install.detect()` with a 30 s back-off), a warm-up 3 s after boot when a forge index exists, and worker shutdown on `before-quit`.

## Key findings and numbers (real install; sound.md §7 targets)

| Metric                                           | Result                                                                                         | Target                    |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------- | ------------------------- |
| Unique banks (id, language)                      | **654** (from 826 bank assets; 635 sfx, 191 English(US))                                       | 654                       |
| Unique in-memory media                           | **55,501** (from 56,399 assets)                                                                | 55,501                    |
| Soundmedia RIFFs                                 | **47,847** (45,195 unique hashes; 0 PLUG, 0 rejected)                                          | 47,847                    |
| Streamed + prefetch sources resolved via cacheID | **47,128 / 47,128 (100 %)**: stream 43,963/43,963, prefetch 3,165/3,165 (334 from MusicTracks) | 100 %                     |
| In-memory sources resolved                       | 53,016 / 53,506 (**99.08 %**)                                                                  | ≥ 99 % (research: 99.1 %) |
| Cold build / warm load                           | **2.7 s** / **17–22 ms** (warm OS file cache)                                                  | < 10 s / < 1 s            |
| Entries                                          | 100,885: Vorbis 98,494, PCM 1,876, PLUG 515                                                    | —                         |

- **Streamed counts.** Research reports 43,988 stream and 2,836 prefetch. My totals are unique sourceIDs over the 654 newest banks and include MusicTrack (0x0B) sources. Resolution is 100 % either way.
- **MusicTrack v154 layout** (measured on all 2,420 tracks): `u32 numSources` comes right after the id, followed by contiguous 18-byte AkBankSourceData records, then a `u8` and the playlist. Its playlist items repeat each sourceID and cacheID.
- **PLUG variants** (515):
  - `gunfire`: data tag `0x207`, 116 mono NPC and 116 3-channel Player. `sliceCount` is at data+56 and the slices at data+60. PCM starts at `dataLen − samples·channels·2`. Slice type 0 also occurs as a first slice and is mapped to `shot`.
  - `placeholder`: 232 blobs holding an embedded empty 8-bit RIFF.
  - `other`: 51 blobs with tag `0x20400`, which hold plugin parameter data rather than PCM.
- **AK-12 NPC PLUG `0x2B14F8DF`.** 189,067 samples at 48 kHz mono, 28 shot slices plus 1 tail (unit 15 target confirmed).
- **Prefetch heads.** 1,853 in-memory blobs are prefetch heads (blob shorter than the RIFF size). All but 7 have a complete soundmedia copy; those 7 are left out.
- **Soundmedia scan.** Reading only RIFF headers takes 0.26 s for the 23 forges.

## E2E evidence

- **CLI.** `bun run --cwd packages/forge cli sound-index --out %TEMP%\r6-e2e\14` printed:
  - banks 654 ok, in-memory 55501 ok, RIFF 47847 ok, streamed 47128/47128 (100.00 %)
  - cold 2748 ms, warm 17 ms
  - Artefacts: `%TEMP%\r6-e2e\14\summary.json` and `%TEMP%\r6-e2e\14\media-index.bin`
- **Playwright.** `bun run --cwd apps/desktop e2e 14-sound-media.spec.ts` (`apps/desktop/e2e/14-sound-media.spec.ts`) passed both tests:
  - **Mock** (`launchApp({ mock: true })`):
    - `r6snd://media/{900001,900004,900012,900100}.wav` decode in Chromium with `decodeAudioInRenderer` (duration > 0, rms > 0, no NaN).
    - Range `bytes=0-99` returns 206 with the right `Content-Range`, and `plug/900100.json` returns its slices.
    - `sound:catalog` works for media and events (search "footstep"), and a `sound:saveTags` round-trip shows up in a search.
    - No console errors before the 404 checks; then 404 for `media/123456.wav`, `media/not-an-id.wav` and `plug/900001.json`.
  - **Real** (`R6_REAL=1`, `launchApp({ mock: false })`): real PCM WEM (mono 811335, 3-channel 1738441) and the AK-12 PLUG `0x2B14F8DF` decode in Chromium through the sound worker. The PLUG JSON has 189,067 samples and 28 shots, the banks catalog totals 654, and an unknown id returns 404.
- **Vitest** (`R6_REAL=1`): `packages/forge/src/sound/media/media.real.test.ts` checks the counts, warm load < 1 s, header and size of real bytes per kind/source, and the AK-12 entry. `apps/desktop/src/main/sound/backend.real.test.ts` checks the handler serving real PCM and PLUG as WAV with Range, and real catalog paging (654 banks, 515 PLUG).
- Synthetic tests cover:
  - a fake install (two soundbank forges, two soundmedia forges, gaps and junk pages, prefetch heads);
  - binary and JSON cache round-trip and invalidation, including a file in the sound job's format and stub or truncated files;
  - the handler (LRU, in-flight sharing, 503/404), the fallbacks, catalog and tags;
  - the `assetService` path adapter: absent, real-shaped class, throwing and rejecting members, and the dev-index seeding window.

## Contract changes

None. `MediaIndex` and `MediaIndexEntry` are used as declared. Extra data (bank `language`/`version`/`objects`, and `key`/`extra`/`timings` on the index) travels as structurally compatible extra fields, typed locally (`MediaIndexBank`, `MediaIndexWithMeta`). `buildMediaIndex` gained an optional second parameter, which keeps it compatible with existing callers.

## Integration needs

- **Coordinator, `packages/forge/src/core/jobs.ts`.** No change is needed.
  - The 'sound' job already rebuilds the media index (about 3 s) on every run and rewrites `sound/media-index.json` and `sound/soundmap.json`.
  - The sound worker reads that JSON file as its cache, and writes the same format when it has to rebuild.
  - Optional: `buildMediaIndex(ctx.forge, { cachePath: path.join(ctx.cacheDir, 'sound', 'media-index.json'), force: true })` gives the same rewrite-every-run result, written atomically, so a concurrent reader never sees a half-written file. Today a reader that does treats it as invalid and rebuilds.
- **Coordinator, `packages/forge/src/index.ts`.** Optionally also export `mediaLookup`, `BuildMediaIndexOptions` and `MediaIndexWithMeta` from `./sound/media`. Main currently re-derives the id/hash maps because it cannot import them.
- **Unit 15.**
  - `wemToPlayable` must handle Vorbis (`.ogg`) and PCM 0xFFFE.
  - `plugToPlayable` must handle the gunfire PLUG. The two other PLUG variants (`placeholder`, `other`) can return undefined, and they then get a 404.
  - Until this merges, real Vorbis returns 404 and PCM/PLUG use my fallbacks.
- **Unit 16.** `parseBank(blob)` receives the BKHD-first blob, which is resource payload `[16, 16 + size)`. `WwiseBank.events` feeds the catalog, and `resolveEvent(allBanks, id)` fills leaf count, duration and preview. Please download wwnames to `<cacheDir>/sound/wwnames.txt`; the catalog reads it with `loadNames`.
- **Unit 17.** The Sound Lab can page `sound:catalog` with `{kind, bankId?, search?, offset, limit}` and save overrides with `sound:saveTags`. User overrides are in `<userData>/sound-tags.json` if the SoundMap should honour them. Items carry `previewUrl` (`r6snd://media/<id>.ogg|wav`).
- **Unit 19 (`assetService`), not in this worktree.** `apps/desktop/src/main/sound/paths.ts` looks it up with an untyped, optional `ctx.use('assetService')`. It reads only `cacheDir(): string`, `indexPath(): string` and `resolveOodle(): Promise<{ ok, path? }>`, called as methods, matching `AssetService` in commit `00d7240`.
  - After the merge nothing needs to change; the cast becomes redundant once unit 19's `MainServices` augmentation is present.
  - The game dir still comes from `settings.core.gameDir`, then `install.detect()`. That is the same source as the service's `detectGameDir`, because `canExtract()` also requires Oodle.
  - The sound worker calls `openForge` with the default `refresh`, so it can still build or refresh `<cache>/index/forge-index.bin` itself when the first real r6snd request arrives before the index job has run.
  - A coordinator follow-up could gate sound on `assetService.indexInfo().state === 'fresh'`, and recreate the sound backend after an index rebuild. Today it is recreated only when the paths change.
- **Unit 29.** Request `.ogg` for `vorbis` and `.wav` for `pcm` and `plug`, and trust the Content-Type. Treat 503 as "retry later" and 404 as "skip this voice".

## Dependencies needed

None.

## Known gaps

- Events in the real-mode catalog stay empty until unit 16 lands, because `parseBank` is still a stub.
- Real Vorbis returns 404 until unit 15 lands.
- 490 in-memory sources (0.92 %) do not resolve, consistent with research's 99.1 %. 7 prefetch heads have no stream copy and are left out of `media`.
- 136 soundmedia RIFFs that no bank references are indexed under `id = hash32` so the Sound Lab can list them.
- The sound worker loads the media index once per backend. If the sound job rewrites `media-index.json` while the app is running, the worker keeps its in-memory copy. The content is identical unless the sound forges changed, and a forge change alters the cache key, so the next backend rebuilds.
- `bun run lint` fails on the scaffold's own `docs/units/BRIEF.md` formatting. That error is already present at the base (coordinator-owned); my files are lint-clean.
- A stray `npx biome` early on downloaded and ran an unrelated npm package named "biome" (deprecated, not the formatter). It changed nothing in the repo. All formatting then used `./node_modules/.bin/biome.exe`.

## Follow-up: prefetch heads resolve to the full file (integration item 5a)

Open item: "1,878 in-memory media are only the prefetch part of a streamed sound; look up the full file by `hash32` (unit 15)."

- **What changed in `buildMediaIndex`** (`MEDIA_INDEX_REVISION` 2 → 3, so old caches rebuild):
  - **Size check.** When a streamed or prefetch source links to a soundmedia RIFF by `cacheID == hash32` and an in-memory prefetch head exists for its `sourceID`, the RIFF's declared size is compared with the head's declared RIFF size. New `extra` counters: `prefetchLinked` (sizes agree), `prefetchSizeMismatch`, and `prefetchHashMismatch` (the head's own `hash32` differs from the source's `cacheID`, so no size comparison is made). On a mismatch the bank's `cacheID` still wins, because the RIFF is a complete, self-consistent file on its own (no case occurs on real data).
  - **Heads that no bank links** now resolve by their own `hash32` to a soundmedia RIFF, but only when its declared size equals the head's (`extra.prefetchHeadsByHash`). They get `source: 'prefetch'`, `resourceUid: '0'`. A head that a bank source does link never takes this path; its source's `cacheID` decides. A head that ends up with no entry is still left out (`prefetchHeadsUnresolved`, counted after all linking, so 404).
  - **`memByHash`** (the complete in-memory copy by hash, used as a fallback) now prefers a complete copy over a newer prefetch head with the same hash. This changes nothing on real data.
  - **`opts.onPrefetchHead(head, entry)`** reports every head (`PrefetchHead`: id, hash32, declared size, blob offset and bytes present, forge, resource uid) with the entry its id resolved to. Passing it forces a cold build; the rebuilt index is still saved to `cachePath`. The real test uses it.
  - The CLI prints `prefetch heads N: linked by cacheID … (size mismatch …, hash mismatch …), by own hash32 …, unresolved …`. A mismatch does not change its exit code, because the index is still playable; the real test asserts 0.
- **Real numbers** (`cli sound-index --force`):

| Metric                                                          | Count                                                                                                              |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Prefetch heads (unique ids; unit 15's 1,878 counts every asset) | **1,853**                                                                                                          |
| Linked by bank `cacheID` to a same-size RIFF                    | **1,846** (all are `prefetch` sources; head `hash32 == cacheID` and HIRC `inMemSize == blob length` for every one) |
| Size mismatches                                                 | **0**                                                                                                              |
| Resolved by their own `hash32` (no bank links them)             | **7**                                                                                                              |
| Unresolved (still 404)                                          | **0**                                                                                                              |
| Entries                                                         | 100,892 (was 100,885): Vorbis 98,499, PCM 1,878, PLUG 515                                                          |

- **The 7 heads that were "unresolved".** The original note above ("7 prefetch heads have no stream copy") was wrong. All 7 have a soundmedia RIFF with the same `hash32` and declared size (5 Vorbis, 2 PCM, in the `playgo`, `playgo_000000005` and `mtx` forges). They were left out because no source in the 654 newest banks references their `sourceID`s; they are most likely leftovers of older bank versions. Six of the RIFFs are also indexed under `id = hash32` as unreferenced; one is reached through another source's `cacheID`. Both ids stay, so the Sound Lab ids do not change. No event can schedule these 7 ids, so the change only stops a direct `r6snd://media/<id>` request from returning 404.
- **1,319 prefetch sources** (3,165 − 1,846) have no separate in-memory head resource and link straight to their RIFF.
- **Real test** (`media.real.test.ts`): asserts the counts above. It checks that every `source === 'prefetch'` entry has `resourceUid === '0'`, and that every head resolves to a `prefetch` entry whose `length` equals the head's declared RIFF size and whose `hash32` equals the head's. For every 10th head (186), the head blob is byte-for-byte the first bytes of the RIFF.
- **Synthetic test** (`media.test.ts`): a head linked to a same-size RIFF (`prefetchLinked`), a head whose RIFF has another size (`prefetchSizeMismatch`, and the RIFF still wins), a head that no bank links resolved by `hash32`, a head with no full copy (unresolved), and the `onPrefetchHead` callback.
