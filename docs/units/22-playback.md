# Unit 22: playback, controls and timeline

Branch `worktree-agent-ac3777a93ed632cce` (from `scaffold`). Owned paths: `features/playback/**`, `features/player/**`, `input/**`.

## What I built

### Playback store (`features/playback/store.ts`)

All frozen names are kept: `usePlayback`, `playback.*`, `playbackClock`, `onSeek`.

- **Clock.** The clock is rebased on every rate change and clamped to `[0, duration]`. A 100 ms UI ticker runs only while playing.
  - At the end of the round, the clock stops with `playing: false, ended: true` and emits `onEnded` (new).
  - `play()` after the end, or within 50 ms of it, restarts from 0.
- **Seek and scrub.** `seek` and `seekBy` notify `onSeek(t, from)`.
  - `beginScrub`, `scrubTo` and `endScrub` set the additive `scrubbing` flag and pause during the drag. Playback resumes afterwards, unless the drag was released at the end.
- **Speed.** `setSpeed` validates and clamps to 0.1–8. `cycleSpeed` steps through 0.5, 1, 1.5, 2 (K), using the next entry above the current speed. `stepSpeed(±1)` (unit 100, − / =) steps through `SPEED_LADDER` 0.25, 0.5, 1, 1.5, 2, 4 and stays at the ends.
- **Following.**
  - `follow(i)` and `followSlot(slot)` (1–5 attackers/team 0, 6–0 team 1).
  - `nextPlayer(±1)` (Q/E) uses slot order and skips dead players while anyone is still alive.
- **Camera.** `setCameraMode` remembers the previous mode. `toggleCameraMode(m)` returns to that previous mode (C/T/F/V).
- **Floor and zoom.**
  - `setFloor` and `stepFloor(±1)` step through the floors of the map, starting from the followed player's floor.
  - `zoomBy(steps)` multiplies by ×1.25 per step (range 0.25–8), and `resetZoom` restores 1.
- **Toggles.** HUD (H), controls (R), scoreboard (hold Tab), round menu (U) and `setAutoAdvance`.
- **Load options.** `load(round, { time, play, cameraMode, followed, speed })` (`speed` is new). Each load resets `ended`, `scrubbing`, the menus and `floor`.

### `getSceneAt(round, t)` (`features/playback/scene.ts`)

- **Positions.** Non-uniform Catmull-Rom: cubic Hermite with finite-difference tangents, one-sided next to holds and teleports.
  - **Hold rule.** Tracks only send changes, so across a gap > 1 s (`HOLD_GAP`) the earlier value is held, then blended over one tick (`HOLD_BLEND` = 1/28.6 s).
  - **Teleports.** Faster than 15 m/s is treated as a teleport and stepped.
  - **Speed.** Speed is 0 during holds and teleports.
- **Rotations.** Rotations use slerp with the same hold rule. If there is no body track, `bodyQ` falls back to yaw-only from the view.
- **Presence.** Player spans are used when present.
  - Without spans, a player is present from the first sample until the last sample. A dead player is kept for at least 4 s after death (death animation).
- **Lifecycle.** Kills drive dead and `deadFor`. DBNO comes from event spans or the health-track flag. `hp` is 0 when dead.
- **Floors.** Floors use `floorForZ(mapKey, z, prev)` from `@r6/game-data`, precomputed per sample with hysteresis.
  - The map key comes from `round.mapKey`, falling back to `mapByWorldId(header.worldId)`.
  - `roundFloors(round)` (new) lists the map's floors.
- **Operators.**
  - The header gives the operator at the END of the round. Swaps are walked back through the `operatorSwap` events (`from`/`to`).
  - Object identity is stable: the header operator object is reused.
- **Other fields.**
  - **IK** passes through, sampled linearly.
  - **Weapon:** `weaponSwitch` events, then the held-right track, then the most recently active weapon.
  - **Viewing** (devices), the defuser state and the phase are included.
  - **Clock:** interpolated only within one phase at about real-time rate, otherwise held. So there is no sweep across prep → action.
  - **Kill feed:** a 6 s window.
  - **Scores:** switch at `min(roundEnd, phases.end)`.
