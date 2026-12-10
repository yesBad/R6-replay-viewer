# Unit 95: audio warm before the reveal, scrubbing that follows the drag

Before this unit, "audio ready" on the loading screen meant only that the sound map JSON had arrived. Nothing was decoded while the overlay held playback paused (`pump()` returned early when not playing), so the first cues after the reveal were fetched with a 200 ms lookahead and dropped as stale when the decode took longer than 50 ms. Scrubbing was a guess from the seek cadence (two seeks under 350 ms apart), and every app start converted the same WEMs again.

## What changed

| Where                                            | What                                                                                                                                                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `audio/warmWindow.ts`                            | `selectWarm()`: the media to decode for the cues at `t` — loops sounding at `t` first, then one-shots in `[t, t + 3 s]` nearest first, in the variant the scheduler will play; the head (loops + cues ≤ 0.35 s) |
| `audio/engine.ts`                                | warm job while paused, resume hold after a seek / scrub release / reveal, `setScrubbing()`, resume catch-up, context kept running under the overlay and during a drag, `warm` stats                             |
| `audio/index.ts`                                 | follows the store's `scrubbing` / `playing`; publishes the warm signal (`WarmPublisher`); decoded budget from `navigator.deviceMemory`                                                                          |
| `audio/warm.ts`                                  | the signal between audio and the loading screen: `getAudioWarm()` (audio → loading), `setAudioHold()` (loading → audio)                                                                                         |
| `audio/bufferCache.ts`                           | `cancelQueued()`: a moved window withdraws its loads that have not started                                                                                                                                      |
| `loading/stages.ts`, `loading/session.ts`        | the sound stage gates on the warm window ("Decoding sounds 12 / 40"); the session feeds it and sets the audio hold                                                                                              |
| `main/sound/diskCache.ts`                        | persistent cache of converted media, `<cache>/sound/decoded/<fingerprint>-d<decoder>/`, LRU with a size cap                                                                                                     |
| `main/sound/handler.ts`, `index.ts`, `budget.ts` | memory miss → disk → conversion (written back); memory caps scaled by `os.totalmem()`                                                                                                                           |

### Warm before the reveal

