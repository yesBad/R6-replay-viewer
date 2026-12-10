# Unit 102: performance overlay and Target 60 fps for CPU and GPU

Three things for slower machines, none of which changes the image by default:

- a **performance overlay** (Settings › Graphics › Performance overlay, or `F3`): fps, frame times, CPU and GPU
  ms, draws, triangles and the Target 60 fps state;
- **Target 60 fps** (`render.dynamicResolution`, still **off by default**) now walks a ladder of CPU and GPU
  steps, not only the render scale (unit 46). It tells CPU-bound from GPU-bound frames, steps down one change at a
  time, steps back up when there is headroom, and remembers steps that did not help;
- a **one-time banner** offers Target 60 fps when playback at full quality stays below 55 fps:
  "Playback is running at N fps. Enable Target 60 fps?" with **Enable**, **Not now** and **Don't ask again**.

Code: `engine/AdaptiveQuality.ts` (statistics, classifier, ladder, controller), `engine/DynamicResolution.ts`
(the GPU timer query and the render scales), `engine/Engine.ts` (`applyOverrides`, the GI-off swap, hooks),
`hud/PerfOverlay.tsx`, `player/PerfPrompt.tsx` and `player/perfPromptRule.ts`.

## Performance overlay

- **Settings › Graphics › Performance overlay** (`render.perfOverlay`, off) and the hotkey **`F3`** (`hud.perf`,
  rebindable) show it at the top left of the 3D view, under the minimap when the minimap is shown.
- Four lines, over the last 2 s of frames:

  ```
  48 fps · 20.4 ms p50 · 41.3 p99
  CPU 14.2 ms · GPU 17.9 ms
  1,162 draws · 4.21 M tris
  3D 83 % · GPU-bound · MSAA off (+2)
  ```

  The CPU figure is the engine's tick (p50); the GPU figure is the p50 of the `EXT_disjoint_timer_query_webgl2`
  timer (`GPU …` while the first query is pending, `GPU n/a` without the extension). The last line shows the
  render scale and either `Target 60 off`, or the controller's state (`at target`, `GPU-bound`, `CPU-bound`)
  and its latest step, plus the count of the others.
- The fps figure is green at 55 fps and above, amber at 40 and above, red below 40.
- It updates 4 times a second by writing text into the DOM: there is no React render per frame or per update.
- Frames are measured only while something asks for them: the overlay, the banner's check, or Target 60 fps on
  (`perfWatch`). With all three off, nothing runs per frame.
- The frame window is a 256-entry ring buffer of the rAF interval, CPU tick and GPU ms (no allocation per
  frame); its percentiles are nearest-rank, so the p99 catches a single hitch.
- Draws and triangles come from the renderer's counter for the main view, its shadows and post passes. The
  minimap, drawn during the systems' update before the counter resets, is not counted.

## Target 60 fps: the controller

### What it measures