- **Performance.**
  - Per-round `WeakMap` index with a binary search.
  - Cursor hints in two banks, one per time stream (engine frame time and UI time), with an 8-sample forward scan before falling back to the binary search. Interleaved callers therefore do not thrash each other's cursors.
  - `getSceneAt` snapshots are new objects on every call. The engine samples through a `ScenePool` instead: reused objects, valid until the next tick ([unit 104](104-frame-alloc.md)).

### Input (`input/keymap.ts`)

Frozen names are kept: `useHotkey`, `bindHotkey`, `isKeyDown`, `setKeymap`, `keyFor`.

- New exports: `keyLabel(action)` (button and tooltip hints, respects remaps) and `releaseAllKeys()`.
- Ignored keys:
  - text inputs (checkboxes and buttons still pass hotkeys)
  - Ctrl, Alt and Meta chords
  - auto-repeat, unless the binding asks for it
- `onUp` fires only for keys whose keydown was handled. Window blur releases every held key and fires its `onUp`, so a held Tab cannot get stuck.
- Handler exceptions are caught.

### Game hotkeys (`features/player/hotkeys.ts`)

`GAME_HOTKEYS` maps every `HotkeyAction`; a test checks this against `DEFAULT_HOTKEYS`. `bindGameHotkeys()` binds them all.

- **Repeat:** L, the arrow keys, `,` / `.` and PgUp/PgDn repeat. Since unit 100, held seek keys go through the per-frame seek coalescer: the press seeks at once, the auto-repeats at most once per frame, adding up so no step is lost ([unit 100](100-scrub.md)).
- **Unit 100 additions:** `,` / `.` frame step (1/60 s, pauses), ↑ / ↓ previous / next event, − / = slower / faster.
- **Esc:** closes the round menu, then the scoreboard, then goes back.
- **Q/E:** disabled in free camera so they can serve as down/up there.

### ControlBar (`features/player/ControlBar.tsx`, in-game style)

- **Row 1:** elapsed time · scrubber · duration.
  - **Phase bands:** prep in info blue, post-plant in accent, after round end darkened.
  - **Markers:** kill ticks in the killer's team colour (headshot cap), plant/defuse/detonate diamonds and the action-start tick; since unit 100 also DBNO ticks and gadget-deploy dots in a low lane.
  - **Tooltip:** shows the nearest marker within 7 px (for example "KILL · MockFoxtrot → MockBravo · MPX · headshot · 1:10 · click: from 1:08"). A click on that marker jumps 2 s before it (unit 100).
  - Drag uses pointer capture and the scrub API. Since unit 100 the seeks are coalesced to one per frame, and the playhead, the progress and the elapsed time follow the exact clock at frame rate through refs instead of the 10 Hz store time ([unit 100](100-scrub.md)).
- **Row 2:**
  - transport: rewind 5 s, play/pause, speed (`2×`); unit 100 adds previous / next event buttons around them (xl and up) and the wheel over the speed button
  - round clock (accent while the defuser is planted) and phase label
  - **player selector** (`PlayerSelector.tsx`): operator icon, team-colour strip (accent when DBNO), digit key badge, a skull and greyed-out icon when dead, and a ring on the followed player
  - **camera mode buttons:** full labels with key hints at 2xl and up, short labels below. Device is dimmed when the followed player is not on a camera.
  - **Round button:** "Round N" with a chevron, toggles the round menu (U).
- **Height.** Fixed at `CONTROL_BAR_PX = 100` px, inside the HUD's 104 px reservation, and stays 100 px while auto-hidden.
- **No wrapping.** The bar never wraps, down to the 1100 px minimum window width; e2e checks this at 1600 and 1100 px.
- **Visibility.** Shown when `controlsVisible` (R) and `settings.hud.elements.controlBar` are both true.
  - Auto-hides after 3 s without pointer or key activity while playing, with a fade and a 12 px slide and the height unchanged.
  - Never hides while paused, hovered, scrubbing or with the menu open.
- **Focus.** Buttons never take focus (`noFocus.ts`), so Space and Enter always reach the hotkeys.

### Round switcher (`RoundMenu.tsx`, `rounds.ts`)

