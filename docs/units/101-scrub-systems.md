# Unit 101: engine systems during scrub and round change

Goal: a timeline drag that stays smooth, and a round change without its long frame. Before this unit, every seek of a
drag (one per frame) ran the whole seek path of each system: a full static shadow-map refresh, every destruction state
change uploaded in one frame, a lighting snap (six frames of instant adaptation) and new minimap tiles. And the round
change built the new round's destruction variant programs, 11–14 of them, in one 0.9–1.0 s frame (unit 46 › Not done).

## What changed

A drag is the playback store's `scrubbing` flag (Scrubber `beginScrub` … `endScrub`). The drag helpers are in
`engine/scrubSystems.ts`; `dragging()` is true while the store says so and the `scrubThrottle` switch is on.

| System                   | During a drag                                                                                                                                    | At the drag's end (and on a discrete seek)                                   |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Static sun shadow map    | At most one refresh a second (`RefreshSchedule`, `SCRUB_REFRESH_S`), when the destruction state changed.                                         | One refresh when the drag changed or refreshed anything.                     |
| Destruction state        | Writes changed subjects for `SCRUB_UPLOAD_MS` (4 ms) a frame (`DestructionRuntime.update(now, renderer, budgetMs)`); the rest wait in `pending`. | The first frame after the drag writes everything still pending: exact state. |
| Lighting adaptation      | No snap per seek, no snap for the playhead's jumps of the followed player (`DragDeferred`).                                                      | One snap (`cut()`, six frames).                                              |
| Minimap (fpv HUD, tiles) | At most one minimap render per `SCRUB_MINIMAP_MS` (200 ms); the tile epoch moves at most once a second (`HeldValue`), so tiles are not redrawn.  | The epoch takes the live value: stale tiles redraw as before.                |

A refresh or a tile drawn during a drag sees the scene at that frame's playhead, including what no epoch tracks
(debris in flight). So the shadow map is refreshed once more when the drag ends, even when nothing changed since its
last refresh in the drag, and the tiles drawn during a drag are stamped with a marked epoch (`held + 0.5`; live epochs
are integers): they are all stale after the drag and drawn again, one per 200 ms.

The destruction fold itself (`fold.seek`) still runs every frame, so `fold.states` and the barricade layer are always
at the playhead; only the renderer writes (element visibility, state textures, atlas stamps, chunk gating, culler) are
spread. A subject keeps its place in the pending set until it is written, and it is written from the fold's state at
that time, so a subject that changes twice during a drag is written once with its last state.

### Next round's destruction variants

`destruction/nextRoundWarm.ts`. After the current round has played 6 s (wall time, not paused, not dragging):

1. the next round of the match is loaded through the shared data cache (`prefetchMatch` / `prefetchRound` in
   `data/index.ts`), so opening it later finds the data at once;
2. on a quiet frame (not dragging, no frame gap over 150 ms), it is resolved against the map
   (`DestructionRuntime.planRound`, pure; `bindRound` reuses the plan when the same round object is bound) and the
   variant materials it needs are listed (`plannedVariants`);
3. the variants no round has compiled yet (`renderer.properties.get(m).currentProgram`) are queued, one stand-in per
   material and mesh shape, and compiled two at a time with `renderer.compileAsync` (linked in parallel, never waited
   on by a frame), 250 ms between batches, only on quiet frames.

The round change then finds the programs linked. Anything not done (the round was changed before 6 s of play, or the
warm-up was still compiling) is compiled at the round change as before (`precompile`). A failed load or compile ends
the warm-up; a failed prefetch leaves no load signal behind. Stats: `__r6test.call('destruction').warm`.

## Switches

`engine.experiment({ … })`, both on by default; `{ reset: true }` restores them.

| Switch          | Default | Off                                                                                      |
| --------------- | ------- | ---------------------------------------------------------------------------------------- |
| `scrubThrottle` | on      | Every seek of a drag runs the full seek path of each system (shadow, upload, snap, map). |
| `nextRoundWarm` | on      | The next round's variants are compiled at the round change.                              |

Both change only what happens during a drag or before a round change. The settled image after a drag is the image of a
discrete seek to the same time (measured below), and the warm-up compiles the same programs earlier.

## Measurements

All on the shared machine while 9–13 other work units ran their own Electron apps (CPU 60–100 %, GPU memory 3.8–4.8 of
5 GB in use). Frame times swing with that load; counts and image diffs do not.

**Mock drag** (spec 101: 120 frames, a seek per frame over 40 → 150 → 50 → 150 s, free camera at the soft wall, paused):

| Throttle | Shadow refreshes in the drag | At the end | Unwritten at the end | Frame gap p50 / p90 (ms) | Minimap renders / tile renders (fpv) |
| -------- | ---------------------------- | ---------- | -------------------- | ------------------------ | ------------------------------------ |
| on       | 7                            | 1          | 0                    | 32 / 135                 | 24 / 26                              |
| off      | 27                           | 0          | 0                    | 51 / 189                 | 91 / 58                              |