Per frame: the rAF interval, the CPU tick (the engine's `tick`, `frameMs`) and the GPU ms from one
`TIME_ELAPSED` query (`GpuFrameTimer`, read a few frames late). The controller keeps the **median** of the last
32 samples since its last change. Medians shrug off a hitch, such as a texture upload or a GC pause, so one slow
frame cannot trigger a step. The timer query is skipped while `engine.profile` or `drawStats` use the timer. A
gap over 1 s (hidden window, debugger) is not a frame.

### Classification

The timer counts CPU starvation as GPU time. So the GPU is blamed only when its median is above 15.5 ms **and**
more than 2 ms above the CPU tick (`classify`):

| Bound | When                                                                                                                                             |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| GPU   | GPU ms > 15.5 and > CPU ms + 2. Without a timer: the interval is over budget × 1.1 (below 54.5 fps) and the CPU tick under 60 % of the interval. |
| CPU   | Not GPU-bound, and either the interval is over budget × 1.1 with the CPU tick at 70 % of it or more, or the CPU tick is over 16 ms on its own.   |
| none  | Neither: at target, or held back by something outside the engine (a display below 60 Hz, another app).                                           |

Under a learned interval cap (see [Hysteresis](#hysteresis)), "slow" means slower than the cap, and the 15.5 / 16
ms thresholds scale by cap / 16.7 ms.

### The ladder

`QUALITY_STEPS` holds every step and `DEFAULT_LADDER` gives their order. Each step has a kind (the bound it
helps), an expected factor (the share of that kind's ms left after it) and an `apply` that writes into
`QualityOverrides`. Under GPU pressure the controller engages the first free GPU step; under CPU pressure, the
first free CPU step.

| Order | Step           | Kind | Changes                                                                                                        | Factor   | Gain check |
| ----- | -------------- | ---- | -------------------------------------------------------------------------------------------------------------- | -------- | ---------- |
| 1     | `scale11`      | GPU  | 3D render scale 11/12 (the FSR1 RCAS upscale of unit 46)                                                       | (11/12)² | yes        |
| 2     | `scale10`      | GPU  | 10/12                                                                                                          | (10/11)² | yes        |
| 3     | `msaa`         | GPU  | MSAA off (×4 costs 4–5 ms on real maps, unit 46)                                                               | 0.8      | yes        |
| 4     | `scale9`       | GPU  | 9/12                                                                                                           | (9/10)²  | yes        |
| 5     | `ssao`         | GPU  | SSAO off                                                                                                       | 0.95     | no         |
| 6     | `scale8`       | GPU  | 8/12 (two thirds, the floor)                                                                                   | (8/9)²   | yes        |
| 7     | `gi`           | GPU  | Light-probe GI off in the main view                                                                            | 0.8      | yes        |
| 8     | `minimap`      | CPU  | Minimap refresh 33 → 66 ms                                                                                     | 0.97     | no         |
| 9     | `charAnimRate` | CPU  | Unit 103's animation rate: players under 64 / 32 px posed every 2nd / 4th frame (registered by the characters) | 0.95     | no         |
| 10    | `prepass`      | CPU  | Foliage / chunk depth pre-pass off (−130–600 draws; no look change)                                            | 0.9      | yes        |
| 11    | `draw300`      | CPU  | Draw distance capped at 300 m (the setting's own value when lower)                                             | 0.9      | yes        |
| 12    | `draw200`      | CPU  | 200 m                                                                                                          | 0.9      | yes        |
| —     | `shadow`       | GPU  | Shadow map 2048 (registered, not in the default ladder)                                                        | 0.97     | no         |

- A step the preset does not have is skipped (`available`). The scale steps and MSAA need the post chain (medium
  and up), SSAO a preset with SSAO (high, ultra). On low, only GI and the CPU steps remain.
- The render scales go in order: a scale is available only while the one above it is engaged, since its factor is
  against that scale. When 11/12 is remembered as useless, the ladder goes on with MSAA, not 10/12.
- **GI off** must not recompile programs: changing the lighting shader config rebuilds every program (the
  program gate). So the step zeroes the `r6GiCount` uniform during the main camera's render only, and the render
  wrapper puts it back afterwards. Cached minimap tiles keep their GI.
- **Shadow map** is registered but not in the default ladder. The sun's shadow map is static (rendered once per
  map), so a smaller map saves next to nothing per frame and costs a re-render hitch on each change.
  `experiment({ adaptive: { ladder: [...] } })` can add it.
- **Animation rate** (`charAnimRate`, integration batch): the characters register unit 103's switch with
  `registerQualityStep(ANIM_RATE_STEP, { after: 'minimap' })`. Engaged, it sets `extra.charAnimRate`, which the pose
  skip reads (`animRateOn`); the `engine.experiment` switch is left alone, and the step is not offered while that
  switch is on. No gain check: the saving depends on how many players are small on screen.
- **Pre-pass off** saves CPU (draws) and costs GPU: it is a CPU step and has a gain check, so when the frame turns
  GPU-bound after it, the GPU steps follow and the CPU headroom releases it.

### Hysteresis

- **One change at a time.** After any change the controller drops 8 frames (reallocated targets, uploads),
  clears its medians and waits for 20 fresh samples (half of them with a GPU time when the timer works) before the
  next decision. A step down also waits 0.6 s after the last change; the medians of those 20 samples are what has
  to show the pressure.
- **Gain check.** The frame cost is the larger of the CPU and GPU medians (the interval without a GPU timer). After
  a step with a gain check (and after every step without a GPU timer), the controller compares the cost with the
  cost before the step. A step that saved less than half of what its factor promised gives **no gain**. So does a
  step taken while frames were slow that moved the interval by less than 3 % (**flat**: it saved nothing that shows
  in the frame rate). Such a step is released and **remembered**: it is skipped for 12 s, doubling on every
  repeat up to 120 s. The ladder moves on to the next step of that kind. This is how a triangle-bound frame stops
  wasting the render scale. A seek, round change or loading screen right after a step drops its pending check,
  since it would compare two different views.
- **Interval cap.** Two flat steps in a row mean the interval is held outside the engine: a display under 55 Hz,
  or other programs. The controller learns that interval as a cap (`capIv` in the stats). Only frames slower than
  the cap count as slow, and the ms thresholds scale with it, so it stops cycling steps that cannot help. Frames
  10 % faster than the cap forget it.
- **Up.** With no pressure, the controller looks at the engaged steps newest first, per kind (never the kind
  that is under pressure). It predicts that kind's ms without the step, dividing by the measured factor (when
  measured in the last 30 s) or else by the expected one. It releases the step when the prediction is under
  13 ms (GPU) or 11 ms (CPU). The up hold is 2.5 s, doubled each time the step comes back within 5 s of its
  release (a return), up to 40 s. A release that holds 30 s resets the count. That and the memory make
  it settle instead of oscillating.
- **Probes.** The timer counts CPU starvation as GPU time, so a GPU reading within 2 ms of the CPU tick does not
  show how much GPU work there is. An engaged GPU step is then released as a probe once its up hold has passed.
  Without the extension, a GPU step is released as a probe when the frame rate is at the target. If the pressure
  comes back, the return doubles the next hold.
- **Released / paused:** the steps are released on a quality preset change, on a shadow on / off change and on a
  map change. Seeks, round changes, the loading screen and `engine.bench` only clear the medians, because their
  first frames are no measure. Turning the setting off releases every step.

### Applying the steps

The controller folds the engaged steps into `qualityOverrides.current`. `Engine.applyOverrides` applies only
the fields that changed:

- `post.setRenderScale`;
- `post.configure` for MSAA / SSAO over the preset's post settings, keeping the exposure meter's targets and last
  reading (`keepMeter`, as the render scale does), so there is no exposure blip at a step;
- `setShadows` (map size);
- `setFoliagePrepass(0)`, with the previous mode saved and restored;
- `minimapTuning.interval`, saved and restored;
- the draw distance through `effectiveDrawDistance` in the map system.

GI is read by the render wrapper. A step that changes writes the preset's value (or the value from before the
step) over any `engine.experiment` switch for the same thing. For A/B runs of those switches, keep Target 60 fps
off.

### Adding steps (unit 103 and later)

```ts
import { qualityOverrides, registerQualityStep } from '../engine/AdaptiveQuality';

const off = registerQualityStep(
  {
    id: 'charAnim30',
    kind: 'cpu',
    label: 'Anim 30 Hz',
    factor: 0.9,
    apply: (o) => {
      o.extra.charAnimHz = 30;
    },
  },
  { after: 'minimap' }, // else: the end of its kind
);
// read it where it applies: qualityOverrides.current.extra.charAnimHz
```

A step that is unregistered while engaged is released with the reason `unknown`. A step registered with a built-in
id replaces it until unregistered.

## The prompt

`perfPromptRule.ts` (pure) and `PerfPrompt.tsx`. The check runs every 500 ms over the overlay's 2 s window:

- **Eligible:** Target 60 fps is off, the prompt has never been answered (`render.targetFpsPrompt` unset), and it
  was not put off this session.
- **Active:** playing (not paused, not scrubbing, not ended), the loading screen gone, the window visible and
  focused, and 3 s past the last seek, scrub, round, view, followed player or play state change. Inactive time
  holds the count.
- **Slow:** at least 8 frames in the window, fps under 55, **and** the engine busy: the CPU tick p50 or the GPU p50
  at 70 % of the 60 fps budget (11.7 ms) or more. A 50 Hz display or a frame rate held back by another app
  gives no prompt, since Target 60 fps could not help.
- Slow time adds up; fast time takes it back 1:1, so a short recovery does not restart the count. At **20 s** the
  banner shows the mean fps of the slow samples.
- **Enable:** `render.dynamicResolution: true`, `render.targetFpsPrompt: 'enabled'`. **Don't ask again:**
  `targetFpsPrompt: 'never'`. **Not now:** hidden until the app restarts, nothing stored. Either stored answer
  ends the prompt for good, even if Target 60 fps is later turned off.

## Defaults and switches

| Setting / switch                                      | Default | Notes                                                                                                                                                            |
| ----------------------------------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `render.dynamicResolution` (Target 60 fps)            | off     | The user's call: the image only changes when they enable it (directly or from the banner).                                                                       |
| `render.perfOverlay`                                  | off     | Additive setting; `F3` toggles it.                                                                                                                               |
| `render.targetFpsPrompt`                              | unset   | `'enabled'` / `'never'` once answered.                                                                                                                           |
| `engine.experiment({ dynres })`                       | setting | The controller on / off for A/B (`reset` returns to the setting).                                                                                                |
| `engine.experiment({ adaptive: { ladder, tuning } })` | —       | A ladder as step ids (`null` = default) and `ADAPTIVE_TUNING` overrides; `reset` restores both.                                                                  |
| Hook `engine.adaptive`                                | —       | `{ simulate: { gpuMs?, cpuMs? } \| null, setting?, reset? }`: simulated full-quality ms, scaled by the engaged steps' factors; returns the state, steps and log. |
| Hook `engine.dynres`                                  | —       | Kept for unit 46's specs: `simulateMs` is `simulate.gpuMs`.                                                                                                      |
| Hook `engine.perf`                                    | —       | The overlay's numbers; `{ simulate: { fps, frameP50, cpuP50, gpuP50, … } \| null }` replaces them (the prompt's e2e).                                            |
| Hook `perfPrompt`                                     | —       | `{ tuning?, reset? }`: the prompt's tuning (shorter sustain in e2e) and state.                                                                                   |

## Measurements

**Real rounds on a quiet machine** (integration of #47 to #64, 2026-12-09; Quadro P2200, a display at 54 Hz,
so 54 fps is the ceiling). Spec 102 `-g "real round"`, Target 60 fps off / on / off / on on the same played
segments, means of the two runs per arm:

| Round         | Segment        | Off: fps mean / p10 | On: fps mean / p10 | Steps engaged while on                                                  |
| ------------- | -------------- | ------------------- | ------------------ | ----------------------------------------------------------------------- |
| Chalet R04    | 30 s, fpv      | 44.9 / 27.8         | 47.3 / 40.1        | minimap, charAnimRate, prepass, draw300, draw200, msaa, scale11         |
| Chalet R04    | 30 s, overhead | 53.2 / 54.0         | 54.8 / 54.2        | charAnimRate, ssao, draw200, draw300                                    |
| Chalet R04    | 60 s, fpv      | 38.0 / 27.5         | 38.8 / 27.3        | minimap, charAnimRate, draw200, draw300                                 |
| Chalet R04    | 60 s, overhead | 43.2 / 27.6         | 47.0 / 27.8        | charAnimRate, prepass, draw300                                          |
| Clubhouse R03 | 30 s, fpv      | 38.2 / 27.5         | 42.8 / 27.4        | minimap, charAnimRate, draw300, prepass, ssao, scale11, scale10, scale9 |
| Clubhouse R03 | 30 s, overhead | 26.7 / 22.8         | 27.3 / 22.9        | charAnimRate, prepass, draw200                                          |
| Clubhouse R03 | 60 s, fpv      | 29.9 / 22.6         | 32.1 / 27.1        | minimap, charAnimRate, draw300, draw200                                 |
| Clubhouse R03 | 60 s, overhead | 28.9 / 27.4         | 29.6 / 27.4        | charAnimRate                                                            |

While playing, Target 60 fps raised the mean frame rate in every row (+0.6 to +4.6 fps); p10 rose in two rows and
stayed within noise elsewhere (the drops are vsync multiples: 27 fps is two 54 Hz refreshes).

Paused (spec 46, the same rounds at High, 30 / 60 / 90 s), it does not help on this display. The paused views
already run at the 54 Hz cap, and an interval of 18.5 ms is over the 18.3 ms threshold (budget × slack), so every
frame counts as slow until the controller learns the cap. On Chalet it engaged minimap, charAnimRate, draw200,
prepass and msaa, found two steps flat, learned `capIv` 18.65 ms and had released every step by 90 s (up to 30
changes in the run). Against Target 60 fps off, the churn cost fps p10 in Chalet's fpv (53.3 → 47.5) and
follow (53.2 → 48.9) views. Clubhouse and Villa, which are below the cap, moved by ±3 fps p10 either way, about
the runs' noise. Target 60 fps stays off by default; the banner offers it when frames stay slow.

The earlier runs (before the merge) shared the machine with the parallel units' e2e suites (35–81 Electron
processes, the GPU at 92 %) and drew 0.1–6 fps. What they show:

