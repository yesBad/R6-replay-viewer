# Game sound: forge layout, codecs, Wwise model, replay triggers, runtime

Verdict: every sound traces from a Wwise event to bytes in the install. Automatic-weapon fire uses a custom Ubisoft plugin (raw PCM + per-shot slice table), also decoded.

## 1. Files

50 sound forges, 3.77 GB. Base forges 2026-07-15; patch forges `_000000005_` (09-03), `_117497391_` (09-22), `_119239873_` (10-15) override them (155/166 duplicated banks and 488/898 duplicated media differ) → **use the newest forge by file date**.

### 1.1 soundmedia forges = raw WEM

47,847 RIFF files, each on a 4 KiB boundary, preceded only by zero padding (no id). Scanning 4 KiB boundaries of all soundmedia forges reads 2.65 GB in ~1 s (cached). Chunk order always `fmt `, `hash`, …: `fmt,hash,data` 5,771 · `fmt,hash,smpl,data` 20 · `fmt,hash,cue,LIST,data` 38 (voice lines: `LIST/adtl/labl` with `OasisID303386`-style ids) · `fmt,hash,akd,data` 6 · `fmt,hash,junk,data` 16 · `fmt,hash,akd,junk,data` 2. The forge index is obfuscated and not needed.

### 1.2 soundbank forges

Each asset: stored TOC (`u32 1, u64 uid, u32 size|0x40000000, 16 B`) + data container:

```
u16 nameLen, u16 2, name[nameLen] (obfuscated), u32 payloadLen, u32 classId,
u64 uid, u32 classId, u32 wwiseId, u32 0, u32 blobLen, blob[blobLen], 20-byte footer
```

- class `0x82688E42` = **Wwise bank** (826 assets, 654 unique by (bankId, language)); `wwiseId` = bank id; blob starts `BKHD`.
- class `0x427411A3` = **in-memory media** (56,399 assets, 55,501 unique); `wwiseId` = media id; blob = `RIFF` WEM or `PLUG`.
  Example (first asset @0xCE1000 in `datapc64_merged_bnk_soundbank.forge`): `8f0f0000 a3117442 4c2beef162000000 a3117442 6bce1101 00000000 630f0000 52494646…` = payloadLen, class, uid `0x62F1EE2B4C`, class, media id `0x0111CE6B`, 0, blobLen `0xF63`, `RIFF`.
  Oodle: 107,522 stored chunks vs 8,677 Oodle chunks — the Oodle ones cover all bank HIRC data and PCM media. All 1.2 GB decompress in ~4.3 s.

### 1.3 Media id → file (verified)

- In-memory: header `wwiseId` == sound `sourceID` (53,132/53,622 = 99.1 %); declared size == RIFF size (19,663/19,688).
- Streamed/prefetch: Wwise 2024.1 `cacheID` field == **first 4 bytes (LE) of the WEM `hash` chunk** (19,688/19,688 on in-memory; resolves all 43,988 streamed + 2,836 prefetch sources). 2,652 hash values repeat (base/playgo/patch copies) → newest wins.

## 2. Codecs

### 2.1 Wwise Vorbis (fmt 0xFFFF, fmt size 0x42 variant)

