# Unit 150: timeline gadget dots, kill-feed weapon icons, narrow HUD renders, display-aware Target 60 fps

Four follow-ups to units 100 (timeline), 23 (HUD) and 102 (Target 60 fps). None of them changes the 3D image, so
there is no `engine.experiment` switch: the timeline, the kill feed and the HUD are DOM overlays, and the refresh
estimate only changes what Target 60 fps (off by default) counts as a slow frame.

## 1. Gadget dots take a click (`player/markers.ts`, `player/Scrubber.tsx`)

Unit 100 drew gadget deployments as small dots below the track but left them out of clicks: real rounds have 17 to
31 of them, mostly in the prep phase, so letting them snap every click near them would have made the prep part of
the timeline hard to seek in.

- **The gadget lane.** The dots now answer from their own lane: the part of the bar more than `GADGET_LANE_PX` = 4 px
  below the track's centre line, under the track itself (3 px, 4 px while hovered), where the dots sit (5 to 8 px
  below it). There a dot behaves like any marker: hovering
  shows its tooltip with `click: from m:ss`, a press released within 4 px jumps `MARKER_LEAD_S` = 2 s before the
  deployment, and moving further scrubs.
- **On the track** only event markers snap (`nearestMarker(…, gadgets = false)`), so a click on the line next to a
  dot still seeks to the click, as in unit 100. Hovering the track next to a dot no longer shows the dot's tooltip
  (unit 100 showed it there, though a click did not reach the dot); the tooltip now appears where a click acts.
- Event markers still win over a dot in reach, also in the lane.
- **↑ / ↓ skip the dots** (decided, unchanged): previous / next event walks kills, downs, the plant / defuse, the
  detonation and the action phase. With the dots it would stop 17 to 31 times in the prep phase of a real round, at
  mostly unnamed deployments ("Gadget deployed"), and the keys would stop being a way to step through the fight.
  The dots are for pointing at, the keys for the round's events.

## 2. Kill-feed weapon icons (`hud/KillFeed.tsx`, `hud/weaponIcons.ts`, main `assets/weaponIcons.ts`)

The kill feed showed the weapon's name as text. The game shows a white weapon silhouette.

**The replay's weapon hash is the icon's uid.** `KillEvent.weaponHash` (and the loadout's and the weapon tracks'
`weaponHash`) is the uid of a GUI image object (`0x87CE3D94`): the 136×48 white silhouette of the game's kill feed,
two tiers, BC3. Found by walking the forge references of a loadout weapon (Kali's CSRX: weapon hash
`202492079847` is the 136×48 image next to its 720×200 loadout picture and 1320×520 inventory art). Checked on the
corpus against the installed Y11S3 build's index:

| Rounds                                    | Kills | With a weapon hash | Hash is a GUI image |
| ----------------------------------------- | ----: | -----------------: | ------------------: |
| Y11S3, 4 matches × 2 rounds               |    56 |                 56 |                  56 |
| Y11S1 (`Match-2026-04-28_18-55-08`) R01–2 |    15 |                 15 |                  15 |
| Y10S4 (`Match-2026-01-04_19-40-02`) R01–2 |    16 |                 16 |                  16 |
| Y9S3 (legacy reader) R01–2                |    15 |                  0 |                   — |

So no table of weapon icons is needed: the hash is looked up in the round's own game build.

- **Main** (`assets:weaponIcons(uids, opts)`, contract `contracts/weaponIcons.ts`, additive): `WeaponIconService` per
  game build serves `ui/weapons/<uid>.png` from that build's asset cache, and decodes the missing ones in one call to
  the fx worker (`weaponIcons(env, uids)`), which opens the forge index read-only and closes it afterwards, like unit
  59's muzzle lookup. `extractWeaponIcons` (@r6/forge `catalog/weaponIcons.ts`) writes only image objects of icon
  size (≤ 1024×512), so a hash that names something else never becomes a file. An icon that cannot be written (a
  locked file, a full disk) is skipped without losing the others. Requests run one after another; a uid that did not
  decode is not retried for 60 s. Clearing the UI cache removes the icons with the rest of `ui/`.
  Under `R6_MOCK` the service writes original placeholder silhouettes (boxes, not game art), so the mock e2e sees
  icons.
