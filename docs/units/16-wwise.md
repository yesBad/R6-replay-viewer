# Unit 16 — Wwise model (`wwise`)

Branch `worktree-agent-abc4d8a770c1d621a`. Owned code: `packages/forge/src/sound/wwise/**`, e2e spec
`apps/desktop/e2e/16-wwise.spec.ts`.

## What was built

| File                        | Purpose                                                                                                                                                                                                                                                                                                                                                                    |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reader.ts`                 | `BinReader` (bounded LE reads, Wwise 7-bit varint, `list(n, minItemBytes)` allocation guard, `HircRangeError`), `BinWriter` (for synthetic banks)                                                                                                                                                                                                                          |
| `hirc.ts`                   | HIRC v154 object parsers for every type the install uses (Sound, Action, Event, RanSeq, Switch, ActorMixer, Bus, Layer, MusicSegment/Track/Switch/RanSeq, Attenuation, FxShareSet/FxCustom, AuxBus, LFO/Envelope/TimeMod), the shared NodeBase blocks, `PROP`/`PLUGIN`/`ACTION` tables, `parseHircObject(…, strict)` with an exact per-object size check (`HircSizeError`) |
| `bank.ts`                   | `parseBank` (BKHD, HIRC index, STID names, DIDX/DATA media ranges; accepts the blob starting at `BKHD` or the whole forge payload), `parseBankOrThrow`, `getObject` (lazy, cached; strict and lenient parses kept apart), `checkBank`                                                                                                                                      |
| `banks.ts`                  | `scanBankRefs` (class 0x82688E42 in the soundbank forges, newest forge per (id, language)), `readBank`, `loadBanks` (uses unit 14's `MediaIndex.banks` when present; the sfx bank wins)                                                                                                                                                                                    |
| `resolve.ts`                | `resolveEvent` / `resolveEventTree` / `eventVariants`: event → actions (Play, PlayAndContinue, PlayEvent; Stop and others listed, not walked) → containers → `WwiseVoice[]`                                                                                                                                                                                                |
| `names.ts`, `namesCache.ts` | `loadNames` (FNV-1 of wwnames lines, explicit `id name` lines, plus bank-embedded names), `bankNames` (STID and the gunfire plugin's wav names), `ensureWwnames(cacheDir)` (first-run download to `<cacheDir>/sound/wwnames.txt`, atomic write, never throws), `loadCachedNames`                                                                                           |
| `types.ts`                  | `WwiseAttenuation` and an additive augmentation of `WwiseVoice` (see Contract changes)                                                                                                                                                                                                                                                                                     |
| `synth.ts`                  | `BankBuilder`: writes synthetic v154 banks for each object type (tests only, no game data)                                                                                                                                                                                                                                                                                 |
| `cli.ts`                    | `cli wwise --sweep` · `wwise <bank> [--events [--export-pcm]] [--event <id>] [--limit n]` · `wwise --resolve <event>` · `wwise --fetch-names`; options `--names <file>`, `--scan`                                                                                                                                                                                          |

How resolution works:

- **RanSeq:** each playlist child is one alternative. Mode 0 is random and 1 is sequence; this was measured and is the opposite of what one would assume.
- **Switch:** the selected package comes from `opts.switches[group]`, otherwise the container's default. If that package is empty, the first non-empty package is used (`switchFallback`).
- **Layer, ActorMixer and MusicSegment:** every child plays.
- **MusicRanSeq:** the playlist's segments. **MusicSwitch:** all its children.
- **Leaf props:** Volume + MakeUpGain, Pitch, LPF, HPF and InitialDelay are summed along the parent chain, across banks. Ranged volume and pitch are summed too. The action delay is added.
- **Loop:** comes from the leaf's Loop prop, or from a parent RanSeq that is continuous with an infinite loop count.
- **Attenuation:** taken from the first node that overrides positioning, or from the root.
- **Source plugins:** a plugin-type Sound (Ubisoft gunfire `0x03200802`) expands to one voice per media ref of its FxCustom (id == the Sound's sourceID). That FxCustom also gives `pluginName`, the wav name.
- **`weight`:** the probability that one trigger reaches the voice. Each random parent contributes child weight / sum of sibling weights, and each sequence parent contributes 1/n.

## Key findings and numbers

The strict sweep (`cli wwise --sweep`, about 2.8 s warm) finds 654 unique (id, language) banks and 395,349 HIRC objects, with **0 size mismatches**. Only the 4 AudioDevice objects are skipped by size. Malformed containers: 0.

| type            |   count | type                              |        count |
| --------------- | ------: | --------------------------------- | -----------: |
| 02 Sound        | 188,753 | 0B MusicTrack                     |          610 |
| 03 Action       |  76,492 | 0C MusicSwitch                    |          149 |
| 04 Event        |  75,428 | 0D MusicRanSeq                    |          297 |
| 05 RanSeqCntr   |  15,994 | 0E Attenuation                    |        7,706 |
| 06 SwitchCntr   |   1,196 | 10 FxShareSet                     |          407 |
| 07 ActorMixer   |  22,724 | 11 FxCustom                       |          953 |
| 08 Bus          |     119 | 12 AuxBus                         |          158 |
| 09 LayerCntr    |   3,720 | 13 Lfo / 14 Envelope / 16 TimeMod | 16 / 12 / 30 |
| 0A MusicSegment |     581 | 15 AudioDevice                    |  4 (skipped) |

- **Chunk sets:** `BKHD,HIRC` ×648 · `BKHD,HIRC,STID` ×2 · `BKHD,INIT,STMG,HIRC,ENVS,PLAT` ×1 (Init) · `BKHD` only ×3.
- **Event ids are not unique across banks.** There are 74,666 distinct ids, and 190 of them occur in more than one bank; reload parts 0x71175D30… appear in 25 weapon banks. Every copy resolves to the same media, but callers should pass `bankId`.
- **v154 layout facts** (all verified empirically by the exact size check):
  - Sound states carry inline props: `u32 stateId, u16 n, n×u16, n×f32`.
  - SwitchCntr node params are 13 B.
  - BypassFX (0x1A) actions have no parameters.
  - Attenuation has 19 curve slots.
  - MusicTrack has a new `u8` after its sources.
  - MusicSegment marker names are C strings.
  - Bus has the full layout: ducks, FX, metadata, RTPC, states.
- **PROP ids, measured for v154:**
  - Volume 0x00, Pitch 0x01, LPF 0x02, HPF 0x03, MakeUpGain 0x05.
  - InitialDelay 0x22 (s), DelayTime 0x3A (ms), TransitionTime 0x3B (ms), Probability 0x3C, Loop 0x4A.
  - AttenuationID 0x4B: all 4,000 sampled values matched Attenuation objects.
- **Attenuation curves:** dB-scaled volume curves store y ∈ [−1, 0] as gain − 1, and 7,680 of 7,706 end at −1. They are converted to dB with a −96 clamp.
- **Weapon resolutions** (from `bank-<id>.json`):
  - **AK-12** (`BNK_S_W_Assault_AK12`, 712306394): 14 events, all with media, 4 with gunfire PLUG media.
    - 172843064 → layer of [random of 2 in-memory PCM (712960328, 412958233), PLUG `AS_W_Player_Shot_Assault_AK12_Sil.C.wav` with 3 media].
    - 390526582 → NPC `_Sil` PLUG media 701560984, −6 dB, attenuation 50 m.
  - **R4-C** (`BNK_S_W_Assault_RemingtonR4`, 1500726160): 475360356 → PLUG `S_W_NPC_Shot_Assault_RemingtonR4.L.wav`, media 618651836, +3 dB, attenuation 80 m.
  - **MK14 EBR** (`BNK_S_W_Marksmen_MK14EBR`, 3097984296): no PLUG. 1435410061 → random of 4 PCM, −8 dB, 30 ms delay. 1558559155 → random of 4 PCM, −6 dB, 50 m.
- **Named events:**
  - `Play_S_G_Grenade_Frag_Explo` → 7 voices: 3 in-memory, plus 4 streamed with a 500 ms delay.
  - `Play_S_G_GDrone_Engine` → 11 looping Vorbis voices.
  - `Play_S_Menu_MP_CountdownBeep` → 1 Vorbis voice.
- **wwnames:** 81,564 lines. 76,357 are `# <id>` placeholders, and 2,755 names load.
- **Wwise in-memory PCM is not playable as-is.** It uses `fmt ` tag 0xFFFE with cbSize 6 and no SubFormat GUID, and Chromium's `decodeAudioData` rejects it ("Unable to decode audio data"). Rewritten as tag 1, all 24 sampled files decode (see e2e).

