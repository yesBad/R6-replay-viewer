# Unit 147: free camera keys, app menu, stale notes

The user guide described a free camera that the code did not have, the settings overstated what mouse
sensitivity applies to, and a few docs and comments still described gaps that were closed long ago.

## What was wrong

- `docs/USER_GUIDE.md` said: click the view to capture the mouse, `Space`/`E` up, `Ctrl`/`Q` down, `Alt` 0.25×.
  The code had: `X` up, `Z` down, `slow: false` hard-coded, and mouse look on right-drag (pointer lock) or
  left-drag. `Space` is play / pause and `Q` / `E` switch players, so they could never fly.
- Ctrl and Alt were left out ([unit 25](25-cameras.md)) because Electron's default application menu took them:
  Alt focused the hidden menu bar (Alt+W/E/V/H opened its menus), Ctrl+W closed the window and Ctrl+R reloaded.
- **Settings › Camera › Mouse sensitivity** said "for the free and follow cameras". Only the free camera reads it
  (`camera/free.ts`); the follow camera (`follow3p`) has no mouse orbit, it tracks the player's aim.
- Stale: `builds/transport.ts` called the depot service a stub blocked by the preload (it is real and the preload
  allows `depot:*` since e226a39); unit 80 listed the same as a known gap; unit 18 said double-clicking a `.rec`
  was not wired (`main/index.ts` handles `second-instance` and `open-file`, spec 31); three
  `TODO(coordinator)` comments asked to import the fx library from `@r6/forge` / `@r6/shared`, which the code
  already did.

## What changed

- **No application menu** (`apps/desktop/src/main/index.ts`): `Menu.setApplicationMenu(null)` once the app is
  ready, and `autoHideMenuBar` is gone. The app is Windows-only, so no platform menu is needed. The shortcuts
  worth keeping come from `before-input-event` (`main/windowKeys.ts`, pure and unit-tested):
  - `F11` full screen, in every build (it came from the default menu's View › Toggle Full Screen);
  - `F12` / `Ctrl+Shift+I` developer tools and `F5` reload, only when not packaged. Ctrl+R is not kept (Ctrl is
    the free camera's down key and `R` hides the control bar); Ctrl+Shift+I matches the physical key, so it works
    on any layout.
  - Zoom keys (Ctrl+= / Ctrl+-) are not kept: the app has its own UI scale setting, and `-` / `=` are the speed
    hotkeys.
- **Free camera** (`camera/free.ts`):
  - `FREE_KEYS` lists the codes: W/S/A/D, `X` up, `Z` or `ControlLeft`/`ControlRight` down, Shift ×4,
    `AltLeft`/`AltRight` ×0.25 (`FREE_CAM.slow`, which existed but was never set).
  - While the free camera is active, a window key listener calls `preventDefault` for Ctrl and Alt themselves,
    on keydown and keyup (a lone Alt keyup is the Windows menu key, and its `altKey` flag is already clear), and
    for the flight keys pressed with Ctrl or Alt (`suppressFlightDefault`): Ctrl+A would otherwise select the
    page's text. Meta chords and keys outside the flight set (Alt+F4, Ctrl+C) keep their defaults. Text fields
    are skipped with the keymap's own rule (`isTextTarget`, now exported), so sliders and checkboxes count as
    the view.
  - Hotkeys still ignore Ctrl/Alt chords (`input/keymap.ts`), so holding Ctrl or Alt never switches players or
    pauses.
- **No stuck modifiers** (`input/keymap.ts`): `syncModifiers(e)` (additive export) drops a held Ctrl, Alt, Shift or
  Meta code as soon as a key event, or a pointer event over the window while the free camera is attached, reports
  that modifier up. A keyup that went elsewhere (Alt+Tab, an OS shortcut, a dialog) no longer keeps the camera
  sinking or crawling. Window blur still releases every key.
- **Settings label**: "Mouse look speed for the free camera." (the follow camera has no mouse look; applying the
  setting there would need a mouse orbit that unit 25 did not design).
- **Docs**: the user guide's Free camera section is now a table that matches the code (X / Z or Ctrl, Shift,
  Alt, wheel, right-drag with capture, left-drag without), and the key table lists `F11`. Units 18, 25 and 80
  have their stale gaps marked fixed; the `TODO(coordinator)` comments and the stub note in `transport.ts` are
  gone.

No image change: the camera only moves when the new keys are held, so no `engine.experiment` switch.

## Tests

- `camera/controllers.test.ts`: Ctrl (left and right) flies down like Z and cancels X; Alt sets `slow` and keeps
  W working; 2 s of W with `slow` travels `FREE_CAM.slow` (0.25) of the normal distance; a Ctrl/Alt whose keyup is
  lost is dropped by the next event that reports it up, and blur releases Alt; `suppressFlightDefault` covers
  Ctrl+A, Alt+D, Alt and Ctrl (down, and up with the flag clear) and leaves a
  lone Shift, W, Alt+F4, Ctrl+C and Meta chords alone.
- `main/windowKeys.test.ts`: F11 in both builds; devtools and reload only in dev; Ctrl+Shift+I by physical key
  on a Russian layout; Ctrl, Alt, Ctrl+W, Alt+W, Alt+E, Ctrl+Z, Ctrl+R, Ctrl+Shift+R and Ctrl+I do nothing; key-up and auto-repeat ignored.
- `e2e/25-cameras.spec.ts` (extended): in free camera, no application menu and no visible menu bar; holding
  Ctrl for 0.6 s lowers the camera by more than 1 m; Alt+W covers less than 0.45 of plain W over 0.7 s; a lone
  Alt press shows no menu bar, keeps the page height and the free camera; with every key up the camera stays
  put.

## E2E evidence

See the PR description for the run numbers (`25-cameras`, `31-open-replay`, `smoke`).

## Contract changes

None. `hotkeys.ts` is unchanged: the free-camera keys are continuous keys read through `isKeyDown`, not hotkey
actions.

## Known gaps

- Playwright sends keys through the DevTools protocol, not through Windows, so the e2e check that Alt shows no
  menu covers Electron's side only. Windows' own Alt handling (the system menu on Alt+Space) is untouched.
- Holding Ctrl or Alt disables the other hotkeys while it is held (the keymap ignores modifier chords on purpose,
  so OS and browser shortcuts keep working): Space does not pause while descending with Ctrl. The user guide says
  so.
- AltGr on European layouts arrives on Windows as Ctrl + right Alt, so holding it in free camera descends slowly.