- **Renderer**: the HUD asks once per round for the icons of its kills' weapon hashes (`requestWeaponIcons`, with the
  round's build from `roundBuildKey`), and every 60 s for the ones still missing (the first run may still be
  building the forge index). Each kill row reads its icon through `useWeaponIcon`, so an arriving icon
  re-renders only its row. The icon is 24 px high in the 30 px row (68×24 for 136×48), with the weapon's name as
  `alt` and `title`. The name is shown as text while the icon loads, when the image fails to load (`onError`), when
  the build has no such image (null answer; asked again after 60 s), and for legacy replays, which have no weapon
  hash. The headshot mark next to it is the game's own headshot icon (unit 08's known icons), as before.
- Mock rounds now carry a stand-in `weaponHash` per weapon name (`mockWeaponHash`), so the mock path is exercised.

## 3. Narrow HUD and scoreboard renders (`hud/HudLayer.tsx`, `hud/useStable.ts`, `scoreboard/Scoreboard.tsx`)

`HudLayer` and `Scoreboard` subscribed to the playback store's `time`, so every 10 Hz publish and every seek
rendered them (the children were `memo`, but the layer rebuilt every model and rendered the minimap slot, and the
scoreboard rebuilt its rows and team tables).

- `useStoreModel(store, derive, deps)`: a view model derived from the store through `useSyncExternalStore`. The model
  is recomputed when the store or `deps` change and handed back referentially identical while deep-equal, so React
  skips the render. Deps carry the player-names version and settings.
- `HudLayer` subscribes only to the round, the HUD / control bar visibility and the camera mode. Each element has a
  small `memo` host deriving its own model: top bar, kill feed, caster cards, first-person HUD (with the "Viewing"
  banner), crosshair. The minimap sits in a `memo` slot, so the layer's renders never reach it.
- `Scoreboard` derives one board model (rows per team, scores, decided) through `useStoreModel`; K/D/A lines are
  cached per round by `liveLinesKey`; `TeamTable` and `Band` are `memo`.
- Test hook `__r6test.call('hudRenders', { reset? })`: render counts per host.

