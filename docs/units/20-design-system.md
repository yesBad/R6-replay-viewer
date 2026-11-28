# Unit 20 — design-system

Siege X look and feel for the desktop renderer: tokens and fonts, the UI kit, the app shell (in-game top nav, hub-video background, screen transitions, launch intro), the full Settings screen and the first-run setup flow.

Branch: `worktree-agent-ad1fa2a9df65dd081` (local only).

## What was built

### Theme (`src/theme`, `src/index.css`)

- Token names in `index.css` are unchanged (bg, raised, info, muted, slate, accent `#ff3d2c`, yellow, team-a/b, border, overlay; fonts display/body/mono/num). Additive tokens: `surface`, `line`, `team-a-ink`/`team-b-ink` (readable text on a team colour), `ok`, `shadow-vignette`, two keyframe animations.
- Base rules live in `@layer base` and kit classes (`.sx-heading`, `.sx-vignette`, `.sx-hatch`, `.sx-range`, `.sx-bg-video`…) in `@layer components`, so Tailwind utilities still win. The reduced-motion override is unlayered and keyed on `html[data-reduced-motion="true"]`.
- `theme/index.ts`: frozen `TOKENS`, plus `SURFACES`, `MOTION` (`.15s ease-in` from the Siege X site, 0.22 s screen fades), `TEAM_SWATCHES` (the nine colours of the game's Match Replay team colour options), `applyTeamColors` (also sets the ink variables), colour helpers (`parseHex`, `luminance`, `readableInk`, `sameColor`), the hub-video candidate list (`hubVideoCandidates`, newest season first), `INTRO_VIDEO` and `loadGameFonts`.
- Game fonts: `loadGameFonts(manifest)` registers every `manifest.fonts` entry (unit 07's ScoutCond regular/bold/italic and the MonoNum variants) with `FontFace`, using the manifest weight (bold = 700) and style. Each file is fetched once and registered under both its extracted name and the compact CSS name (`Scout Cond` → `ScoutCond`). Failures are retried on the next call. The fontsource families (Barlow Condensed, Archivo, IBM Plex Mono) stay as the fallback in each stack.

### UI kit (`src/ui`)

- Restyled and still compatible (same names and props, new optional props only): `Button` (+`sound`, `icon`), `Panel` (+`eyebrow`, `flush`), `TeamChip`, `OperatorIcon` (initials fallback, team bar, dead state), `Icon` (manifest image or built-in SVG glyph for all 23 `IconKey`s; `glyphs.tsx` paths are original), `Spinner`, `ProgressBar` (+`indeterminate`, `tone`) and `formatClock` (unchanged semantics).
- New: `Tabs`, `Slider`, `Toggle`, `Select` (the game's `‹ VALUE ›` cycle selector), `Segmented`, `ColorSwatch`, `PathPicker` (native dialog via `app:showOpenDialog`), `Modal`, `toast`/`ToastHost`, `Tooltip`, `Heading`, `DateChip`, `Kbd`, `Badge` and `formatBytes`.
- Menu sounds (`ui/sound.ts`): `playUiSound('click'|'hover'|'back')` plays the game's own `ui.click` / `ui.hover` / `ui.back` SoundMap recipes, served by `r6snd://`, at master × ui-bus volume on a small dedicated `AudioContext`. It does nothing when there is no SoundMap or no UI category yet, and re-asks after 10 s or after an `assets:status` broadcast. Layers are scheduled against one base time, so the recipe delays stay relative.
- `ui/motion.ts` re-exports `motion/react` and turns animations off under Vitest.

### Shell (`src/shell`)

- `AppShell` keeps its frozen props, plus an optional `background: 'video' | 'plain'`.
  - Top nav (`TopNav`): brand block, condensed uppercase tabs with the 4 px accent bar, and a status cluster (Mock data badge, running extraction jobs, Oodle OK/missing linking to Settings › Assets). During first-run the nav shows "Setup" and the brand is inert.
  - Hub background (`HubBackground`): the game's own `videos/ui/*_hub_*.webm` via `gameFileUrl`, muted, looping, at 55 % behind a shade and vignette. Candidates come from `InstallInfo.hubVideos` when present (newest season first), otherwise from the last clip that played (localStorage) and six known names. If no source loads, it falls back to the static gradient. `data-video` = `off | loading | playing | unavailable`. It is off under reduced motion or when the intro/video setting is off.
  - Screen transitions: fade plus 10 px slide (instant under reduced motion). `MotionConfig`, `ToastHost` and the root `data-reduced-motion` / UI scale are applied for bare screens too.
  - `IntroVideo`: the game's boot-logo clip, once per session, on real runs only (never under mock or e2e, never when launched into a round). Volume is master × music. Click, Esc, Space or Enter skips it.
  - First-run redirect: real runs land on `firstRun` until `settings.ui.firstRunCompleted`, unless launched into a specific screen or round.
- `shell/install.ts`: one shared `install:detect` store for the shell, Settings and first-run, so picking a new game folder refreshes the hub video and both screens together. `installDetails()` reads the optional `version`, `buildId` and `replayCount` defensively.

### Settings (`features/settings`)

In-game Options layout: big title, section tabs with the accent bar, hover-highlighted rows, a right-hand info panel describing the hovered row, footer key prompts, Esc to go back, and "Reset section" behind a confirmation. All changes apply immediately through `settings:update`, and sliders are debounced and committed when released.

- Game & replays:
  - Install status with version, build and replay count when main provides them.
  - Game folder override.
  - Extra replay folders: an "+ Add replay folder" button calls `library:addReplayDir` (falling back to a settings update plus `library:rescan`); remove buttons are per row.
  - Archiving is opt-in: the toggle shows on only when `archiveEnabled && archiveDir`. Turning it on asks for a folder, and changing the folder never switches archiving on by itself.
  - Watch for new matches.
- Assets: Oodle DLL (discovered candidates, manual pick, "Use automatic" = `assets:setOodlePath(null)`), auto-extract, and the index/ui/sound job rows.
- Team colours: `TEAM_COLOR_PRESETS`, per-team swatches, custom colour, swap and a live HUD preview.
- Camera: FOV (with "Use game" from GameSettings.ini), eye smoothing, mouse sensitivity, invert Y and free cam speed.
- Audio: master, every bus, HRTF, occlusion, listener perspective, mute while scrubbing and a test sound.
- Graphics: render quality, texture tier, shadows, draw distance, breakables, operator outlines and movement trails.
- HUD & interface: every HUD element, show/hide all, game videos (hub and intro), reduced motion and interface scale.
- Playback: default speed and camera, autoplay, and follow the recording player.
- Storage: cache folder, cache size, clear per kind (behind a confirmation modal) and app version info.
- Optional paths (`gameDir`, `archiveDir`, `cacheDir`) are cleared by sending `null` in the patch. `''` and `null` both read as unset.
- `markReady('settings')` and `data-ready` are set on the root once settings load.

### First run (`features/firstRun`)

- Four steps (Game install → Oodle → Extract assets → Ready) with a step rail, animated step bodies, Skip / Back / Next / Finish, and completion recorded in `settings.ui.firstRunCompleted`.
- Install step: the detection result, version, build and replay count when available, a manual game-folder picker, and "Use my game FOV".
- Extraction (`jobs.ts`): the index runs first, then ui and sound in parallel, with live `assets:progress` (phase, done/total) and `assets:status` merges. While any job is active, status is polled every 2 s so a missed event never leaves a row stuck. If the index fails or is cancelled, ui and sound are not started.
  - Stale-status guard: a status that predates the run started here (start request still in flight, or a `getStatus` answer requested before the service accepted the run) never overwrites it, unless its `updatedAt` is newer than the start.
  - Cancel works before the jobId is known: the cancel is sent as soon as the jobId arrives, and late "running" events for a cancelled run are ignored.
- Fonts are re-registered as soon as the ui job finishes.
- `markReady('firstRun')` is called once settings and detection are done.

## Key findings

- In Electron, `r6asset://game/videos/ui/y11s3_hub_core_playgo.webm` is served with 206 and plays. A missing clip logs "Failed to load resource" for every `<source>` that 404s, so the shell only tries real listings or known names. React passes a `<source>` error up to the parent `<video onError>`, so the handler checks `e.target === e.currentTarget`.
- Unlayered CSS beats Tailwind's layered utilities. The first pass put base rules outside a layer, and the nav tabs rendered in the body font. Everything now lives in `@layer base` / `@layer components`.
- The e2e Electron window only produces frames when it is captured, so CSS and motion transitions don't progress between screenshots. `snap()` takes screenshots with `animations: 'disabled'` to settle them.
- `mergeSettings` (shared) ignores `null`, so null clears need main-side support (see Integration needs). Until then, clearing a path is a no-op in the mock bridge.

## E2E evidence

`bun run --cwd apps/desktop e2e 20-design-system.spec.ts` passes 3/3, and `smoke.spec.ts` still passes 3/3. Screenshots are in `apps/desktop/e2e/artifacts/20-design-system/` (git-ignored); I read them against `docs/research/ux-style.md`:

- `settings-*.png` (all nine sections, plus the clear-cache modal): condensed uppercase titles, the accent tab bar, hover rows with the left accent tick, and the info panel. Game shows "+ Add replay folder" and the archive toggle OFF without a folder.
- `firstrun-*.png`: the step rail with the accent block, and job rows. Against the scaffold asset service the index shows Error, ui stays "Not started" and sound keeps its status. Injected `assets:progress` drives running 120/314 and 37/80, then done, ready and the library.
- `library-shell.png`, `library-hub-video.png`, `settings-hub-video.png`: nav and transitions. With `core.gameDir` set to the real install, the background video plays (`data-video="playing"`, `currentSrc` = `r6asset://game/videos/ui/y11s3_hub_core_playgo.webm`).

Unit tests: 53 in the owned folders (ui, theme, shell, settings, firstRun). The full `R6_WORKER=1 bun run test` gives 87 passed and 4 skipped. `bun run typecheck` is clean. `bun run lint` is clean apart from the known `docs/units/BRIEF.md` format error (coordinator-owned). `bun run check-owned 20` is ok.

## Contract changes

- `packages/shared/src/contracts/settings.ts`: adds `Settings.ui.firstRunCompleted?: boolean`. It is set by first-run Finish or Skip; undefined means setup never ran.
- No `ipc.ts` change. `InstallInfo.hubVideos?: string[]` is declared through module augmentation in `shell/install.ts`. The optional `version`, `buildId` and `replayCount` are read defensively.

## Integration needs

- Unit 18 (main / install / library):
  - Fill `InstallInfo.hubVideos` with the game-relative `videos/ui/*.webm` listing, plus `version`, `buildId` and `replayCount` (moving `hubVideos` into the contract would let the augmentation go).
  - Treat `null` in a `settings:update` patch as "delete this optional key" (`gameDir`, `archiveDir`, `cacheDir`), and treat a stored `''` as unset.
  - Copy matches to the archive only when `archiveEnabled && archiveDir`.
  - `library:addReplayDir` should persist the folder to `settings.core.replayDirs` and rescan; the renderer already falls back to that when the call is missing.
- Unit 19 (asset service):
  - Emit `assets:progress` for index/ui/sound and broadcast `assets:status`, with `JobState.updatedAt` set when a run starts and ends.
  - Support `assets:setOodlePath(null)` (back to automatic) and report `cacheBytes`.
  - `assets:startJob` should resolve with the jobId right away, not when the job completes.
- Coordinator:
  - `useAssetManifest` should refresh after the ui job finishes, so icons appear without a restart (fonts already reload).
  - The e2e Electron window doesn't tick frames while hidden; consider `--disable-features=CalculateNativeWinOcclusion` in `launchApp`.
- Unit 06 may extend `TEAM_COLOR_PRESETS`; the Teams section renders whatever is listed.
- Unit 29: in-replay sounds stay with the replay audio engine. Menu sounds use their own context and only read the `ui` bus volume.

## Dependencies needed

None. The unit uses the packages already present: motion, zustand, clsx and the fontsource families.

## Known gaps

- Clearing a path needs unit 18's null handling (above); until then the old value stays.
- Team swatch hex values other than blue, orange and yellow are close approximations of the game's swatches, not extracted values.
- The intro and hub video never run in e2e or mock mode by design. Hub playback was verified with a real `core.gameDir` in the shell e2e, which is skipped when the install is absent.
- The info panel on the right of Settings appears only at `xl` widths.

## Follow-up: tintable extracted icons

- `Icon` draws extracted icons listed as monochrome in `TINTED_ICONS` (`ui/index.tsx`) as a `<span role="img" data-icon>`. The span uses a `currentColor` background behind a luminance CSS mask of the PNG. Callers' colours (team, winner, `text-*`) now apply to the real art the same way they apply to the vector glyphs. A `tint={false}` prop, or a `false` entry for a full-colour icon, keeps the `<img>`.
- All 23 extracted icons are greyscale: every pixel has zero saturation. `camera` and `drone` have grey inner detail, which the luminance mask keeps (an alpha mask would fill it solid). `roundLoss.*` shares `roundWin.*`'s art, so it is told apart only by its tint: the round strip uses the winner's team colour.
- The scoreboard round-history pips now use `roundWin.*` (white on the winner's colour) instead of the vector stand-ins.
- Masks load through the existing `r6asset:` CORS and CSP `img-src` setup with no console errors. `e2e/31-icon-tint.spec.ts` (`R6_REAL=1`) checks the tint, the mask URL and the inked pixel share in the round strip and the scoreboard.
- A possible next step is to have forge record a per-icon `mono` flag on `ImageEntry` when it extracts, so that `TINTED_ICONS` no longer has to be kept by hand.