- On real rounds the controller gets CPU ticks and GPU timer readings and acts on them. Examples: `scale11` on
  Chalet's overhead (GPU-bound, 67–104 ms GPU); `scale11`, then `draw300` on Clubhouse's overhead when the CPU
  tick (71 ms of a 129 ms interval) became the limit.
- It does not thrash: at most two changes in a 25 s pass. Frames over 1 s apart are skipped as gaps, as for a
  hidden window.
- The mock e2e checks that measured frames (no simulation) reach the controller.

The size of each step's saving comes from unit 46's measurements on these rounds. The render scale alone took
Clubhouse R03 30 s fpv from 27.2 to 35.3 fps (GPU p50 32.9 → 26.6 ms). MSAA ×4 costs 4–5 ms of GPU. The pre-pass
costs 130–600 draws and 1–3 ms of CPU, and saves up to 10 ms of GPU on Chalet.

## Tests

- Unit: `AdaptiveQuality.test.ts` covers:
  - classification: timer, no timer, starvation, a learned cap;
  - the gain check: cost, flat intervals, steps below the noise, no timer;
  - `decide`: down, up, memory, holds, starvation and no-timer probes, the render scales' order, unknown steps;
  - ladder registration and order, `effectiveDrawDistance`, `MedianRing`;
  - the controller walking GPU, CPU and mixed loads down and back up, flat steps learning a cap and forgetting it,
    no-gain memory doubling, a disturbance dropping a pending gain check, hitch robustness, gaps, measuring only
    when watched, and `PerfWindow` percentiles.

  `DynamicResolution.test.ts` covers the GPU timer (fake GL). `perfPromptRule.test.ts` covers the banner trigger:
  eligibility, inactive time, the busy rule, decay and sustain. `PerfOverlay.test.ts` covers the lines and bands.
