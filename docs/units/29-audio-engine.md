# Unit 29 — Audio engine (`audio-engine`)

Production WebAudio engine for replay playback in `apps/desktop/src/renderer/src/features/audio/`. `register()` and `mediaUrl` keep their scaffold signatures. The `__r6test` hook `audio` returns `AudioGraphStats` plus engine extras, so it is a superset.

## What I built

| File                       | Role                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `index.ts`                 | Registers the `audio` engine system (order 200). Scheduling runs in `update()` plus a 25 ms timer. In the `frame` event, after the camera controller, it sets the listener from `ctx.listenerPose()` and updates spatial state. It also handles `round`, `seek`, the sound map via `assets:getSoundMap`, gesture unlock and the test hook. It is a no-op with a defined hook when `AudioContext` is missing (happy-dom). |
| `engine.ts`                | `AudioEngine`: graph, scheduler, voices, loops, PLUG slices, spatial, mix, transport rules, stats.                                                                                                                                                                                                                                                                                                                       |
| `clock.ts`                 | `TimelineClock`: maps timeline time to AudioContext time, with drift correction.                                                                                                                                                                                                                                                                                                                                         |
| `cueTimeline.ts`           | Sorted cues, one variant chosen per cue, loop spans and pairing, cursors.                                                                                                                                                                                                                                                                                                                                                |
| `bufferCache.ts`           | LRU with a byte budget, concurrency limit, urgent/prefetch priorities, pinning and retry policy.                                                                                                                                                                                                                                                                                                                         |
| `voicePool.ts`             | Voice caps per source, group, bus and global, with priority stealing.                                                                                                                                                                                                                                                                                                                                                    |
| `spatial.ts`               | Distance models (recipe curve or bus default), occlusion mapping, floor difference, replay frame to audio space.                                                                                                                                                                                                                                                                                                         |
| `policy.ts`                | Timing constants and the speed policy.                                                                                                                                                                                                                                                                                                                                                                                   |
| `media.ts`, `mediaMeta.ts` | `r6snd://` URLs. Native rate, channels and loop points from WAV `fmt `/`smpl` and from the Ogg id header and `LOOPSTART=` comments.                                                                                                                                                                                                                                                                                      |
| `fakeAudioContext.ts`      | Test-only fake WebAudio. It records starts and stops, and `advance()` fires `ended`.                                                                                                                                                                                                                                                                                                                                     |

### Graph

`source → layer gain (layer + cue dB, PLUG edge fades, mono downmix) [→ layer lowpass] → env (steal/stop fades) → [spatial: occlusion lowpass → distance×occlusion gain → PannerNode] → bus (settings.audio.buses) → master (settings.audio.master) → duck (scrub mute) → limiter (DynamicsCompressor −3 dB, 12:1) → destination`.

### Scheduling and sync

- **Lookahead:** 200 ms of wall time (`LOOKAHEAD_S`). It pumps on every rendered frame and on a 25 ms timer, which keeps audio going when rAF is throttled.
- **Timing:** a cue at `t` starts at `ctxTime(t) = anchorCtx + (t − anchorT)/speed`.
- **Audio clock:** `performance.now()` is mapped through `getOutputTimestamp()`, so sounds are _heard_ when the playhead reaches them. On Electron the output latency is about 52 ms, so cues are scheduled with about 150 ms of lead.
- **Drift:** each pump compares the playback clock with the audio clock. Errors up to 40 ms are slewed out (10 % per pump). Larger errors re-anchor. Measured drift in e2e: < 0.1 ms.
- **Stale cues:** a cue more than 50 ms late (`STALE_S`, scaled by speed) is **dropped, never burst**. A one-shot that is only slightly late starts immediately without an offset, so its attack is kept. Loops start at the correct offset.
- **Prefetch:** buffers for the chosen variant of cues up to 8 s ahead (times speed) are prefetched, at most 12 per pump. When the prefetch queue is full, the new request is refused, not the queued (sooner) one, and the cursor waits.

### Buffers

- **Budget:** decoded Float32 bytes, 192 MB; since unit 95 scaled by `navigator.deviceMemory` (96 MB at 4 GB, 48 MB below).
- **Eviction:** LRU. Buffers pinned by live voices are never evicted, and neither is the buffer that just loaded. Derived downmixes count against the budget (`grow`).
- **Concurrency:** 4 concurrent fetch+decode. Urgent requests (a voice is waiting) go before prefetches, and a queued prefetch is promoted when a voice needs it.
- **Errors:** per unit 14, a 404 is never refetched this session and the voice is skipped (`cuesUnavailable`). A 503 backs off 1, 2, 4 … 30 s. Other errors retry after 30 s. Each URL is warned once with `console.warn`, never `console.error`.