- **Data.** Built from `useMatch(round.matchId)`. Each row shows "Round N", the winner's colour, the score after that round, the attacking side and the duration.
  - The current round is highlighted.
  - Includes an **auto-advance** toggle, saved to settings.
- **Switching.** `switchRound(ref)` calls `navigate('player', { round: { matchId, roundIndex } })`, then restores the history from before the call.
  - Switching rounds therefore replaces the player entry instead of stacking it, and Esc still goes back to where the player was opened from.
- **Carry-over between rounds.** `PlayerScreen` keeps:
  - the camera mode and speed
  - the followed player (matched by `playerId`)
  - playing or paused state
- **First open.**
  - Uses the settings defaults: `defaultSpeed`, `autoplay`, `followRecordingPlayer` (otherwise the first slot, key 1), `defaultView` and `autoAdvance`.
  - Launch options (`seek`, `paused`, `view`) apply once, to the launch round only.
  - StrictMode's double effect restores the exact state.
- **Auto-advance.** When on, the end of a round (`onEnded`) opens the next round of the match.

### Small helpers

- `slots.ts`: slot order, team slots and key labels.
- `markers.ts`: `buildMarkers` (cached per round), `nearestMarker` and `formatElapsed`; unit 100 adds DBNO and gadget markers, a binary-search `nearestMarker` and the event navigation (`adjacentEventTime`, `markerJumpTime`).
- `icons.tsx`: original inline SVG glyphs.

## Key findings and numbers

- **Bench** (`getSceneAt` on the mock round, 10 players, vitest run):
  - sequential frames: **4.7 µs per call**
  - random seeks: **7.7 µs per call**
  - Both are well under the 0.2 ms budget; the test asserts < 0.2 ms.
- **Catmull-Rom vs linear.** On a 2 m circle sampled at 28.6 Hz, Catmull-Rom error is more than 5× lower than linear (test).
  - Samples are reproduced exactly (Float32 time stamps; tests query with `Math.fround`).
- **Hold-blend speed.** A naive Hermite across a hold blend produced a large speed spike. Speed is now reported as 0 during the hold blend.
- **Interleaved callers.** The engine (frame time) and the UI (store time) call `getSceneAt` at different times every frame. One shared cursor hint fell back to the binary search on every call. Two hint banks keep both on the fast path.
- **Mock round 1 checks** (all in `playback.test.ts`):
  - **Kill:** kill at t = 70 → player 1 dead (`deadFor` grows), still present until 73.5 s, then gone; the kill appears in the 6 s feed.
  - **DBNO:** 95–101 s.
  - **Operator swap:** SMOKE → MUTE, with object identity kept.
  - **Defuser:** planted at 157, defused at 202.
  - **Scores:** switch at 203.
  - **Floors:** the stair walk changes floor with hysteresis.

## Tests

`R6_WORKER=1 bun run test`: 10 files, 73 passed, 4 skipped (real-data tests). Unit 22 files:

- `features/playback/playback.test.ts`:
  - **`getSceneAt` on the mock round:** kill/dead/presence, DBNO, operator swap, defuser and phases, scores, clock, floors, IK, weapon, hp, viewing, devices, continuity, independent snapshots and the bench.
  - **Synthetic interpolation:** Catmull-Rom accuracy, hold and blend, slerp and hold, teleport, NaN time, interleaved callers.
  - **Store** (fake timers):
    - load, seek and clamp; speeds and seek listeners
    - rate rebasing; end, ended and restart
    - scrubbing, including release at the end
    - load options; Q/E skipping dead players
    - camera toggles, floors and zoom
    - floor resolution with the `worldId` fallback
- `input/keymap.test.ts`:
  - bind, unbind and `preventDefault`
  - repeat; text inputs and chords
  - blur releasing keys with `onUp`; remaps and labels
- `features/player/player.test.tsx`:
  - **Key map:** every action is mapped, and key presses drive the store.
  - **Markers.**
  - **ControlBar:** rendering and clicks; the controls toggle and `settings.hud.elements.controlBar` hide it; height = `CONTROL_BAR_PX` ≤ 104.
  - **RoundMenu:** the list and switching with history kept, including a full 20-entry history.

## E2E evidence