| Offset                                                                                                                                                                                                                                                                           | Bytes                           | Meaning                                                                              |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ------------------------------------------------------------------------------------ |
| fmt+0x00                                                                                                                                                                                                                                                                         | `ff ff 02 00 80bb0000 982f0000` | codec, 2 ch, 48000 Hz, 12184 B/s                                                     |
| fmt+0x10                                                                                                                                                                                                                                                                         | `30 00 00 00`                   | extra size 0x30                                                                      |
| fmt+0x14                                                                                                                                                                                                                                                                         | `02 31 00 00`                   | channel config (mono `0x4101`, quad `0x603104`)                                      |
| vorb+0x00 (fmt+0x18)                                                                                                                                                                                                                                                             | `00a80300`                      | 239,616 samples                                                                      |
| vorb+0x04                                                                                                                                                                                                                                                                        | `d9000000`                      | 0xD9 / 0xCB = modified packets                                                       |
| vorb+0x10/+0x14                                                                                                                                                                                                                                                                  | `38000000 11010000`             | setup packet at data+0x38 (after 14-entry seek table), first audio packet data+0x111 |
| vorb+0x24                                                                                                                                                                                                                                                                        | `18cb69ec`                      | setup id                                                                             |
| vorb+0x28                                                                                                                                                                                                                                                                        | `08 0b`                         | block sizes 256 / 2048                                                               |
| Stats: signal 0xCB 4,393 / 0xD9 1,415; blocks 8/11 in 5,828 files; 48 kHz 5,632, 44.1 kHz 196, 24 kHz 1. Packets have a 2-byte size header, no granule. **External codebooks** (aoTuV 603 library, 598 entries): setup packets hold 39 or 42 10-bit codebook indices, all < 598. |
| Census (98,302 RIFF headers): 97,625 Vorbis; PCM 0xFFFE 201 in soundmedia + 1,801 in-memory; 464 fmt tag 1 size 16 (PLUG placeholders); **no Opus, no ADPCM** (`opus.dll` is Vivox).                                                                                             |
### 2.2 PCM (0xFFFE)

`fe ff 02 00 80bb0000 00ee0200 0400 1000 0600 0000 02310000` — s16le interleaved, `cbSize` 6, no SubFormat GUID → not valid EXTENSIBLE; rewrite as tag 1 or build the AudioBuffer directly.
`akd ` = loudness envelope (ignore); `smpl` = loop points; 6-ch Vorbis uses Wwise channel order.

### 2.3 Gunfire plugin (Ubisoft source plugin `0x03200802`)

250 sound objects; params in a FxCustom HIRC object (type 0x11) whose id == the sound's `sourceID`. AK-12 example:

```
c5790e2e 02082003 34000000 | 00000000 0000f041 ... "S_W_NPC_Shot_Assault_AK12.L.wav\0" | 01 | 00 dff8142b | ...
 id       plugin   paramLen  params (f32 30.0)      wav name                            nMedia idx mediaId=0x2B14F8DF
```
232 distinct wav names (automatic weapons; `S_W_NPC_Shot_*`, `S_W_Player_Shot_*`, `_Sil` variants). The 464 media refs resolve to in-memory `PLUG` resources: 116 mono NPC, 116 3-channel Player, 232 empty placeholders.

```
"PLUG" u32 | "hash" 16 | "junk" 0 | "data" u32 len |
u32 0x207, u32 dataLen, u32 numSamples, u32 channels, u32 48000, u32 0, u32 2, 7×u32, u32 sliceCount,
slices[] { u32 start, u32 end, u32 type (1 = shot, 2 = tail) }, [Player only: envelope points],
then s16le interleaved PCM   (header length = dataLen − numSamples·channels·2; 412 B NPC, 448 B Player)
```
AK-12 NPC: 189,067 samples mono, 29 slices (`43–3080`, `3080–6280`, `6280–9560`, … tail `94585–189067`); slices 3,200–3,415 samples apart (~70 ms ≈ 850 RPM).

### 2.4 Decoders