### Voices: caps and stealing

| Cap        | Value                                                                |
| ---------- | -------------------------------------------------------------------- |
| global     | 64                                                                   |
| bus        | weapons 28, foley 16, gadgets 20, ui 6, ambience 4, voice 8, music 2 |
| group      | gunshot 24, footstep 12, explosion 8, loop 16, ui 4, voice 8         |
| per source | gunshot 3 per shooter, footstep 1 per player, loop 4, voice 2        |

- **Order:** caps apply narrowest first.
- **Priority:** `recipe/cue priority + 0.5·gain dB − 20·distance/maxDistance + 10 (followed player)`.
- **Stealing:** the victim is the lowest priority, oldest first. It is stolen when the candidate's priority is ≥ the victim's, so the newest wins ties. It fades out over 20 ms. Otherwise the candidate is rejected.
- **Playability check:** done before admission, so nothing is stolen for a cue that cannot play (404 media, or a PLUG slice table that is still loading).

### Spatial

- **Listener:** the active camera, every frame, in the replay frame (Z up). WebAudio's `right = forward × up` gives +X for the replay view (forward +Y, up +Z), which matches the yaw convention. If `MIRROR_X` is ever set, x is negated for the listener and every source alike.
- **Moving sources:** voices follow `followPlayer` (feet + stance height 1.4/0.9/0.35 m) or `followEntity` (device snapshot) per frame, using `setTargetAtTime` (12 ms). A jump of more than 3 m snaps.
- **Panning:** `PannerNode` with `distanceModel 'linear'` and `rolloffFactor 0`; the engine applies gain itself.
  - HRTF for voices within 30 m, at most 24 voices. Equal-power for the rest, or for all when `settings.audio.hrtf` is false. Turning HRTF off switches live voices.
- **Distance:** the recipe `attenuation.curve` (m → dB, piecewise linear) or the bus default (inverse law from `refDistance`, see `BUS_DISTANCE`), up to `maxDistance`. The last 20 % fades smoothly to silence. Inaudible one-shots are culled, and inaudible loops go virtual and resume when audible.
- **Occlusion** (`settings.audio.occlusion`):
  - **L1, floor difference:** taken from snapshot floor keys or the map's `FloorInfo` bands, otherwise 3 m height bands. 1 floor is −8 dB with a 1.5 kHz lowpass; 2 or more is −14 dB with 900 Hz.
  - **L2, BVH rays** (`ctx.raycast`), listener to source: it marches past up to 3 hits. Each hit is −4 dB; the cutoff goes 5k / 2.5k / 1.5k. Hits count half when floors differ. Results are clamped at −24 dB.
  - **Refresh:** about 10 Hz per voice, at most 12 rays per frame.
  - **Mode differences:** free cam uses rays only. The overhead view has no occlusion; sources are flattened to the camera height (pure screen panning) and distance is horizontal.

### Transport rules

- **Seek** (`ctx.on('seek')`, or a time jump > 0.3 s without an event):
  - every voice fades out over 12 ms;
  - the cursor re-arms at `lowerBound(t)`, so no cue from before the target ever plays;
  - the clock re-anchors;
  - loops sounding at `t` restart at their offset (`elapsed·rate/speed`, modulo the loop region);
  - since unit 95, cues resume once the head of the warm window at `t` is decoded (at most 250 ms; see [unit 95](95-audio-warm.md)).
- **Scrub:** a timeline drag is the playback store's `scrubbing` flag (unit 95): quiet while dragging, the rest position is decoded, a clean resume at the release. The old cadence rule (two seeks less than 350 ms apart; with `muteWhenScrubbing` the duck goes to 0 until 300 ms after the last seek) remains only as the fallback for keyboard seeks.
- **Pause:** all voices fade out over 30 ms and nothing is scheduled. After 2 s idle the AudioContext is suspended to save power (not while the loading overlay holds playback or during a drag, unit 95). While paused, the window at the playhead is decoded (unit 95).
- **Play and resume:** `resume()` is retried every 250 ms while playing. A `pointerdown`/`keydown` unlock path covers autoplay-blocked contexts.
- **Round or sound-map change:** full rebuild.
- **Player perspective** (`settings.audio.perspective === 'player'`): cues are rebuilt with `perspectivePlayer = followed`. The rebuild is debounced by 300 ms and is soft: one-shots continue, and the new timeline resumes after the horizon that was already scheduled, so nothing plays twice.