## E2E evidence

All files are under `%TEMP%\r6-e2e\16\`:

- `sweep.json` and `sweep.log`: the per-type table, chunk sets and duplicate-event stats.
- `bank-712306394.json`, `bank-1500726160.json`, `bank-3097984296.json`, plus `events-*.log`: every event of the three weapon banks resolved to voices.
- `media\<id>.wav`: 24 in-memory PCM media of those voices, exported with `--export-pcm`. These are game audio, kept in temp and never committed.
- `decode.json`: the Playwright spec `apps/desktop/e2e/16-wwise.spec.ts` passed (`bun run --cwd apps/desktop e2e 16-wwise.spec.ts`). All 24 files decode in Chromium: 8 mono and 16 three-channel, 48 kHz, 0.23–2.05 s, rms 0.048–0.170, no NaN.
- `sound\wwnames.txt`: the downloaded list, in the same layout as the app cache.

Tests:

- `R6_WORKER=1 bun run test` → 72 passed, 8 skipped (repo).
- `R6_REAL=1 vitest run packages/forge/src/sound/wwise` → 42 passed. That includes the 654-bank 0-mismatch sweep, the AK-12 PLUG resolution, the three weapon banks and the named events.
- `bun run typecheck`: ok. `bun run check-owned 16`: ok.
- `bun run lint`: my files are clean. The one error is the formatting of `docs/units/BRIEF.md`, a coordinator file that was already like this before my work.

A code review was run (`code-review` skill, high) and all 10 findings were fixed:

- The object cache mixed strict and lenient parses.
- An option's value could be taken as the bank argument.
- Variants treated switch packages as alternatives.
- `parseBank` threw instead of returning undefined.
- One bad object aborted a whole event.
- Two `list()` minimum sizes were too large (transition rule 56 B, RTPC 14 B).
- Weights were not probabilities.
- The cross-bank index went stale when a bank was replaced.
- CLI name building parsed every bank.
- Errors from the media index were swallowed.

## Contract changes

`contracts.ts` is unchanged. Every change below is additive:

- **`WwiseVoice` module augmentation** (`sound/wwise/types.ts`) adds optional fields: `soundId`, `bankId`, `cacheId`, `inMemSize`, `hpf`, `gainRandDb`, `pitchRandCents`, `loopCount` (0 = infinite), `attenuation` (`WwiseAttenuation`: `maxDistance`, `volume` [m, dB][], `lpf`, `spread`, `cone`), `pluginName`, and `weight` (probability, absent = 1).
- **`parseBank(bytes)`** now returns `ParsedBank`, a subtype of `WwiseBank`. It still returns undefined for non-banks and malformed containers.
- **`resolveEvent(banks, eventId, opts?)`** has a new optional `opts`: `bankId`, `switches`, `switchFallback`, `maxDepth`, `maxVoices`.
- **`loadNames(text, banks?)`** has a new optional `banks` argument, which merges in the bank-embedded names.
- **New exports from `sound/wwise`:**
  - The forge root index still re-exports only `parseBank`, `resolveEvent` and `loadNames`.
  - Bank access: `parseBankOrThrow`, `bankBlob`, `getObject`, `checkBank`, `loadBanks`, `readBank`, `scanBankRefs`.
  - Resolution: `resolveEventTree`, `eventVariants`, `findObject`, `banksWithObject`, `refreshBankIndex`, `attenuationInfo`, `curveGainToDb`.
  - Names: `bankNames`, `nameOf`, `wwiseId`, `WWNAMES_URL`, `WWNAMES_ATTRIBUTION`, `ensureWwnames`, `loadCachedNames`, `wwnamesPath`, `WWNAMES_CACHE_FILE`.
  - Everything in `hirc.ts`, plus `BinReader` and `BinWriter`.

## Integration needs

- **Main process / sound job (unit 19, `core/jobs.ts`).**
  - At first run, call `await ensureWwnames(cacheDir)`. It downloads to `<cacheDir>/sound/wwnames.txt` and never throws; on failure, names stay hash-only.
  - Then build names with `loadCachedNames(cacheDir, banks.values())`.
  - `parseBank` accepts the bank blob `payload.subarray(16, 16 + u32@12)` (starting at `BKHD`) or the whole payload.
  - `loadBanks(forge, { media })` builds the `Map<bankId, WwiseBank>` from unit 14's `MediaIndex.banks`.
- **Unit 14 (media index): map voices to bytes.**
  - Codec voices: `mediaId` (== sourceID) for in-memory media. For streamed and prefetch media, use `cacheId` (== the first 4 bytes of the WEM `hash` chunk).
  - Gunfire voices (`source: 'plugin'`, `pluginId` 0x03200802): `mediaId` is the in-memory `PLUG` resource. `mediaId` 0 means no media.
  - Empty placeholder PLUG media (232 per sound.md) should be dropped there, or by unit 15.
- **Unit 15 (codecs).** Wwise PCM (tag 0xFFFE, cbSize 6, no GUID) must be rewritten as tag 1 or turned straight into an AudioBuffer before WebAudio can play it. `canonicalPcmWav` in the e2e spec is a stand-in for that step. Three-channel player-shot PCM is common (16 of 24 samples).
- **Unit 17 (soundmap).**
  - Use `eventVariants(banks, eventId, { bankId })` for `SoundRecipe.variants`. `pick` is 'random', 'sequence' or 'first', and each variant lists the voices that start together.
  - Use `weight`, `loop`/`loopCount`, `delayMs`, `gainDb` and `attenuation.volume` (dB by distance).
  - Pass `switches` when the replay tells you the state (surface material, indoor/outdoor and so on).
  - Always pass the weapon's `bankId`.

## Dependencies needed

None. No new packages; `bun.lock` is untouched.

## Known gaps

- AudioDevice (4 objects, two inconsistent layouts) is skipped by size, not parsed. It is irrelevant for playback.
- RTPC curves, state props, bus volumes and ducking are parsed but not applied to the voice gain. Only static props along the actor-mixer chain are summed.
- MusicSwitch decision trees are parsed but not evaluated, so all children are returned. Music transitions and stingers are not modeled.
- Random avoid-repeat and shuffle, sequence step order and the Probability prop (0x3C) are not applied, beyond `weight` treating a sequence as 1/n.
- The attenuation dB conversion (y = gain − 1) is inferred from the data, not from documentation. Prop ids 0x1E, 0x29, 0x2A and 0x39 are seen but not named.
- Localised banks: `loadBanks` keeps the sfx bank, otherwise the first language. Voice-line language selection still needs a `languages` choice from settings.
- `--export-pcm` scans the soundbank forges itself, for e2e evidence only. The app should use unit 14's index.