| Option                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Licence                                                                       | Notes                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **`ww2ogg-ts` 0.2.0** (pre-installed)                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | BSD-3-Clause (LICENSE verified: © 2026 contributors, © 2010-2016 hcs, © Xiph) | pure TS, embeds both codebook sets, recomputes granules. First choice; validate. |
| `@tootallnate/wem-vorbis`, `@tootallnate/wem`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | MIT                                                                           | cross-check                                                                      |
| own port of hcs64/ww2ogg (~1,200 LoC C++)                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | BSD-3 (+ `packed_codebooks_aoTuV_603.bin`)                                    | if ww2ogg-ts fails                                                               |
| vgmstream (ISC-style)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | —                                                                             | not installed; last-resort fallback                                              |
| Chromium `decodeAudioData` decodes Ogg Vorbis natively. Port recipe: id header from channels/rate/blocksizes; comment header; rebuild setup (expand 10-bit codebook indices from the packed library, re-insert stripped floor1/residue/mapping/mode type fields, framing bit); re-frame audio packets (prepend packet-type bit; long windows: prev/next window flags from neighbours' mode bits); Ogg pages with CRC-32 (0x04C11DB7); granule `g += prevBlock/4 + curBlock/4`, clamp last page to numSamples. |

## 3. Banks (HIRC)

BKHD (bank `0x61BE5B7F`): `9a000000 7f5bbe61 3e5d7017 10000000 00030000 00000000 <16-byte hash>` → **version 154 (Wwise 2024.1)**, language `0x17705D3E` = FNV-1("sfx") (635 assets), English(US) `0x28CCF006` (191). Chunk sets: `BKHD,HIRC` (300), `BKHD,HIRC,STID` (1), `BKHD` (1). STID has 4 names total (e.g. `d540cbd7=BNK_F_G_Jordan_Melee`) — ids are FNV-1 32 of lowercase names.
HIRC counts (826 bank assets): Sound 0x02 304,387 · Action 0x03 98,101 (93,044 Play 0x0403) · Event 0x04 96,198 (74,663 unique) · RanSeq 0x05 27,860 · Switch 0x06 2,052 · ActorMixer 0x07 28,119 · Bus 0x08 235 · Layer 0x09 6,776 · MusicSegment 0x0A 2,308 · MusicTrack 0x0B 2,420 · MusicSwitch 0x0C 591 · MusicRanSeq 0x0D 1,181 · Attenuation 0x0E 9,486 · FxShareSet 0x10 529 · FxCustom 0x11 1,380 · AuxBus/LFO/Envelope/AudioDevice/TimeMod 316/30/18/8/50.
Sound object (v154):

```
u8 type, u32 size, u32 id,
u32 pluginId, u8 streamType (0 in-memory / 1 prefetch / 2 stream), u32 sourceID, u32 cacheID, u32 inMemSize, u8 sourceBits,
[u32 size + params if plugin type == 2]
node base params: u8 overrideFx, u8 nFx, [u8 bypass + nFx×(u8 idx, u32 id, u8 bits)], u8 overrideMeta, u8 nMeta, nMeta×6 B,
u32 busId, u32 parentId, ...
```
Event: 7-bit varint action count (MSB group first) + u32 action ids. Action: `u16 type, u32 targetId, u8 flags`; Play ends with `u32 bankId, u32 bankType`.
Plugin ids: `0x00040001` Vorbis 300,076 · `0x00010001` PCM 3,180 · `0x03200802` gunfire 250 · `0x00640002/0x00650002/0x00660002/0x00C80002` silence/tone family · `0x00080001` 3 unknown.
Reference: wwiser `wparser.py`/`wdefs.py`/`wmodel.py` — **no licence: documentation only, reimplement**.
Parent-id tree is enough for a first pass (event → Play → target → children by parentId). AK-12 bank 712306394 (in `datapc64_merged_set02_bnk_soundbank.forge` @0x1A31000): event `172843064` → Layer [3-ch PCM 0.96 s, 3-ch PCM 0.94 s, gunfire plugin]. Global_Foley: 59 biggest events have 1,600–8,400 leaves under 10–24 switch containers (depth ≤ 6) → footsteps sit behind surface switches; explosion layers are RTPC/distance-blended (Frag `Play_S_G_Grenade_Frag_Explo` → Layer [2-ch PCM 1.78 s, 1.39 s, 1.77 s + streamed]).

### 3.1 Game parameters (RTPC curves, unit 131)

- **Curve fields.** Each node's RTPC list entry holds `rtpcId` (a game parameter: FNV-1 of its lowercase
  name), `rtpcType` (0 = game parameter), `paramId`, `scaling` and points `(from, to, interp)`. In bank v154,
  `paramId` means 0 Volume, 1 Pitch (cents), 2 LPF and 3 HPF (Wwise 0–100), and 5 Make-up gain. 12, 42 and
  others are not audio levels and are ignored. Scaling 2 (dB) curves store **linear gain − 1** (`-1` = silent,
  `0` = 0 dB, `-0.51` ≈ −6.2 dB). Interp 9 is constant (a step), and the others are linear, log, exp and S
  shapes.
