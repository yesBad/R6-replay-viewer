# Unit 113: read-backs that never wait (exposure meter, sun-bounce relight)

Two synchronous trips to the GPU process were left in the frame loop:

- **The exposure meter.** Unit 46 moved the post chain's 1×1 meter read to a pixel-pack buffer and a fence,
  finished first thing in a frame (`engine/frameReadback.ts`). The fence check is free, but the read itself,
  `getBufferSubData`, is still a round trip in Electron's Chrome even after the fence has passed: the GPU process
  first runs everything queued before it. Spec 46's `readback` profiler section (that poll and nothing else) took
  up to 146 ms on real Chalet R04 under GPU load, and its long frames follow the load on the GPU.
- **The sun-bounce relight** (unit 60) read the reflective shadow map's 1×1 mip back with a plain `readPixels`
  in the middle of the relight, which waits for the whole 2048² RSM render and everything before it. A relight
  ran on every `setShadows` call, so a Target 60 fps `shadow` step (`shadowMax` 2048; in the ladder only when an
  `engine.experiment({ adaptive: { ladder } })` puts it there) or a shadow-size change relit the probes and took
  that stall with it.

## What changed

### The meter through occlusion queries (`meterQuery`)

Measured first, on the mock stress scene (spec 113): `getBufferSubData` of a 1×1 RGBA32F pack buffer whose fence
has passed costs **0.46–1.19 ms per read, up to 25–32 ms**. Chrome's shadow copies for read-usage buffers would make
it free, but they are not in effect in this build: the read is a round trip. Reading less often or with more
buffers in flight does not help (a ring of three pack buffers read one `getBufferSubData` per frame and tripled
the total).

Query results do not need a round trip: Chrome keeps them in shared memory and `getQueryParameter` only reads the
cached value (updated between tasks; the Target 60 fps controller's timer queries already rely on it). So the
meter value is sent as bits through occlusion queries (`engine/queryReadback.ts`):

- the meter texel (r = log2 luminance, g > 0 = valid) is quantised to 16 bits over [−64, 64) in log2 units, a step
  of 1/512 (the exposure differs by at most 1/1024 EV, 0.07 %, far below one 8-bit display step);
- for every bit a one-pixel draw into a private 1×1 target runs inside its own `ANY_SAMPLES_PASSED` query, its
  fragment discarded when the bit is 0; a 17th query carries the valid flag;
- `poll()` (first thing in a frame, before the fence reads) decodes the reads whose 17 results have arrived, in
  order; the meter issues one read per frame with up to three in flight (`QUERY_RING`).

The draws use their own program, vertex array and framebuffer, bound through three's state cache (framebuffer,
viewport, program, texture, scissor, culling), and the previous render target is put back, so three's view of the
GL state stays true. A lost context drops the objects; the next read makes them again.

Mock stress scene (spec 113, paused frame, four windows interleaved fence / query / query / fence):

| Read                     | Readings / s | ms per reading (CPU) | Longest single read | `meterLog2` |
| ------------------------ | -----------: | -------------------: | ------------------: | ----------: |
| fence + getBufferSubData |     8.8–20.5 |            0.46–1.19 |        24.8–32.1 ms |       −5.94 |
| occlusion queries        |        32–40 |            0.08–0.11 |      0.2 ms (poll)¹ |       −5.94 |

¹ The first query read also builds its program (one link-status check, 8–12 ms, once per pipeline).

A reading arrives every frame, one or two frames after it was metered, instead of every second or third frame.

### Camera cuts count readings (`meterQuery`)

After a camera cut (seek, new round, camera mode, followed player, a teleport) the adaptation snaps instead of
easing. That was 6 frames (`CUT_SNAP_FRAMES`: the read-back lag of ~2 frames plus margin), which means less as the
number of reads in flight or the frame rate changes. With `meterQuery` the snap lasts until the second meter
reading metered **after** the cut (`engine/cutSnap.ts`; `MeterReading.meteredAt`), at most 30 frames; without a
reading (low preset, overhead, post chain off) it keeps the 6 frames.

### The relight's mean albedo on the GPU (`bounceGpuAlbedo`)

Pass A of the relight reads the RSM's 1×1 mip itself (`textureLod` at level 11: mean(ρ·N·L) / mean(N·L), clamped
to 0.9, 0.3 without sunlit texels) instead of the CPU reading it back and passing a uniform: the same value, no
read-back, no stall. Toggling the switch queues a relight.

### A shadow-map size change no longer relights (exact, unconditional)

The relight renders its own 2048² RSM from the sun's shadow camera; it never reads the shadow map, so its result
does not depend on the map size. `setShadows` now marks the bounce dirty only when the sun shadow is turned on or
off, not on a size change (the Target 60 fps `shadow` step, the experiment and settings paths that re-apply the
size). A preset change still relights through `setQuality` (the post chain may have changed). A WebGL context
restore queues a relight explicitly (the relit atlas comes back empty).

### Read-back statistics

`engine.lighting` → `post.readback` (fence reads: issued, read, failed, ms inside `getBufferSubData` and the fence
checks, the longest) and `post.queryReadback` (query reads: issued, read, failed, most in flight, ms issuing and
polling). `lighting.bounce.run` numbers the relights, `lighting.bounce.gpuAlbedo` tells which path the last one took.

## Numbers on a real round

Chalet R04 (`Match-2026-11-25_20-06-26-22976` R04), master `d66d35b` + this branch, the shared Quadro P2200 under
the GPU lock.