- e2e `24-engine` "Target 60 fps": simulated GPU ms walk the GPU steps down (scale to 2/3, MSAA off) and back to
  full quality; simulated CPU ms walk the CPU steps (minimap 66 ms, pre-pass off, draw 300 / 200 m) without
  touching the render scale; turning it off restores the minimap interval and the pre-pass.
- e2e `20-design-system` "settings": the overlay switch is off by default and persists.
- e2e `102-perf-overlay` (mock): F3, the overlay's lines and refresh, the Target 60 fps line, and measured frames
  (nothing simulated) reaching the controller; the banner never counts paused playback, shows with simulated slow
  frames, and Not now, Don't ask again and Enable work and persist. With `R6_REAL=1`: the real A/B above. The
  real test keeps its window on top: a test window behind others gets about one frame a second (Chromium's
  occlusion tracking), which the controller skips as gaps.

## Known gaps

- The CPU ladder is short: unit 103's animation rate (`charAnimRate`, after the minimap) is its fourth step.
- The banner's 20 s counts only while the window has focus. A user who watches with the window unfocused (a second
  monitor) is never asked.
- MSAA and SSAO changes reconfigure the post chain: one frame of reallocation per change, as with the render
  scale.
- Each decision needs 20 fresh samples after 8 settle frames. At 3 fps that is about 10 s per step, so a very slow
  machine takes minutes to walk the ladder.
- On a display under 55 Hz the controller treats the display cap as slow frames until two flat steps teach it the
  cap: about a minute of engaging and releasing steps on Chalet, which costs fps p10 while paused. Reading the
  refresh rate up front (an idle rAF interval) would avoid it. (Unit 150 does: `RefreshEstimate`, see
  [150](150-timeline-hud.md).)