- **Blend (Layer) containers.** A blend track (`~layer`) cross-fades its children on its own `rtpcId`: each
  child association has points `[x, gain]` (0..1). The track also carries its own RTPCs (pitch, filters, volume)
  on top. A sound's level is the product along its chain: its own curves, its parents' curves, and the track it
  sits in.
- **Drone engine.** `Play_S_G_GDrone_Engine` (3077717406, bank `BNK_G_GDrone` 2386954882) is one Layer of 11
  looping sounds (table in [unit 131](../units/131-looped-sounds.md)). Its parameters:

  | Name                     | Id         | Range  | Use                                                                                             |
  | ------------------------ | ---------- | ------ | ----------------------------------------------------------------------------------------------- |
  | `GP_S_G_GDrone_Velocity` | 979953254  | 0..200 | idle → drive cross-fades at 10–60, pitch rises above 100                                        |
  | `GP_S_G_GDrone_RPM`      | 1356236082 | 0..1   | the two RPM grains' volume and LPF                                                              |
  | `GP_S_G_GDrone_Yaxis`    | 374085927  | −1..1  | the RPM grains' pitch (−400 cents reversing, +559 forward); idle and drive −4 dB unless forward |
  | `GP_S_G_GDrone_Slope`    | 742009464  | 0..1   | climbing: the strain pair in, idle and drive out, grain pitch down                              |
  | (unnamed)                | 686111808  | 0..1   | first person: 1P layers above 0.5, 3P layers below                                              |
  | (unnamed)                | 2250739140 | 0..1   | barbed wire: the scrape layers above 0.5                                                        |
  | (unnamed)                | 1124325299 | 0..100 | most banks' mixers: volume down and LPF up with the value (occlusion?)                          |

  A drone at velocity 0 in third person is the idle layer alone. Every parameter's default lives in the Init
  bank's STMG table (unit 148, below); all of the drone's are 0.
- **Init bank STMG (unit 148).** Bank `Init` (1355168291; chunks BKHD, INIT, STMG 7,359 B, HIRC, ENVS, PLAT).
  v154 layout: `u16 0`, `f32` volume threshold (−60 dB), `u16` max voices (64), `u16` max dangerous virtual
  voices (100); state groups (36) `{u32 id, u32 default transition ms, u32 n, n × (u32 from, u32 to, s32 ms)}`;
  switch groups (13) `{u32 id, u32 rtpc, u8 rtpc type, u32 n, n × (f32 x, f32 y, u32 interp)}`; game parameters
  (284) `{u32 id, f32 default, u32 ramp type, f32 up, f32 down, u8 built-in binding}`; then acoustic textures.
  41 parameters default to a non-zero value (e.g. 20000, 100, 50, −48, −96, −1); 8 ramp by slew rate and 5 by
  filtering; 3 are bound to built-in parameters. Of the parameters the sound map's curves use, only 100932818
  (−1) is non-zero, on 104 curves of the PCX-33's two NPC single-shot recipes (open and 0 dB at −1, LPF 80 at 0).
- **Randomizers (unit 148).** A node's ranged props (`RangedBundle`) are the per-play random offsets: over all
  233,824 node objects, 2,561 have a pitch range (most often ±75, ±50, ±100 cents) and 82 a volume range (−3..0
  and −6..0 dB most often). The sound map sums them along the chain onto each layer: 3,761 of 7,975 layers
  carry a pitch range and 50 a gain range, nearly all destruction, melee, impact, ambience and 26 weapon
  recipes. Footsteps, shots, reloads and the UI have none: the game varies them by picking among alternatives.
- **Weapon switch and revive (unit 148).** `BNK_Global_Foley_Weapon` (22 events, 189 sounds) is unnamed in the
  wwnames list; its events are random containers of 0.2–2.9 s mono clips, several behind switches, so the
  equip foley cannot be told from aim and movement rattles by structure. The viewer plays
  `Play_F_G_Common_Equip` (`BNK_Global_Foley_Gadget`, 2 variants, −9 dB, 0.5 s) for a switch and
  `Play_S_G_StimPistol_Hit` (`BNK_G_StimPistol`, 2 variants, −2 dB, 0.35 s), the stim injection, for a
  revive; both named rules are marked confidence `medium`. `BNK_S_Cam_GDrone` (6 unnamed events, parameters
  686111808 and 1676830028) is the drone camera's own bank and is not used yet.