**Measured** (Vitest, React `Profiler` around each component, the mock round, 60 s of playback published at 10 Hz
from t = 40 s through the kill at 70 s, then 60 seeks; master's `HudLayer.tsx` / `Scoreboard.tsx` against this
branch's, two runs each):

| Component                  | master: commits / s | branch: commits / s | master: render ms / 60 s | branch: render ms / 60 s |
| -------------------------- | ------------------: | ------------------: | -----------------------: | -----------------------: |
| `HudLayer`, minimap off    |               10.03 |                1.42 |                 135, 175 |                   35, 68 |
| `HudLayer`, minimap on     |               10.03 |               10.03 |                 287, 290 |                 136, 153 |
| `Scoreboard`               |               10.02 |                0.07 |                 173, 216 |                    6, 12 |
| `Scoreboard`, per 60 seeks |                  66 |                  34 |                   37, 81 |                   60, 96 |

On the branch the HUD hosts rendered 100 times in those 600 publishes: the top bar 60 (the clock, once a second),
the kill feed 22 (the row fading in and out), the first-person HUD 8, caster cards 5, crosshair 5; the layer and the
minimap slot 0. Seeks jump far, so most change what the HUD shows: 72 commits for 60 seeks on both. With the minimap
on, the commit rate stays at 10/s because `tactical/Minimap.tsx` subscribes to `time` itself (another unit's file);
its slot no longer re-renders it from the layer. The seek render times are noise-level (a few ms per seek either
way).

## 4. Target 60 fps reads the display's refresh rate (`engine/AdaptiveQuality.ts`, `player/perfPromptRule.ts`)

Unit 102: on a display under 55 Hz, every frame at the display's rate (18.5 ms at 54 Hz) is over the 18.3 ms
threshold (budget × slack), so the controller engaged and released steps for about a minute until two flat steps
taught it the cap.

- **`RefreshEstimate`** measures the display's refresh interval from rAF intervals on every frame from the start
  (no settings or IPC; Chromium's rAF timestamps are vsync-aligned). Every 90 frames it takes the 10th percentile of
  the intervals:
  - at the 60 fps budget × slack (18.3 ms) or faster, it is the display's interval (frames cannot come faster than
    the display);
  - slower, it counts only at a steady cadence (the window's median interval within 6 % of its 10th percentile) and
    when the GPU timer shows the engine had headroom: CPU tick and GPU p50 at most 90 % of the 60 fps budget
    (15 ms). A GPU-bound 60 Hz display also gives 33 ms intervals; without a GPU timer there is no slow-display
    estimate, and the learned cap of unit 102 remains the fallback;
  - a slower rate replaces a known one only after 3 windows in a row agree within 5 % (about 5 s at 54 Hz): a
    stretch of frames held back by work outside the engine (another app on the GPU, main-thread work the CPU tick
    does not see) must not read as a new display. The first estimate needs one window, so it is there up front;
  - a window 10 % faster than the estimate lowers it at once (the window moved to a faster display); a heavy scene
    never raises it.
- **`capOf(state)`**: under 54.5 Hz (an interval over budget × slack) the display's interval is the cap from the start,
  as a learned cap would be: frames at the display rate are not slow, and the ms thresholds scale by its frame time
  (`capScale`). A learned cap above it still wins. Simulated frames (e2e) ignore the estimate.
- `stats()` and `engine.perf()` report `displayIv` / `displayHz`; the overlay's fps line ends with the rate
  (`48 fps · 20.4 ms p50 · 41.3 p99 · 54 Hz`).
- **The banner** (`perfPromptRule`): a sample is slow under `min(55, displayHz × 0.95)` fps: 53 fps on a 54 Hz display
  is the display's ceiling, not slow playback, and is no longer counted even with a busy engine. **Focus**: the
  banner already counted only focused, visible, playing time (unit 102); the rule is now the pure `promptActive`, with
  unit tests that an unfocused minute adds nothing while focused slow time still reaches the banner. Refocusing
  starts the 3 s quiet period, longer than the 2 s frame window, so no unfocused frame is in a counted sample.

## Tests

- `timeline.test.tsx`: a press in the gadget lane jumps before the deployment, the tooltip names it with the click
  hint, the track itself shows only the time and seeks to the pointer, a drag from a dot scrubs, and
  `nearestMarker(…, false)` leaves dots out.
- `weaponIcons.test.tsx` (renderer): one request per round, retry after 60 s, icon with alt / title and size, text
  fallback before and after a failed image; HUD hosts: a publish in the same clock second renders nothing, the next
  second renders the top bar only.
- `weaponIcons.test.ts` (main): decode once then serve from disk, malformed uids, cooldown and retry, no install, a
  stale index, a crashed worker, a downloaded build's URL, mock silhouettes. `gui.test.ts` (forge):
  `extractWeaponIcons` writes an icon-sized image object upright and refuses big images, bare textures, unknown and
  malformed uids.
- `AdaptiveQuality.test.ts`: the estimate for 60 Hz and 144 Hz, a 54 Hz display with and without GPU headroom, a
  GPU-bound 60 Hz display, moving to a faster display, frames held at 30 Hz outside the engine (replacing 60 Hz only
  after 3 windows), an unsteady window, implausible intervals; `capOf`; a controller with and
  without a known 54 Hz display (steps against none), and a CPU-bound frame on it still engaging the CPU steps.
- `perfPromptRule.test.ts`: the display threshold and `promptActive`. `PerfOverlay.test.ts`: the Hz suffix.
- e2e: `23-hud` checks the kill row's icon (alt text, decoded 136 px wide, no text); `102-perf-overlay` checks that
  52 fps on a simulated 54 Hz display is never offered while 31 fps is, and logs the measured display rate;
  `100-scrub` has a real-round case that hovers and clicks a gadget dot in its lane and seeks on the track next to
  it.

## Known gaps

- The minimap still renders at 10 Hz from its own `time` subscription (`tactical/`, another unit).
- Without the GPU timer extension, a display under 55 Hz is not measured (learned cap as before).
- The kill feed is `pointer-events: none`, so the icon's `title` tooltip does not show in the player; the name is
  the image's accessible name.
- Gadget-kill rows (a weapon hash that is a gadget) show whatever image the hash names, when it is icon-sized.