**Spec 113, paused frame at 30 s** (fence / query / query / fence, 3 s each; two runs):

| Read                     | Readings / s | ms per reading (CPU) | Longest single read | `meterLog2` |
| ------------------------ | -----------: | -------------------: | ------------------: | ----------: |
| fence + getBufferSubData |    26.3–29.3 |           0.245–0.43 | **165.6, 243.9 ms** |       −5.27 |
| occlusion queries        |    54.3–55.3 |          0.058–0.074 |   0.1–0.2 ms (poll) |       −5.27 |

The same run's relight check: the relit probe tiles with the mean albedo read back and taken on the GPU are
bit-identical (6,912 values over 36 probe tiles of 6 volumes, largest 0.34 GI units, difference 0). A Target 60 fps
`shadow` step engaged under simulated GPU pressure (the map 4096 → 2048) and the relight count stayed at 4: no relight.

**Spec 46 hitches, `play` flow** (60 s of 1× play from the start, first person; switches through `R6_46_HEXP`,
drift-balanced old / new / new / old):

| Run  | Frames | `readback` section, mean ms / frame | Frames with that section > 2 ms (longest) | `post:meter` ms / frame | `gl:readback` long frames |
| ---- | -----: | ----------------------------------: | ----------------------------------------: | ----------------------: | ------------------------: |
| old1 |   2539 |                               0.456 |                              16 (36.1 ms) |                   0.064 |                         1 |
| new1 |   2249 |                               0.040 |                                         0 |                   0.128 |                         0 |
| new2 |   2371 |                               0.041 |                                         0 |                   0.133 |                         0 |
| old2 |   2386 |                               0.464 |                               12 (143 ms) |                   0.067 |                         1 |

The read-back stalls are gone: no frame spends more than 2 ms in the poll, and no GL read-back time is left in the
trace (`gl.readback` was 0.43 ms per frame on average, now nothing). The meter passes cost 0.065 ms more per frame
(they now run every frame); net −0.36 ms of main-thread time per frame.

The play flow's overall counts did not move beyond the run-to-run noise (frames over 50 ms: 5.5 % / 6.0 % old,
7.6 % / 5.9 % new; over 100 ms 23 / 23 old, 29 / 25 new; no frame over 250 ms in any run): its long frames are
`outside tick` (the GPU process and compositor, 94–108 per run) and `section:scene` (draw submission, 27–42), the
other units' work. Every section (scene, minimap, characters, audio) ran 8–13 % slower in new1 than in old1 and the
same again in old2: machine drift, not this change.

## Same look

Spec 86 on Chalet R04 (two interior and one exterior view, `R6_86_EXP={"new":{"meterQuery":true,"bounceGpuAlbedo":true},"same":{}}`;
each entry resets the experiment and the tune, which relights): against the shipped image, `new` differs by at most
1 level in any channel and in no pixel by more than 2, exactly as the repeat run `same` does. The adapted exposure
matches to the third digit (`adapt` 2165.83 / 90.06 / 51.10 against 2165.83 / 90.10–90.11 / 51.09–51.10; metered EV
the same). Spec 113 shows the meter reading identical to two decimals of log2 (−5.27 both ways, −5.94 on the mock
scene) and the relit probes bit-identical.

Spec 67 on two registered hub frames (`R6_67_ONLY=ch-garage,calypso-court`, the same `new` / `same` entries): the
adapted exposure and metered EV are the same in all three renders of each frame (Clubhouse garage `adapt` 765.737,
EV 0.22 → 1; Calypso court 547.131, EV 1.58 → 1.9). The garage renders differ by at most 1 level, like the repeat;
the court differs in 2 pixels of 1.44 M (by 6 and 19 levels, a single sparkle each), nowhere else by more than 2.
Spec 70 renders the same hub frames with other tune settings and was not run separately.

Both switches are therefore on by default.

## Switches and defaults

| Switch            | Default | What                                                                                    |
| ----------------- | ------- | --------------------------------------------------------------------------------------- |
| `meterQuery`      | on      | The exposure meter through occlusion queries, a reading per frame; cuts count readings. |
| `bounceGpuAlbedo` | on      | The relight's mean albedo taken on the GPU (no `readPixels`).                           |

`frameReadback` (unit 46) stays: with `meterQuery` off, or where the query program cannot be built, the meter
reads through the fence as before. The shadow-size change without a relight has no switch: the relight's output
is the same either way.

## Tests

- `engine/queryReadback.test.ts`: quantisation round trip within half a step, clamping, invalid texels; a CPU
  stand-in that runs the bit shader per draw: values come back through the queries, only from `poll()` once the
  results are in, query sets are reused, a lost context fails the reads and the next read rebuilds.
- `engine/cutSnap.test.ts`: the frame rule, the reading rule (readings metered before the cut do not count, a reading
  counts once), the fallback without a meter and the 30-frame cap.
- `engine/frameReadback.test.ts`: a throwing GL read still runs `fail` (else the meter stayed pending for good),
  a throwing callback does not stop the others.
- `e2e/113-readback.spec.ts`: mock and real (see above).

## Known gaps

- The GPU process still runs the meter's lum and mip passes and 17 one-pixel draws per frame (well under 0.1 ms
  of GPU time); the fence path metered every second or third frame.
- `lighting.bounceProbe` (e2e only) and `PostPipeline.readHdr` (unit 53, e2e only) still read synchronously.
- three's `readRenderTargetPixelsAsync` is still the minimap's fallback when its GPU-side copy cannot run.