## 4. Names

- wwnames list: `https://raw.githubusercontent.com/bnnm/wwiser-utils/master/wwnames/Tom%20Clancy's%20Rainbow%20Six%20Siege%20(PC).txt` (81,563 lines; repo no licence → download at first run with attribution, never bundle). Coverage: **548/654 banks**, 826/74,663 events — incl. ~200 menu events (`Play_S_Menu_MP_CountdownBeep`, `Play_S_Menu_MF_PlayerDeath`, `Play_S_Menu_Nav_Move`), `Play_S_Damage_NPC`/`Play_S_Damage_Player`, most gadgets (`Play_S_G_Grenade_Frag_Explo`, `Play_S_G_Nitrocell_Explo`, `Play_S_G_Claymore_Explo`, `Play_S_G_GDrone_Engine`/`Stop_S_G_GDrone_Engine`, …). `Play_S_Menu_MF_EndOfRound` not in current banks.
- Weapon banks: `BNK_S_W_<Class>_<Weapon>` (e.g. `BNK_S_W_Assault_AK12` = 0x2A74EEDA); events unnamed → classify by structure over 123 weapon banks (+ `BNK_S_W_Bullets`): RanSeq of 1-ch PCM = 3P single shot (63 banks); gunfire plugin `S_W_NPC_Shot_*` = 3P auto (57) → 119 identifiable; 3-ch PCM or `S_W_Player_*` = 1P (112); runs of consecutive event ids = reload parts (105; FNV-1 of names differing in the last char are adjacent, e.g. 9 events 0x71175D30–0x71175D3F each a mono 0.6–1.3 s clip). Unclassified: `SigMPX_USSS`, `DesertEagle_JGK`, `Mac38_USSS`, `FNMinimi` (skins → map to base weapon). Suppressed: plugin name `_Sil` (auto); loudness for single-shot.
- Chain: replay weapon hash → name (replay-tool `analysis/names.go` facts, ~678) → hand-curated name → bank table (~125 rows, fuzzy assisted; "R4-C" → `Assault_RemingtonR4`) → classified events → media.

## 5. Replay triggers

| Trigger                                                                                                                    | Source                                                    | Timing                            | Sound                                                                              |
| -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- | --------------------------------- | ---------------------------------------------------------------------------------- |
| Shot                                                                                                                       | magazine decrement (rec-format.md §4.2) with ms countdown | 1 ms (42 % direct; carry forward) | single: RanSeq PCM; auto: PLUG slices, spread multi-round updates at slice cadence |
| Reload / swap                                                                                                              | magazine up / loaded ammo `0x3E6D5B6D`                    | same                              | consecutive-id reload parts                                                        |
| Kill / headshot / down                                                                                                     | kill feed (`22 D9 13 3C BA`, headshot `0x4EA45BC3`)       | event                             | `Play_S_Menu_MF_PlayerDeath`; headshot sound: tag it                               |
| Damage                                                                                                                     | health drops                                              | per update                        | `Play_S_Damage_NPC` / `_Player`                                                    |
| Footsteps                                                                                                                  | position track + foot IK plants + speed + stance          | synthesised                       | Global_Foley switch tree (default surface)                                         |
| Gadgets / explosions                                                                                                       | entity spawns, flags, health → 0                          | packet time                       | `Play_S_G_*_Explo`, `_Plant`, `_Throw`                                             |
| Drones                                                                                                                     | drone entity positions                                    | ~28 Hz                            | `Play/Stop_S_G_GDrone_Engine`, `_Jump`, `_Land_*`, `_Rotate`                       |
| Defuser                                                                                                                    | `22 A9 C8 58 D9` ticks                                    | per frame                         | `BNK_GM_PlantBomb_Diffuser` (20 unnamed events 0.6–14.8 s) + `_DiffuserBomb`: tag  |
| Round clock                                                                                                                | `1F 07 EF C9 04` (+ ms field)                             | 1 s / 1 ms                        | `Play_S_Menu_MP_CountdownBeep`, music states                                       |
| `3D6AEEF5` is not a shots channel. replay-tool's `buildShotEvents` assigns proportional times (coarse) — use the ms field. |

