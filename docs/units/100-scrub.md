# Unit 100: scrubber and timeline controls

Branch `batch/100-scrub` (from `master` 2cd8b63). Goal: a timeline that stays smooth while dragging and
playing, with the controls a replay viewer needs (frame step, event jumps, a wider speed range), and no
per-frame React work in the control bar.

## What changed

All files are under `apps/desktop/src/renderer/src/features/player/` unless noted.

### The playhead follows the exact clock (`displayClock.ts`)

- Before: the playhead, the progress fill and the elapsed time read the store's `time`, published every
  100 ms, so the playhead moved in 10 Hz steps while playing, and every step re-rendered the whole
  control bar.
- Now one shared rAF loop reads `displayTime()` (the queued drag target, else `playbackClock.getTime()`)
  and writes the DOM through refs: `transform: scaleX(f)` on the fill and `translateX(f·100%)` on a
  full-width box that ends at the playhead. Transforms only: no layout, no React render.
- The loop runs only while playing or scrubbing. Paused, a seek updates the store synchronously, and the
  store subscription pushes the new time once. Listeners run only when the time changed. The elapsed
  readout (`ElapsedText` in `ControlBar.tsx`) writes its text only when the displayed second changes.
- The 10 Hz store publish is unchanged for the rest of the UI.

### Coalesced seeks (`seekCoalescer.ts`)

`SeekCoalescer` keeps a scrub or a held key to at most one seek per animation frame:

