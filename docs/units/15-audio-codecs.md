# Unit 15 — Audio codecs (`audio-codecs`)

Branch `worktree-agent-a1d7b93301491ae1f`. Owned code: `packages/forge/src/sound/codecs/**`.

## What was built

| File                               | Purpose                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`                         | Public API: `wemToPlayable`, `plugToPlayable`, plus `convertWem` and `convertPlug`, which never throw and return `{ audio?, error?, info? }`. Also `parseMediaPayload` / `unwrapMediaPayload` for the in-memory media wrapper (class `0x427411A3`).                                                                                              |
| `riff.ts`                          | Tolerant RIFF/WEM parser. Reads fmt (Wwise `0xFFFE` with `AkChannelConfig`, Vorbis `0xFFFF` with the vorb block embedded at fmt+0x18 or a separate `vorb` chunk), `data`, `hash`, `smpl` loops and odd pad bytes, and flags truncated input.                                                                                                     |
| `vorbis.ts`                        | Wwise Vorbis → Ogg Vorbis. A sanitising pass first rebuilds a minimal RIFF, cuts at the last complete packet and drops zero-length packets. Then `ww2ogg-ts` (aoTuV 6.03 codebooks, with inline/full-setup fallback), then an end-trim to the exact Wwise sample count. Also computes the FFmpeg channel map for 3/5/6-channel input.            |
| `ogg.ts`                           | Ogg page parser, CRC-32 (poly 0x04C11DB7), packet reassembly and `trimOggToSamples`. The trim sets the last granule to `numSamples`, sets EOS, drops dangling packets and recomputes the CRC.                                                                                                                                                    |
| `wav.ts`                           | WAV writer: whole frames only; `WAVE_FORMAT_EXTENSIBLE` with the speaker mask for more than 2 channels; 8/16/24/32-bit integer and 32-bit float.                                                                                                                                                                                                 |
| `plug.ts`                          | Gunfire PLUG (plugin `0x03200802`, version `0x207`) parser: header, slice table (1 = shot, 2 = tail), volume envelope and interleaved s16/s24 PCM. Clamps to the bytes present and detects placeholders.                                                                                                                                         |
| `probe.ts`                         | Dev/test-only real-media finder used by the CLI and R6_REAL tests. Scans soundmedia RIFFs (4 KiB pages) and in-memory soundbank media through the ForgeIndex. Read-only.                                                                                                                                                                         |
| `cli.ts`                           | `cli wem <file\|mediaId>…`, `wem info`, `wem plug [id]` (defaults to the AK-12) and `wem sweep [--per-key N\|all] [--max-bytes B] [--no-soundmedia] [--no-inmem] [--ffmpeg] [--no-write]`. Media ids resolve through unit 14's `buildMediaIndex` / `readMediaBytes` first, then through the probe. Writes only to `--out` or `%TEMP%\r6-e2e\15`. |
| `synthetic.ts`                     | Test-only builders: a bit writer/reader, a stripped Wwise Vorbis setup with modified packets, PCM WEMs and PLUGs.                                                                                                                                                                                                                                |
| `vorbis.test.ts`, `codecs.test.ts` | Unit tests on synthetic packets: 27 tests.                                                                                                                                                                                                                                                                                                       |
| `real.test.ts`                     | `R6_REAL=1` tests on stratified real media and the AK-12: 3 tests.                                                                                                                                                                                                                                                                               |

**`PlayableAudio` output:**

- `mime`, `bytes`, `channels`, `rate`, and `samples` (the exact frame count after decode);
- `codec`, `channelMask`;
- `channelMap`: for multichannel Ogg, the decoded plane index of each WAVE-order speaker;
- `loop`: from `smpl`, end exclusive;
- `truncated`.

## Key findings and numbers

### ww2ogg-ts 0.2.0

- **Licence:** BSD-3-Clause. © ww2ogg-ts contributors, © 2010-2016 Adam Gashlin (hcs), © Xiph.Org. Attribution is in the `vorbis.ts` header. No GPL or unlicensed code was used.
- **Correctness:** with the `aoTuV_603` packed codebooks it was correct on every real file tried. Two cross-check sweeps (205 and 125 files) through a local ffmpeg gave decoded frames equal to the `samples` field and no decode errors.
- **Caveats:** it is CommonJS, returns a Node `Buffer` and writes one packet per Ogg page. It rejects odd-size chunk padding with "chunk header truncated". Wwise never pads, so the sanitiser rebuilds the RIFF without padding.

### Full install sweep

`wem sweep --per-key all --no-write`, 161 s:

| Result              | Count                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Media scanned       | 104,245                                                                                                                      |
| Converted           | **103,730** (Vorbis 101,232, PCM 2,035, PLUG 463)                                                                            |
| Failed              | **515**, all expected: 464 placeholder PLUGs (an empty WAV with no shots) and 51 PLUG version `0x20400` (a different plugin) |
| Unexpected failures | 0                                                                                                                            |

### Prefetch heads

- 1,878 in-memory RIFFs (1,791 Vorbis, 87 PCM) declare a `riffSize` larger than their blob. These are Wwise prefetch heads of streamed files.
- They convert gracefully to the recoverable prefix and are flagged `truncated`.
- Every one has a full copy in a soundmedia forge with the same `hash32` and length.

### Sample-accurate length

- Vorbis: the last page granule is set to `vorb.sampleCount` with EOS. FFmpeg and Chromium then output exactly `numSamples` frames.
- PCM and PLUG: frames = whole frames present.

### Multichannel

- **`AkChannelConfig` layout:** bits 0–7 = channels, 8–11 = type, 12–31 = WAVE speaker mask. Examples: `0x4101` mono FC, `0x3102` stereo, `0x7103` 3ch, `0x603104` quad, `0x60F106` 5.1.
- **Plane order:** Wwise Vorbis stores WAVE order. FFmpeg/Chromium remap Vorbis planes (`ff_vorbis_channel_layout_offsets`), so `channelMap` is:
  - 3ch `[0,2,1]`
  - 6ch `[0,2,1,4,5,3]`
  - 1, 2 and 4 channels: identity, so the field is omitted.
- **Verification:** confirmed empirically. The LFE (WAVE speaker 3) lands in decoded plane 4 and has the lowest high-frequency ratio (see the e2e results below).

### PLUG

- **Layout:** `PLUG` + u32 size + 16-byte hash + data.
- **Data header:**
  - version `0x207`, data length, numSamples, channels, rate;
  - sample format (0 = s16, 2 = s24) and 7 reserved u32s;
  - slice count, then `{start, end, type}` per slice;
  - u32 envelope count, then `{u32 at, f32 dB, f32 curve}` per point;
  - then interleaved PCM.
- **AK-12 (media `0x2B14F8DF`):**
  - 28 shots + 1 tail, 189,067 frames at 48 kHz, mono s16;
  - shot 0 is 43–3080, shot 1 is 3080–6280, the tail is 94585–189067;
  - shot spans are 3,140–3,520 frames (mean ≈ 0.07 s). The research note's 3,200–3,415 is slightly narrow.

### PLUG variants and channel coverage

- PLUG variants seen: v207 in 1ch and 3ch, each as s16 and s24.
- Vorbis rates: 22,050, 24,000, 44,100 and 48,000 Hz; channel counts 1, 2, 3, 4 and 6.
- PCM rates: 44,100 and 48,000 Hz; channel counts 1, 2 and 3.

## Tests and gates

- **Unit tests:** `bun x vitest run --project forge src/sound/codecs` passes 30/30 with `R6_REAL=1` (27 synthetic + 3 real).
  - **Synthetic coverage:**
    - Ogg CRC check value;
    - header rebuild (id, comment and setup with an expanded codebook);
    - modified-packet re-framing (mode bit and window flags);
    - granules and end-trim, including dropping whole pages;
    - truncated recovery, zero-length packets, smpl loops, channel maps;
    - PCM `0xFFFE` / tag 1 / 3ch EXTENSIBLE, truncated PCM;
    - PLUG s16/s24/envelope/truncated/placeholder/unsupported;
    - garbage input never throws.
  - **Real coverage:**
    - stratified soundmedia: at least 30 Vorbis and 5 PCM, with every page CRC valid, increasing granules and the last granule equal to `sampleCount`;
    - stratified in-memory: at least 20;
    - AK-12 slices.
- **Gates:** `bun run typecheck` and `R6_WORKER=1 bun run test` pass, and `bun run check-owned 15` is ok. `bun run lint` reports only the existing formatting error in the coordinator-owned `docs/units/BRIEF.md`. Its warnings are all in other units' files.

## E2E evidence

1. **Generate the samples** (stratified, up to 3 per format key, ≤ 1 MB each, with the ffmpeg cross-check):

   ```
   bun run --cwd packages/forge cli wem sweep --per-key 3 --max-bytes 1000000 --ffmpeg
   ```

   Result:
   - 125 converted: Vorbis 82, PCM 30, PLUG 13, across 49 format keys;
   - 6 expected failures: 3 placeholder PLUGs and 3 v0x20400;
   - 20 recovered from truncated sources;
   - ffmpeg: 125/125 exact and clean.
2. **Run the spec:** `bun run --cwd apps/desktop e2e 15-audio-codecs.spec.ts`. All **3 tests pass** (1.5 min).
   - **Test 1:** all 125 files decode in Chromium through `decodeAudioInRenderer`, with no NaN, duration > 0, rms > 0 and channel count equal to the source. The largest gap between duration and `samples/rate` is **20.3 µs**, under one 48 kHz frame. Two prefetch heads are digitally silent (the first 22,080 frames of a streamed loop). They are logged and not asserted on rms.
   - **Test 2:** the AK-12 WAV gives 28 shots + 1 tail, and its decoded length is 189,067 / 48,000 s.
   - **Test 3:** 6-channel Vorbis.
     - Per-plane rms: `0.170, 0.000, 0.172, 0.091, 0.087, 0.089`.
     - High-frequency ratios: `0.0195, 0.0000, 0.0248, 0.0220, 0.0129, 0.0215`.
     - `channelMap[3]` = plane 4 is the low-passed LFE, and FL/FR (planes 0/2) have matching levels.
3. **Evidence files**, outside the repo:
   - `%TEMP%\r6-e2e\15\manifest.json`: inputs, keys, sample counts and ffmpeg results;
   - `%TEMP%\r6-e2e\15\e2e-results.json`: Chromium duration, rms and channels per file;
   - `%TEMP%\r6-e2e\15\*.ogg|*.wav|*.slices.json`: the converted files.

## Contract changes

None in `packages/shared/src/contracts/**`. Everything else is additive and stays inside the unit 15 module. Nothing was renamed or removed.

- `PlayableAudio`: new optional fields `codec`, `channelMask`, `channelMap`, `loop` and `truncated`.
- `plugToPlayable(...)` now resolves to `{ audio, info: PlugDetails }`. `PlugDetails` extends `PlugInfo` with `version`, `bitsPerSample`, `envelope`, `declaredSamples` and `truncated`.
- New exports from `sound/codecs`: `convertWem`, `convertPlug`, `WemConversion`, `PlugConversion`, `parseWem`, `WemInfo`, `parsePlug`, `PlugDetails`, `PlugEnvelopePoint`, `parseMediaPayload`, `unwrapMediaPayload` and `IN_MEMORY_MEDIA_CLASS`.

## Integration needs

- **Unit 14 (media index):**
  - **Prefetch heads:** an in-memory RIFF whose `riffSize` is larger than its blob is a prefetch head. Resolve the full RIFF from soundmedia by `hash32` (same length) before playback. Otherwise only the head plays, flagged `truncated`.
  - **Input form:** `readMediaBytes` may return either the bare blob or the wrapped `0x427411A3` payload, since both are accepted.
  - **PLUGs:** route media of kind `plug` to `plugToPlayable(bytes, mediaId)`. It returns `undefined` for placeholder or unsupported PLUGs.
- **Unit 29 (audio engine):**
  - **Channel map:** for multichannel Ogg, read speaker k from `getChannelData(audio.channelMap?.[k] ?? k)`.
  - **Loops:** use `audio.loop` for `loopStart`/`loopEnd`, converting frames to seconds.
  - **Envelope:** the PLUG volume envelope is exposed in `info.envelope` but is not applied to the PCM.
  - **Slices:** play PLUG `slices` as sample ranges of the WAV.
- **Where conversion can run:** ww2ogg-ts uses Node's `Buffer`. Vorbis conversion therefore runs in Node: the Electron main process, a utility process, or the forge worker. Ship the resulting bytes to the renderer for `decodeAudioData`. PCM and PLUG conversion are browser-safe.
- **Units 16 and 17:** 51 PLUGs use version `0x20400` (another gunfire plugin layout). They are reported as unsupported and need a decision if they turn out to matter.

## Dependencies needed

None added. The unit uses the pre-installed `ww2ogg-ts` (BSD-3). ffmpeg is only an optional local dev cross-check (`--ffmpeg`), not a runtime dependency.

## Known gaps

- RIFX (big-endian) WEMs are not handled. None appeared among the in-memory media. The soundmedia scan only looks for `RIFF` magic, so it would not count any there.
- PLUG version `0x20400` is not decoded. The envelope's `curve` semantics are a best guess, and the envelope is not applied.
- Wwise Opus (`0x3041`) and ADPCM (`0x2`) have no handler. The full sweep found none, and they return `unsupported codec 0x…`.
- Prefetch heads convert only their own prefix. The full file must come from soundmedia (see unit 14 above).