## 6. Runtime design (Chromium WebAudio)

Voice graph: `AudioBufferSourceNode → GainNode (distance curve / Wwise attenuation) → BiquadFilter (lowpass occlusion) → PannerNode → bus (weapons, foley, gadgets, ui, ambience, voice, music) → master DynamicsCompressor`.

- HRTF for voices < ~30 m above a priority threshold (cap ~24), equal-power for the rest; `distanceModel = 'linear'`, `rolloffFactor = 0`, apply gain yourself.
- Listener = active camera (or followed player in FPV): update position + forward/up every frame from the camera world matrix (same space as renderer); moving sources ramp over one frame.
- Perspective: 3P NPC mono for everyone in spectator; optional 1P Player 3-ch shots for the followed player, unspatialised. Banks contain `ST_Mix_Perspective_CasterCam`.
- Occlusion: L1 floor bands (~3 m): different floor −8 dB + lowpass ~1.5 kHz; L2 BVH raycast ~10 Hz per active voice: −4 dB per hit (≤ 3), lower cutoff. Optional convolution reverb.
- Voices: global 64; gunshots 24 (3/shooter), footsteps 12 (1/player), explosions 8, UI 4, loops 16; priority = category + loudness − distance; steal with 20 ms fade; virtual loops resume when audible.
- Auto fire: burst = shots with gaps < 1.5 × slice interval; play slice `k mod shotCount` via `start(when, sliceStart/sr, sliceDur)` with 2–5 ms edge fades; tail slice at burst end.
- Scheduler: 25 ms tick, 120 ms lookahead; timeline→`ctx.currentTime + (t − playhead)/speed`.
- Speed: keep pitch 0.25–2×; > 2× key cues only (kills, explosions, round); > 4× or reverse: silent.
- Seek stops all voices, clears scheduled, restarts loops at offset, drops one-shots started > 50 ms before; scrubbing mutes one-shots; pause suspends the AudioContext.

## 7. Validation targets

Index (unit 14): 654 unique banks; 55,501 unique in-memory media; 47,847 soundmedia RIFFs; 100 % of 43,988 streamed + 2,836 prefetch resolve via cacheID; ≥ 99 % in-memory resolve; cold < 10 s, warm < 1 s.
Codecs (15): every sampled WEM decodes with `decodeAudioData`; frames == numSamples within one block; no NaN; RMS > 0; AK-12 PLUG = 28 shot slices + 1 tail.
Wwise (16): every HIRC object parses to its declared size (strict); AK-12 resolves as above; named events (frag explo, drone engine, countdown beep) resolve to media.
Sound map (17): ≥ 119 weapon banks classified.
Cues (28): shot cues ±5 ms of source records; R04 shot count 628 (Match-2026-11-25_20-06-26-22976).
Engine (29): seek leaves no lingering voices; voice caps hold; listener tracks camera; OfflineAudioContext graph tests.

## 8. Licences

Game audio stays local (decode at runtime, cache in the user profile, never ship). ww2ogg BSD-3 (keep notices); ww2ogg-ts BSD-3; @tootallnate MIT; node-wwriff ISC; vgmstream ISC-style; wwiser/wwiser-utils no licence (reference only, download names at runtime); replay-tool unlicensed except MIT `dissect/`; Oodle proprietary (user's DLL only); koffi MIT.

## 9. Surfaces, melee and destruction (unit 40)

Facts from the Y11S3 install (build 10048442) and Outback rounds of `Match-2026-11-26_20-04-49-3440`.

**Surface material switch.** One Wwise switch group, **477349753** (93 states, unnamed: neither the group
nor any state matches a wwnames entry), drives every surface-dependent sound. 84 events in 34 banks use
it: 36 `BNK_Global_Foley` footsteps, `BNK_S_W_Bullets` #1802166320 (bullet impact: material switch → random
of 8 at −10 dB, a plugin layer with no media, and a random of 10 at −6 dB), `BNK_F_G_Jordan_Melee` /
`BNK_F_G_Skopos` #4056870248 (melee hit: material switch → random of 4 + random of 10, 0.45–0.78 s),
`Play_F_G_Sledgehammer_Hit`, and the grenade / gadget `_Bounce` / `_Impact` / `_Stick` events. The bank
`BNK_F_G_Jordan_Melee` also holds two unswitched events #547609054 and #1341386386 (random of 5,
1.09–1.16 s, +2 dB), taken as the swing (guess).