- The first request since the last frame seeks at once, so the engine sees it in the frame it is about
  to draw. A drag that delivers one pointer move per frame (Chromium's rAF-aligned input) gets no added
  latency.
- Later requests in the same frame only replace the pending target, and the next frame applies it
  (latest wins). Relative requests (`pushBy`, held arrows, frame steps) add to the pending target, so no
  step is lost.
- `flush()` applies a pending target now: the pointer release always lands exactly on the pointer.
- The engine requests its next frame at the start of its own rAF callback. The coalescer's callback is
  requested later, from an input event, so it runs after the engine's tick in the same frame. "Since the
  last frame" is therefore "since the engine last read the clock".
- A seek from anywhere else (round load, launch options, the test hooks) drops the pending target, and a
  target queued for another round is never applied.
- `beginScrub` / `scrubTo` / `endScrub` and the `scrubbing` flag are unchanged (units 95 and 101 read
  it). The scrubber calls `uiSeek.push` between `beginScrub` and `endScrub`, flushes before `endScrub`,
  and ends the scrub when it unmounts mid-drag (R, a round switch), so `scrubbing` cannot stick.
- `uiSeek.enabled = false` (test hook `scrub.trace({ coalesce: false })`) restores the old one seek per
  move, for A/B runs in one build. Coalescing does not change the image, so it is not an
  `engine.experiment` switch; it is on by default.

### Control bar work per tick (`ControlBar.tsx`, `uiScene.ts`)

- The bar itself no longer subscribes to `time`, and `getSceneAt` is no longer called on every render.
- `uiSceneAt(round, t)` memoises the snapshot per round (WeakMap, so a closed round is not kept alive) by
  10 Hz time and player-names version. The bar's parts subscribe to the primitive values they show:
  - the round clock re-renders when its text changes (once per displayed second), the phase and the
    defuser accent when they change;
  - the player selector when a player's operator, life, DBNO state or name changes (`playersSignature`);
  - the device-view hint on the camera buttons when it flips. The camera buttons are their own
    component, mounted only while the bar is shown, so a hidden bar builds no snapshot.
- The marker layer is a memoised component that re-renders only when the round, the names or the
  hovered marker change. Hover updates are batched to one per frame. A drag measures the scrubber once,
  on press.

### Markers (`markers.ts`, `Scrubber.tsx`)

- New marker kinds: **DBNO** (short tick in the downer's team colour, "Down · A → B") and **gadget
  deployments** (small dots below the line, from `gadget` events with `action: 'deploy'`, labelled from
  the event's gadget or the device track's kind: Drone, Camera, Black Eye, otherwise Gadget). Throws
  (grenades) and the defuser's own deploy are not marked: the plant marker covers the defuser.
- Real rounds have many deployments (Chalet R04: 29 gadget markers out of 44; Clubhouse R02: 17), mostly
  unnamed and in the prep phase. They are therefore a low-priority lane: the hover snap prefers any
  event marker in reach, previous / next event skips them, and a click near one seeks to the click.
- `nearestMarker` is a binary search plus a scan of the markers in reach. A unit test checks it against
  the linear scan on 2,000 queries.
- **Click a marker to jump**: a press on the event marker the tooltip shows, released within 4 px
  (`DRAG_PX`), seeks to `MARKER_LEAD_S` = 2 s before the event, without a scrub. The tooltip says so
  ("1:10 · click: from 1:08"). Moving further scrubs as usual.

### New controls (`transport.ts`, `hotkeys.ts`, `packages/shared/src/contracts/hotkeys.ts`)

Six additive `HotkeyAction`s with defaults, rebindable through `setKeymap` like the others, with key
labels in `input/keymap.ts`:

| Action                                         | Default   | What                                                                     |
| ---------------------------------------------- | --------- | ------------------------------------------------------------------------ |
| `playback.frameBack` / `playback.frameForward` | `,` / `.` | Pause, then step `FRAME_STEP_S` = 1/60 s. Repeats while held.            |
| `playback.prevEvent` / `playback.nextEvent`    | `↑` / `↓` | Previous / next event marker, landing 2 s before it. Repeats while held. |
| `playback.slower` / `playback.faster`          | `-` / `=` | One step down / up `SPEED_LADDER` 0.25, 0.5, 1, 1.5, 2, 4×.              |

- ↑ / ↓ follow video editors (previous / next edit point). The free camera moves with W A S D and
  Z / X, so the arrows are free in every view.
- `K` keeps the in-game cycle 0.5 → 1 → 1.5 → 2. `stepSpeed` stays at the ends; a speed outside the
  ladder (8× from settings) never steps the other way.
- **Previous / next** (`adjacentEventTime`): next is the first jump target after now. An event less than
  2 s ahead has its target behind now, so it counts as the current one and is passed (play on to see
  it). Previous restarts the current event when more than `PREV_GRACE_S` = 1 s into it, and otherwise
  goes to the event before, even when two events are close together. Previous with nothing before goes
  to 0:00.
- A key press seeks at once. Its auto-repeats go through the coalescer: one seek per frame at most,
  adding up.
- Control bar: previous / next event buttons on either side of rewind and play (`xl` and up, so the
  1100 px layout is unchanged), and the wheel over the speed button steps the ladder, one rung per
  100 px of wheel delta (one mouse notch), so a touchpad gesture does not jump from 0.25× to 4×.

## Measurements

All runs below are on a shared VM that was heavily loaded at the time (CPU ~90 %, up to 70 Electron
processes from parallel work). The frame gaps are therefore many times what a free machine shows, and
they swing run to run by more than any difference between modes. The seek counts per frame do not
depend on load, so they are the result to read. "Off" is the coalescer switched off in the same build
(`scrub.trace({ coalesce: false })`), which is master's one seek per pointer move.

### Mock round (`100-scrub.spec.ts -g mock`), off / on interleaved, 2 drags each

| Drag                                       | Moves   | Seeks per drag | Most seeks in a frame | Frames with 0 / 1 / 2 / 3+ seeks      | Frame gap p50 |
| ------------------------------------------ | ------- | -------------- | --------------------- | ------------------------------------- | ------------- |
| mouse (Playwright, ~1 move per frame), off | 100     | 101            | 3                     | 43 / 93 / 1 / 2 and 29 / 99 / 1 / 0   | 168–202 ms    |
| mouse, on                                  | 100     | 101            | 1                     | 30 / 101 / 0 / 0 and 28 / 101 / 0 / 0 | 222–259 ms    |
| burst (~4 ms synthetic moves), off         | 236–261 | 237–262        | 77                    | 4 / 0 / 1 / 5 and 4 / 0 / 0 / 6       | 128–218 ms    |
| burst, on                                  | 243–249 | 7              | 1                     | 2 / 7 / 0 / 0 and 2 / 6 / 0 / 0       | 222–351 ms    |

- Every drag: the playhead on the pointer mid-drag (0 px off; the check allows 3), the release exact
  (error 0), no seek from anywhere else (`foreign` 0).
- An earlier, less loaded run: burst off up to 60 seeks in one frame (219 per drag), on 23 per drag and
  never more than one per frame; frame gap p50 75 ms in both modes.
- Playing, sampled every animation frame for 1 s: the playhead was at a new position on every frame (5
  of 5 at this load, 7 of 7 earlier), where the 10 Hz `time` moves it at most 10 times a second.

### Real round (Chalet `Match-2026-11-25_20-06-26-22976` R04), off / on interleaved, 2 drags each

Same app and build, 31 Playwright moves from 10 % to 90 % of the bar, then the release at 60 %:

| Coalescer | Seeks per drag | Most seeks in a frame | Frames with 0 / 1 / 2 / 3+ seeks | Frame gap p50 | Engine tick p50 |
| --------- | -------------- | --------------------- | -------------------------------- | ------------- | --------------- |
| off       | 32, 32         | 7, 5                  | 33 / 19 / 3 / 1, 30 / 17 / 2 / 3 | 1.8 s, 2.5 s  | 1.3 s, 1.8 s    |
| on        | 32, 32         | 1, 1                  | 41 / 32 / 0 / 0, 51 / 32 / 0 / 0 | 2.3 s, 1.5 s  | 1.8 s, 1.5 s    |

- At this load the real round took about 35 minutes to load and drew about one frame every 1.5–2.5 s.
  Playwright moves then pile up between frames (they wait for the input ack, not for a frame). Off, each
  one seeks: up to 7 seeks went into one frame. On, never more than one, and the release still landed
  exactly (error 0 in all four drags).
- Frame times: no conclusion is possible at this load. The two modes overlap completely, and the
  engine tick (1.3–1.8 s p50) is the machine, not the seeks.
- A full launch-to-launch A/B against a master build on the real round was not completed: both
  attempts (one per build) timed out while the round loaded. The off / on runs above share one
  loaded app instead. They compare the seek paths; the display-clock and control-bar changes are
  not switchable.
- One interrupted run (killed by its time limit mid-drag) counted a frame with 3 seeks with the
  coalescer on. The trace then counted every seek without telling their sources, so the extra seeks
  could not be attributed. The hook now reports `foreign` seeks. The mock runs since then had none.
  The four real drags above came before the field existed; with the coalescer on, they never put
  more than one seek in a frame.

## Tests

Unit (`R6_WORKER=1 bun run test`):

- `features/player/seekCoalescer.test.ts`: the first request of a frame is immediate and later ones keep
  only the latest; never more than one seek between two engine ticks over 60 frames of 0–4 requests;
  `flush` lands on the last target; relative requests add up and clamp; `seekNow` cancels a pending
  target; a target for another round is dropped; off = one seek per request.
- `features/player/timeline.test.tsx`:
  - DBNO and gadget-deploy markers (not the defuser, not throws), with labels.
  - `nearestMarker` against a linear scan (2,000 queries), and events winning over gadgets in reach.
  - Previous / next event: lead, grace, gadgets skipped, a forward walk visiting every event once, two
    events half a second apart.
  - The speed ladder, including the ends and speeds between rungs.
  - Keys: frame step pauses and moves 1/60 s; ↑ / ↓; − / =; K unchanged; a held → (one press and three
    repeats in one frame) gives two seeks and no lost step.
  - `<ControlBar/>`: the elapsed text, fill and playhead follow seeks through refs; a marker click jumps
    to 2 s before it without scrubbing; a drag seeks at once on press, coalesces the moves in one frame
    and releases exactly; a click next to a gadget dot seeks there; unmounting mid-drag ends the scrub;
    the snapshot memo and the player signature.
- `features/player/player.test.tsx` (unit 22) passes unchanged, including "every HotkeyAction is mapped".

E2E (`apps/desktop/e2e/100-scrub.spec.ts`):

- **mock**: drags with the coalescer off and on, interleaved, in two styles. **mouse** uses Playwright
  moves, which arrive about one per frame because each one waits for its ack. **burst** is a real press,
  then synthetic pointer moves every ~4 ms for 1.5 s, then a real move and the release. Each drag
  checks that the playhead follows the pointer (≤ 3 px) and that the release lands on the pointer
  (< 1 px of time). With the coalescer on there are never 3 or more seeks between two frames, at most
  one frame with 2 (the exact release), and seeks ≤ frames + 2. Off, a burst puts 3 or more seeks in a
  frame. No drag sees a seek from anywhere else (`foreign` = 0). The spec also covers:
  - the playhead while playing, sampled every rAF for 1 s: a new position on (nearly) every frame;
  - a held → burst (1 press + 20 repeats in one task): 2 seeks, at most 1 per frame, 105 s further on;
  - `.` / `,` frame steps, ↓ ↓ ↑ event jumps, `=` / `-` speeds (the button reads `4×`, `0.25×`);
  - the DBNO marker and its tooltip, a click on the kill at 70 s landing at 68 s without a scrub, and
    the previous / next buttons.
- **real** (`R6_REAL=1 R6_SHOTS_ROUND=<.rec>`, optional `R6_SHOTS_CACHE`, `R6_100_RUNS`,
  `R6_100_STYLES`, `R6_100_MOVES`, `R6_100_TAG`): one warm-up drag, then off / on drags interleaved;
  frame times from `engine.trace`. Each Playwright move waits for a frame, so on a slow machine lower
  `R6_100_MOVES` (default 160). Without the `scrub.trace` hook (an older build) both specs still drag
  and report frame times, so the same spec measures master.
- Test hook `scrub.trace`: `{ start: true }` counts the seeks between animation frames, `{ stop: true }`
  returns `{ frames, seeks, foreign, maxPerFrame, histogram }` (`foreign`: seeks not made by the
  coalescer, such as a round load or a test hook), and `{ coalesce }` switches the coalescer.

E2E runs on this branch (mock, `--retries=0`, on the loaded VM described under Measurements):

- `100-scrub` mock: passed (5.5 min).
- `22-playback`: passed, after one timeout (120 s) in a run that shared the machine with a real-round
  load.
- `23-hud`: every case passed in at least one of two runs. Each run had a startup timeout (60 s
  waiting for the engine, map and HUD to be ready) in one or more `HUD + scoreboard` cases, and the
  failing cases differed between runs.
- `29-audio-engine`: passed. `35-destruction-render`: the main test passed. The 2.5k-breakable stress
  case timed out loading its scene on this branch and on master alike, back to back.

## Known gaps

- **Other per-tick React work.** `HudLayer`, `Scoreboard` and the minimap still re-render on every 10 Hz
  publish and every seek; they are outside this unit. A drag that seeks once per frame re-renders them
  once per frame. (Unit 150 fixed the HUD layer and the scoreboard; the minimap's own `time` subscription
  remains, see [150](150-timeline-hud.md).)
- **Real mouse drags were already about one seek per frame.** Chromium aligns pointer moves to
  animation frames, so on a steady frame rate the coalescer changes little for a mouse drag. It matters
  when moves arrive faster than frames: slow frames (each held a burst of moves before), high-rate or
  synthetic input, and held keys, whose auto-repeat is not aligned to frames.
- **Next passes an event less than 2 s ahead** (its jump target is behind now). This is on purpose: the
  event is about to play. Previous goes back to it.
- **Gadget dots** are not reachable with ↑ / ↓ and do not take a click. Unnamed deployments show as
  "Gadget". (Unit 150: they take a click from their lane under the track; ↑ / ↓ still skip them.)
- **Frame step** is 1/60 s, not one replay tick. The replay's tick rate varies by channel, and the
  engine interpolates between ticks, so 1/60 s gives one rendered frame at 60 fps.
- **Timings on this machine are noisy.** The runs above shared a VM with up to 70 other Electron
  processes (CPU ~90 %), so the frame gaps are far above what a free machine shows. Seek counts per
  frame do not depend on load and are the reliable result.