`apps/desktop/e2e/22-playback.spec.ts`, run with `bun run --cwd apps/desktop e2e 22-playback.spec.ts`: **1 passed** (6.6 s).

It launches the mock round paused at 60 s and checks with key presses that state changes:

- **Space** play/pause; **K** → 1.5× → 2×; **L** −5 s
- **E / Q / 7 / 0** change the followed player
- **C** overhead and back (the engine reports overhead)
- **H** HUD off/on; **hold Tab** shows the scoreboard
- **Scrubber:** hovering the t = 70 marker shows the kill tooltip; a click at 50 % seeks to dur/2
- **U → round 2:** same match, t ≈ 0, speed and followed player kept, button reads "Round 2"
- **R** control bar off/on
- **Layout:** bar ≤ 104 px with no overflow at 1600 and 1100 px wide
- no console errors

Screenshots are in `apps/desktop/e2e/artifacts/22-playback/` (git-ignored):

| File                                     | Shows                                |
| ---------------------------------------- | ------------------------------------ |
| `01-paused-60s.png`                      | Bar layout                           |
| `02-follow-slot-0.png`                   | Following slot 0                     |
| `03-overhead.png`                        | Overhead view                        |
| `04-hud-hidden.png`                      | HUD hidden                           |
| `05-scoreboard.png`                      | Scoreboard                           |
| `06-marker-tooltip.png`                  | Kill tooltip                         |
| `07-round-menu.png`                      | Round menu with dead players' skulls |
| `08-round-2.png`                         | Round 2                              |
| `09-width-1600.png`, `09-width-1100.png` | Narrow-window layout                 |

## Contract changes

- `packages/shared/src/contracts/settings.ts`: `Settings.playback.autoAdvance?: boolean`. This is additive and optional; `defaultSettings()` is unchanged, and `undefined` means `false`.

## Integration needs

- **HUD (23).** The control bar is **100 px** tall (`CONTROL_BAR_PX` in `features/player/ControlBar.tsx`, absolute `bottom-0`), within the HUD's 104 px reservation.
  - The height is the same when the bar is auto-hidden.
  - The bar is not rendered when `controlsVisible` is false (R) or `settings.hud.elements.controlBar` is false. The HUD may want to reclaim the strip in those cases.
  - `HudLayer.tsx` also exports a `CONTROL_BAR_PX` (104). Different modules, so there is no clash, but the coordinator may want one source.
- **Camera (25).**
  - Q/E player cycling is disabled in `free` mode so the free camera can use Q/E for down/up (`isKeyDown`).
  - `usePlayback.zoom` can drive free-cam or overhead zoom (PgUp/PgDn).
- **Tactical (27).** Should read `usePlayback.zoom` (for example `halfHeight = base / zoom`) and `floor` (`'auto'` = follow the snapshot floor). `roundFloors(round)` lists the floors.
- **Audio (29).** Should mute or duck while `usePlayback.scrubbing` is true and `settings.audio.muteWhenScrubbing` is set, and listen to `onSeek` to flush voices.
- **Settings screen.** May expose `playback.autoAdvance`; the round menu already toggles it.
- **New exports others may use:**
  - store: `onEnded`
  - scene: `roundFloors`, `samplePosition`, `sampleRotation`, `HOLD_GAP`
  - keymap: `keyLabel`, `releaseAllKeys`
  - slots: `playerSlots`, `playerAtSlot`, `slotKeyLabel`
  - markers: `buildMarkers`

## Dependencies needed

None.

## Known gaps

- **Not tested on real data.** Everything is verified on the mock round only; real-data e2e follows the merge.
  - The hold-rule threshold (1 s) and the teleport speed (15 m/s) should be checked against real tracks.
- **Presence without spans.** When a round has no player spans, presence comes from the track extents plus 4 s after death. A decoder that emits spans takes precedence.
- **Q/E in free cam.** Disabled for player cycling in free cam, a deliberate choice that matches the free-cam spec in `ux-style.md`. Revisit if camera (25) binds different keys.
- **Mock score mismatch.** The round menu's "score after round" comes from the match summary. In the mock, that summary does not agree with the mock round's own score (visible in `07-round-menu.png`); this is mock data, not viewer logic.