**Impact decal → material (game data).** A replay `impact` decal (`misc.data.type`, rec-format) is the low
32 bits of a decal type uid (`0x2_4D7F_5F44` → `4D7F5F44`). The impact FX table ties it to a state:

| Class      | Size      | Layout                                                                                         |
| ---------- | --------- | ---------------------------------------------------------------------------------------------- |
| `2FDE1A62` | 40–56 B   | impact FX entry: `@4` u64 sound switch, `@12` particle, `@20` decal set, `@28` params, …       |
| `4414BA06` | 36 B      | decal set: `u32` kind + 4 × u64 decal type uids (class `65F6B5B2`)                             |
| `1AF9DE1C` | 92 B      | sound switch: Wwise ids after the marker `0x7D437CC0`: [state, group 477349753, 0, 0]          |
| `3DD03AA5` | 330–797 B | object sound component: slots (`u16 slot, F8 FB` header) each with a marker + Play event       |
| `DA478345` | 45–119 B  | component set: u64 refs to `3DD03AA5`                                                          |
| `3ADFCF6C` | —         | world entity (the uid impact decals and `MapBreakable.entityUid` use): refs a component or set |

The marker `0x7D437CC0` precedes Wwise ids throughout game data. Scanning `datapc64.forge` + the 22
`datapc64_pvp*_mod` forges + tdm + menu world (25 files, 3.7–4.3 s) finds 115 FX entries, 72 sound switches,
42 decal sets → **94 decal types → 24 states**; Outback R01–R04 decals map 100 % (347/394/348/330). Blood
decals (`F51CEB4C`) are not in the table (no flesh state). The on-demand forges are not needed.

**Object sounds.** 318 components, 6,597 component sets, 342,207 entities scanned → **31,058 entities with
object sounds** (27,941 with one component, 3,117 with 2–4). Their events live in `BNK_S_Object` (321
unnamed events with their own switches, e.g. #3905554899 / #3137658703) and a few in
`BNK_Global_Foley_Weapon`. Slot roles are not named in the data: in 797-byte components slot 1 (median
1.63 s, −8 dB) / slot 3 (2.21 s) / slot 5 (0.68 s, −22 dB) look like break / destroy / hit; 330-byte
components have one quiet slot (0.71 s, −20 dB). The builder assigns roles by structure (short and quiet
= hit, first other = break, a longer later one = destroy). 9 of 67 Outback impact targets that are map
entities reach a component (the destructible ones); walls reach impact FX entries (their material).

**Barricades, reinforcements.** `BNK_G_Barricade` names `Play_F_G_Barricade_{Hit, Remove, Remove_Rumble,
NailGun, Attach, Roll, Deploy_Rumble}` (a perspective switch #2890242236 with 4 identical packages);
`BNK_G_ArmoredBarricade` likewise. The deployable barricade archetype (`406076330092`, class `39FF90CE`) chains
through `7FE5F877` → `E261EA92` → `3ADFCF6C` → `3DD03AA5` (on-demand forges) to `BNK_S_Object` #1169569710
(layered break) / #290478373 / #3810051258 (hit, −25 dB); walking 3,227 archetypes this way takes ~100 s, so
the builder uses the named events. `BNK_G_Reinforcement` is unnamed: #2303763315 (random of 2, 3.3–3.9 s)
and two 3.9–4.3 s singles match the deploy time; families 1311046928–35 and 770238024–27 are unknown. No
reinforcement-destroy event was found. Named gadget events `Play_[FS]_G_<Name>_(Destroyed|Destruction|Plant|
Deployed|…)` give per-gadget recipes when names are known.

**Replay inputs today.** Outback R02: 394 impact decals (1 at t = 0, 138 within 20 ms of the previous one),
21 barricades (1 despawn at 20.1 s), 12 explosions; no `destruction` / `melee` events yet (unit 33).