### Speed policy

| Speed                     | Behaviour                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------- |
| < 0.25, > 4, reverse, NaN | silent: no new cues, loops stop                                                     |
| 0.25–1.5×                 | all cues; `playbackRate = clamp(speed, 0.8, 1.25)`                                  |
| > 1.5×                    | also skip priority < 30 (footsteps, hover clicks)                                   |
| > 2×                      | key cues only (kill, headshot, dbno, explosion, round, defuser), plus priority ≥ 85 |
| any                       | `loopStop` is never skipped                                                         |

The timeline → audio mapping is always exact. Only the pitch and duration of each sound are limited. When the policy changes, loops are recreated at the new rate.

### Loops and PLUG

- **Loops:**
  - `loopStart` cues loop. If any layer has `loop: true`, only those layers loop; otherwise every layer does. Non-loop cues never loop, so there are no runaway sounds.
  - Pairing uses `loopKey`. Without it, a stop pairs with the most recent open loop of the same emitter (entity or player), even when the stop names a different recipe.
  - Loop points from the media (WAV `smpl`, Ogg comments) set `loopStart`/`loopEnd`.
  - Unit 131 (`soundRtpc`, on): layers with game-parameter curves (`SoundLayer.rtpc`) that a parameter held at 0
    mutes are never started. The others follow the drone's velocity, RPM and slope (gain, detune, low- and
    high-pass, every ~30 ms). Loops fade in over 100 ms and out over 150 ms ([unit 131](131-looped-sounds.md)).
- **PLUG:**
  - `cue.slice` k plays shot slice `k mod shots` via `start(when, start/rate, (end−start)/rate)`, with a 3 ms fade in and 4 ms fade out.
  - `burstEnd` plays the tail slice.
  - When the recipe has no slices, `r6snd://plug/<id>.json` is fetched; prefetch requests it early.
- **Multichannel** (unit 15 note): spatial voices are mono. 2/4/6 channels use the graph's speaker downmix (`channelCount 1`, explicit); other counts use a buffer average without the LFE. Non-spatial 3/5/7+ channels are downmixed to stereo (3 ch: L/R plus −3 dB centre).

## Evidence

- **Unit tests:** `bun run test` → 92 passed and 4 skipped across the repo. The audio part is 58 tests in 6 files, run against a fake AudioContext. They cover:
  - scheduling window and the exact `when` (including 2× and the playbackRate clamp);
  - drift slewing and re-anchoring;
  - stale-drop after a stall;
  - on-demand fetch plus prefetch;
  - seek without a stale burst;
  - pause, suspend and resume;
  - scrub mute;
  - a jump without a seek event;
  - speed policy;
  - priority stealing and rejection;
  - per-shooter cap;
  - PLUG slices and tail;
  - loop start, restore at offset (including rate/speed), and stop;
  - no stealing for cues that cannot play;
  - soft perspective rebuild;
  - 404 memory;
  - listener pose, HRTF/equal-power, distance gain, moving emitters, floor and ray occlusion, overhead flattening;
  - LRU, pinning, concurrency, priority promotion, bounded prefetch, 503/404 policy, downmix accounting;
  - variant determinism, loop pairing, NaN filtering, WAV/Ogg loop metadata;
  - a full mock-round run from 64 s with `buildSoundCues`.
- **E2E** `apps/desktop/e2e/29-audio-engine.spec.ts` passed (12.3 s). Stats are in `%TEMP%\r6-e2e\29\stats.json`; screenshots are in `apps/desktop/e2e/artifacts/29-audio-engine/{playing,paused}.png`.
  - Mock media 900001, 900004, 900012 and 900100 decode in Chromium (duration > 0, rms > 0, no NaN).
  - **Playing from 64 s:** `contextState: running`. The first cue (shot at 69.60 s) was scheduled at playhead 69.40 with a 150 ms lead (200 ms lookahead minus about 52 ms output latency). `lastCueT` 69.6 against playhead 69.41. Drift 0.00 ms. HRTF voices were in use, buffers were loaded, and voices stayed within the caps.
  - **Seek back 5 s with the shot voices active:** `voicesActive` went 2 → 0 immediately. The playhead was 64.98 after 400 ms, no cue was scheduled from before the target, and `cuesScheduled` did not change.
  - **Pause during the shots:** `voicesActive` went 1 → 0, `cuesScheduled` was unchanged 1 s later, and the playhead was frozen.
  - No console errors.