- While playback is paused (under the loading overlay, after a pause, during a drag) and the playhead has rested for 120 ms (`WARM_REST_MS`), the engine chooses the **warm window** at the playhead (`WARM_AHEAD_S` = 3 s, × speed up to 4×, at most 48 media) and requests every media of it at urgent priority. PLUG slice tables count too. Cues the speed policy or a muted bus would skip are left out.
- The **sound stage** turns into a gate while the window decodes: weight 1, real progress (`done / total`), detail "Decoding sounds 12 / 40", note "40 sounds ready in 1.4 s" once done. It never waits for a sound **bank build** (that stays in the background as before), waits at most 4 s per round for the sound map JSON (`SOUND_MAP_WAIT_MS`), and at most 6 s per round for the window, counted from the round's first window (`WARM_CAP_MS`, then "Continuing (n / m decoded)"; decoding goes on). Media that fail to load are not counted as ready ("9 sounds ready (3 unavailable)"). No WebAudio, no sound map, or no cues: the stage is done with the reason and never blocks. A finished warm stage latches like the other gates. A seek drops the window of the old position, so the stage never sees the old position as decoded.
- While the overlay holds playback for an attached round, the session sets the audio hold: the AudioContext is not suspended after 2 s idle (a `resume()` takes tens of ms, so the first cues would be late), and the end of the hold counts as a resume.
- At play the audio system pumps at once (it follows the store's `playing`), and a resume re-arms the cue cursor from where the clock started (the paused playhead), not from the time of the first pump: a cue due between `play()` and that pump still starts when it is at most `STALE_S` (50 ms) late. Before, the 25 ms tick lost such cues (the mock e2e lost the 69.92 s shot when revealed at 69.9 s). Loops are restored as they sounded at that same point, and the cursor starts the ones that began since (a loop is never started twice).

### Seek and scrub release: resume once the head is decoded

After a seek, a scrub release or the reveal, cue scheduling waits until the **head** of the window at the new time (loops sounding there and cues within 0.35 s, with their PLUG slice tables) is decoded, for at most 250 ms (`RESYNC_CAP_MS`, counted from the first resume attempt). Cues the playhead passes meanwhile are passed over (`warm.heldCues`), never started late, so there is a short clean silence instead of a scatter of stale drops. When the window was decoded while paused (or is cached), nothing waits (`warm.holds` stays 0).

### Scrubbing follows the drag

The engine follows the playback store's `scrubbing` flag (`beginScrub` / `endScrub`, kept by unit 100) instead of guessing from the seek cadence. The cadence rule (two seeks under 350 ms, silence until 300 ms after the last) is kept only as the fallback for keyboard seeks.

- **While dragging: quiet**, no grains. The duck goes to 0 (with `muteWhenScrubbing`), every voice fades out in 12 ms, loops clear, nothing is scheduled; the AudioContext stays running. When the playhead rests for 120 ms, the window under it is decoded, so the release usually finds it ready. A seek (each drag step, each keyboard tap) withdraws the previous window's loads that have not started, so taps never pile up a backlog in front of the final position. A withdrawn retry keeps its backoff.
- **Release:** the duck comes back over 30 ms, and cues resume at the final time under the resume rule above.
- **Why quiet, not grains.** A grain per drag position needs a decode at an arbitrary place in the round (a cold conversion in the sound worker for most of them), competing with the decode of the final position that the release needs; on a 4-core laptop it would stutter and still play a burst of fragments. The game has no scrub sound to match, `muteWhenScrubbing` defaults to on, and playback is paused during the drag (so with the setting off it is quiet as well). Quiet plus a warmed rest position gives the clean resume the release needs.

### Disk cache of converted media (main)

- **Layout:** `<asset cache>/sound/decoded/<install fingerprint>-d<DECODER_VERSION>/<kind>-<id>[.t].<ogg|wav|json>`. Media (Ogg / WAV) and PLUG slice tables; `.t` keeps the truncation flag, so `X-R6-Truncated` survives.
- **Key:** the install fingerprint (forge file names, sizes and mtimes, the asset service's `fingerprintOf`, read asynchronously and reused for 30 s) and `DECODER_VERSION` (bump when unit 15's codecs or `fallback.ts` change their output). Folders of another build or decoder version are removed when the cache opens. The sound worker keeps the forge and media index it opened for the session, so when the fingerprint changes while the app runs (a game patch) the disk cache turns off until the next start (`BuildPin`): nothing converted from the old index is filed under the new build. It lives under `sound/`, so the Sound cache size and "clear sound cache" include it.
- **Size:** 768 MB cap (`SOUND_DISK_BYTES`), LRU down to 90 % when over; recency is access order within a session and the file mtime across sessions (touched on a hit at most once a minute). Items over a quarter of the cap are not stored.
- **Safety:** atomic writes (temp + rename), leftover temp files removed, unreadable or empty files are misses. No install (mock, no game dir) = no disk cache.
- **Flow:** r6snd request → memory LRU → disk → sound worker conversion (written back, fire-and-forget).

### Memory caps for low-end machines

| Cache                                      | ≤ 4 GB RAM                    | ≤ 8 GB | more   | before |
| ------------------------------------------ | ----------------------------- | ------ | ------ | ------ |
| converted media LRU (main)                 | 64 MB                         | 128 MB | 256 MB | 256 MB |
| forge payload LRU (sound worker)           | 48 MB                         | 48 MB  | 96 MB  | 96 MB  |
| decoded buffers (renderer, `deviceMemory`) | 48 MB (≤ 2 GB) / 96 MB (4 GB) | 192 MB | 192 MB | 192 MB |

A miss in main costs a file read once the disk cache has the conversion. `navigator.deviceMemory` is capped at 8 by Chromium, so the renderer cannot tell 8 GB from 64 GB; unit 107 (hardware tiers) can pass a better number.

## Stats

`__r6test.call('audio')` adds `scrubDrag` and `warm`: `t`, `total`, `done`, `failed`, `complete`, `startedAt`, `doneAt` (the current window), `holds`, `holdMs`, `holdTimeouts`, `heldCues` (resume holds), `windows` (windows chosen). The loading hook's `sound` stage shows the gate.

## Switches and defaults

No `engine.experiment` switch: nothing here changes the image. The warm gate is always on and capped (4 s for the sound map, 6 s for the window, 250 ms per resume hold); the disk cache is on whenever a live install is used.

## Tests

- Unit: `warmWindow.test.ts` (selection order, variants, head and head PLUGs, cap, muted cues; decoded budget), `engine.test.ts` "warm window and resume" (paused warm, rest debounce, resume hold with and without the cap, drag rules, loading hold, resume catch-up, no doubled loop on a resume, a seek drops the old window, keyboard taps withdraw the left windows), `bufferCache.test.ts` (`cancelQueued`, backoff kept), `stages.test.ts` "sound warm window" (gate, latch, sound map wait, late map, no sound, failed media), `main/sound/diskCache.test.ts` (keys, round trip across instances, LRU across restarts, stale folders, misses, `BuildPin`, handler with disk: a restarted handler serves without the backend, truncation, PLUG tables, no scope).
- E2E mock `95-audio-warm.spec.ts`: reveal at 69.9 s — sound stage gated and done, window decoded and context running at the reveal frame, the 69.92 s shot scheduled at once, nothing late or dropped in the first second; drag 100 s → 124.3 s — quiet (duck 0, no voices, nothing scheduled), the rest position decoded during the drag, on release nothing from before 124.3 s, nothing late or dropped, the 125 s kill on time. Drop / lateness checks are skipped when the main thread stalled > 150 ms in that window (other workers load the machine), since dropping stale cues during a stall is the intended rule.

## Measurements

**Mock** (`95-audio-warm.spec.ts`, reveal at 69.9 s after a 2.5 s mock parse, `%TEMP%\r6-e2e\95\mock.json`):

- The sound stage gated the reveal for 3.2 s ("5 sounds ready in 1.5 s"). At the reveal frame the context was running and the window at 69.9 s was complete (5 / 5); nothing had been scheduled under the overlay.
- The first cue (the 69.92 s shot) was scheduled on the reveal frame and sounded 20 ms later, lead −19 ms (inside the 40 ms output latency of `play()`). On master this cue was lost: the first pump ran after it and re-armed past it.
- Drag 100 s → 124.3 s: duck 0, no voices, nothing scheduled; the 124.3 s window was decoded during the rest. After the release, nothing from before 124.3 s, no late or dropped cue, the 125 s kill on time; no resume hold (`warm.holds` 0).

**Real, Villa R04** (`Match-2026-11-26_21-21-48-3440-R04`, seek 60 s, autoplay; `R6_95_*`, private cache under `%TEMP%`). These ran while 15 other workers loaded the machine (CPU 76–97 %, ~80 Electron processes): the map took 8.7–20.7 min to load and the renderer ran at 0.4–0.9 fps after the reveal, so lateness counts after the first frames are the stale rule at work, not a result. What the runs do show:

| at the reveal   | master (before)                                                  | branch (after, 2nd start)                                                                                          |
| --------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| AudioContext    | `suspended` (idle under overlay)                                 | `running` (audio hold)                                                                                             |
| decoded buffers | 0                                                                | 48 (the warm window at 60 s, complete)                                                                             |
| first cue       | none (playhead already at 154.7 s at the reveal; not comparable) | the 60.10 s M762 shot, scheduled on the reveal frame, lead +54 ms                                                  |
| sound stage     | background, never waited                                         | gated, capped at 11.2 s ("Continuing (0 / 48 decoded)"); the window finished in the background long before the map |

- **Disk cache.** The first branch start converted and wrote 50 files (0.98 MB) for the window at 60 s. The second start found them (same `<fingerprint>-d1` folder) and served the window from disk: 48 of the 50 files were touched (hit) during that run, none rewritten. After the second run's playback the folder held 107 files (3.56 MB).
- Under this load even disk hits trickled in over four minutes (renderer and main process saturated), which is why the 6 s cap let the reveal go on at "0 / 48": the cap is what keeps sound from ever holding the reveal on a slow machine.

**Real, Villa R04, quiet machine** (integration batch, 2026-12-10; master `2cd8b63` against the integration branch,
two runs each, interleaved, each from a hard-linked cache copy without decoded sound):

| After the reveal           | master                                          | integration                           |
| -------------------------- | ----------------------------------------------- | ------------------------------------- |
| AudioContext at the reveal | `suspended`, 0 buffers                          | `running`, 42 buffers decoded         |
| First cue sounds           | 5.0 s, 5.7 s after the reveal                   | on the reveal frame (0 ms, both runs) |
| Next 8–16 s                | 33 and 27 cues: 7 and 3 late, 27 and 10 dropped | 13 and 13 cues: none late or dropped  |
| Ready                      | 37 s, 49 s (sound never waited for)             | 69 s, 73 s                            |

Ready includes unit 93's Equipment stage as well as the sound stage; spec 90 times the stages separately.

## Known gaps

- A seek **while playing** to a cold region still waits up to 250 ms (cues in that time are passed over); only a pause, a drag rest or the cache avoids it.
- The warm window covers 3 s at the start time; a cue later than that, whose conversion is cold, can still be late on its first play (the 8 s prefetch usually covers it).
- The disk cache is keyed on the live install only (the sound path reads the live install); a per-build key is needed if sound for other builds is added.
- The renderer budget uses `navigator.deviceMemory` (capped at 8 GB by Chromium).