The settled state after the drag (every subject's state, holes, coverage, pieces) equals a discrete seek's, on and off.
The settled screenshots (HUD minimap as a live render, reduced motion) are identical: on vs off, on vs seek and off vs
seek all have 0 pixels differing by more than 8 levels (largest difference 1). An earlier run of the same spec (heavier
load: p50 gaps 147 vs 326 ms) had 15 vs 27 refreshes and 58 vs 91 minimap renders.

**Next round warm-up (mock):** reaches `done` 110–330 ms after it starts (next round 5, 5 variant materials, all
compiled already: the mock rounds share their events).

**Real round (Chalet R04, quiet machine, integration batch, 2026-12-10).** Spec 46 `-g "real round: hitches"`,
flows `play,seek,drag,dragoff,camera,follow,round`, master `2cd8b63` against the integration branch. Means of
three master and two integration runs:

| Flow    | Gap p90 (ms) | Worst gap (ms) | Gaps > 100 ms | Tick p50 (ms) | Programs built |
| ------- | ------------ | -------------- | ------------- | ------------- | -------------- |
| drag    | 121 → 100    | 176 → 155      | 19 → 10       | 50 → 35       | 0 → 0          |
| dragoff | 115 → 109    | 159 → 156      | 17 → 15       | 48 → 41       | 0 → 0          |
| round   | 195 → 119    | 905 → 1683     | 41 → 41       | 36 → 28       | 16 → 14        |

The drag throttles hold on real data: a third fewer frames over 100 ms in a drag and a CPU tick 30 % shorter.

The next-round warm-up first measured `failed`: unit 97 releases a round request that no view holds, and the
warm-up's `prefetchRound` was such a request, so main cancelled the parse ("Round load cancelled") and the round
change compiled 26 programs. Since the integration batch, a prefetch holds its round key while it is pending,
until the warm-up moves on: `WarmDeps.next` gets an `AbortSignal` that a rebind or unbind aborts, and the
request is then released if no view holds it (`data/index.ts`, tests `data/prefetch.test.ts` and
`nextRoundWarm.test.ts`). The warm-up then reaches `done` in 10 s of play (67 variants, 21 compiled in 11
batches) and the round change builds 14 programs, against 16 on master.

The round change still stalls. In the 3 s after it, every run loses 2.8–3.1 s of frame time: master, the
integration, with the warm-up on or off, and with unit 105's pre-pass batches on or off (`R6_46_HEXP`). What
changes is how the time is split. On master it is four or five frames of 0.26–0.77 s (one waits for the variant
programs). With the warm-up done it is one frame of 1.6–1.7 s, so the worst gap doubles while the total stays.
The time shows up in whichever GL call waits
first (a buffer upload, a texture upload, or the next frame's `decal:tint` program link), so it is work queued
in the GPU process by the rebind, not one call. Finding it needs a GPU-process trace (a known gap below).
The warm-up stays on: it takes the programs out of the change and does not add stall time.

**Mock specs 35, 34, 27, 38, 22:** 22 and 27 pass. Spec 35 (destruction and stress) and spec 38's quality-preset test
time out at this load on master as well (run back to back against a master checkout: same failures at the same
steps). With longer local timeouts, spec 35's main test (holes, breaks, barricades, seek both ways, raycasts through
holes) passes on this branch (6.5 min).

## Tests

- `engine/scrubSystems.test.ts`: refresh schedule (idle, playing, a 3 s drag at 60 fps → 4 refreshes then one at the
  end, one at the end after a refresh in the drag, none for a drag that changed nothing), held value (marked during a
  drag, never equal to a value read after it), deferred snap, the switches.
- `destruction/runtime.test.ts` › upload budget and round plans: a long jump with a zero budget converges to the state
  of a fresh seek; a drag back and forth, then one unbudgeted update, equals a seek (two end times); `planRound`
  leaves the runtime alone, `bindRound` reuses it, `plannedVariants` lists the materials `bindRound` assigns.
- `destruction/nextRoundWarm.test.ts`: waiting (paused and drag time do not count), planning and batches on quiet
  frames only, per-shape queueing, skipping compiled materials, last round, rebinding meanwhile, off, failures.
- `e2e/101-scrub-systems.spec.ts` (mock, reduced motion so the HUD's pulsing icons are static, the HUD minimap as a
  live render): a 120-frame drag with the throttle on and off. Both settle to the exact state and image of a discrete
  seek; with the throttle the shadow map refreshes at most once a second plus once at the end, and the fpv minimap
  renders at most once per 200 ms;
  the warm-up reaches `done` for the next mock round (the mock rounds share their destruction events, so nothing new
  is queued).
- `e2e/46-frame-cost.spec.ts -g "hitches"` (real): `drag` / `dragoff` flows, `R6_46_DRAG_S`, `R6_46_DRAGSHOT`,
  `R6_46_HEXP`, and the warm state before the `round` flow.

## Known gaps

- **Lag during a drag.** With the upload budget, the drawn holes and the raycasts (both read the same element
  visibility) can trail the playhead by a few frames on long jumps. They agree with each other and catch up on the
  first frame after the drag.
- **Per-material check.** A variant material compiled earlier for one mesh shape (plain, instanced, with or without
  instance colours) is skipped for its other shapes; those programs are still built at the round change.
- **No warm-up** when the current round is left before 6 s of play, for the last round of a match, or on a machine
  whose frames are always over 150 ms apart.
- **Memory.** The next round's data is held from the prefetch (as every opened round already is).
- **The round change's stall** (2.8–3.1 s of frame time over 3 s on real Chalet, master as well): work the rebind
  queues in the GPU process, not traced yet. With the warm-up done it lands in one frame of 1.6–1.7 s.
- **Minimap tiles after a discrete seek (not from this unit).** After a seek, or a drag without the throttle, the
  fpv minimap's tiles can miss content the live render shows (in spec 101: specks of the cabinet's landed pieces near
  2F, about 60 minimap pixels): a tile drawn on those frames is not drawn again, as nothing its epoch tracks changes
  later. A seek to the same time does not redraw it; a seek elsewhere and back does. Spec 101 compares the minimap as a
  live render (`minimapTiles: false`) for that reason. The cause in the tile cache was not traced. Traced and fixed in
  unit 149 (`docs/units/149-minimap-stale.md`, `tileMotion`): the pieces are animated on the GPU from the playback
  time and nothing is written when they land; spec 101 now compares the minimap from its tiles.