- **Code review** (`/code-review high`) found 10 findings, all fixed:
  - the prefetch overflow dropped the soonest entries;
  - an index-based loop-key fallback never paired;
  - cues were sorted before NaN was filtered;
  - voices were stolen for a cue that then could not play;
  - a `smpl` chunk after `data` was not read;
  - the loop restore offset ignored rate/speed;
  - the perspective rebuild ran on every follow change and cut every voice;
  - the ray budget was too high and the floor order was re-sorted on every call;
  - the e2e duplicated the `audioGraphStats` helper;
  - downmixes were not counted in the cache budget.

## Contract changes

None.

## Integration needs

- **Unit 28 (`buildSoundCues`):**
  - set `loopKey` on paired `loopStart`/`loopStop` (there is a fallback that pairs by emitter);
  - set `slice` on PLUG shot cues and emit `burstEnd` for the tail;
  - give spatial cues `pos` or `followPlayer`/`followEntity`;
  - honour `CueOptions.perspectivePlayer`; the engine passes the followed player when `settings.audio.perspective === 'player'`;
  - map ambience as a `loopStart` with no stop.

  The scaffold version only emits shots, kills and the action beep, so the mock round is sparse; the first cue after 64 s is at 69.6 s.
- **Unit 24 (engine):** `ctx.raycast` calls `world.updateMatrixWorld()` and copies the target set on every call. Audio casts at most 12 rays per frame. BVH-accelerated map meshes (three-mesh-bvh) and a cheaper or batched raycast would help on real maps.
- **Units 14 and 15:** loop points are read from the WAV `smpl` chunk (anywhere in the file) or from Ogg `LOOPSTART=`/`LOOPEND=`/`LOOPLENGTH=` comments; please emit them there. No channel map is exposed, so the decoded channel order is assumed. 503 and 404 are handled as specified.
- **Unit 22 (playback):** done in unit 95: the engine follows the store's `scrubbing` flag (`beginScrub` / `endScrub`); the seek cadence is only the fallback for keyboard seeks.
- **Unit 17 (sound map):** `attenuation.curve` (m → dB) and `maxDistance` are honoured; otherwise the bus defaults in `spatial.ts` apply.

## Dependencies needed

None.

## Known gaps

- There is no convolution reverb, diffraction or portals; occlusion uses a straight ray plus floor bands.
- The HRTF or equal-power choice is made when a voice starts; only turning HRTF off changes live voices.
- Speed or policy changes recreate loops (50 ms crossfade). Reverse playback and speeds above 4× are silent by design.
- Real-data e2e (thousands of cues, Vorbis media, BVH map) is still to be run by the coordinator after merge.

## Follow-up: sound backend truncation and shared media lookup (unit 5b)

- **Shared lookup.** `apps/desktop/src/main/sound/backend.ts` no longer builds its own `byId`/`byHash` maps; it uses `mediaLookup()` from `@r6/forge`, with the same resolution: a repeated id prefers its non-inmemory (complete) copy, otherwise the first `hash32` match. `resolveMedia()` is the id-then-hash32 step, shared by `media()` and `plug()`.
- **Prefetch sources play in full.** A `source === 'prefetch'` entry points at the soundmedia stream RIFF, not the bank's in-memory head. The real test checks five of them (Vorbis and PCM, up to 20 s): each decodes to the RIFF's declared sample count, with no truncation. The 14-sound-media e2e decodes the en-us voice line `36881820` (381952 frames at 48 kHz) in Chromium at its full 7.96 s.
- **Truncation is visible.** `SoundMediaResult.truncated` carries unit 15's `PlayableAudio.truncated`. The PCM WEM fallback sets it when it recovers fewer frames than the index declares. The r6snd:// handler keeps the flag in its LRU and sends `X-R6-Truncated: 1` on full and Range responses. It adds the header to `Access-Control-Expose-Headers` on every backend media response so renderer fetches can read it, and it logs each truncated id once in the main log (`sound`).
- **Engine.** No change. Truncated media still play (they are the part that could be recovered). The engine can read the header later if it wants to skip them or flag them.
