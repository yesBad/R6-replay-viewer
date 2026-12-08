# R6 Replay Viewer

A Windows desktop app that plays back **Rainbow Six Siege X match replays** (the `.rec` files the game writes to `MatchReplay\`) and aims to look and feel like the in-game Match Replay, with:

- the **real 3D map**, rebuilt from your own game install (meshes, materials and textures),
- a **first-person camera** for every player (plus overhead, free cam, third-person follow and the drone or camera a player is watching),
- **game sound**: gunshots, reloads, footsteps, gadgets, explosions and UI cues, decoded from the game's own sound banks and placed in 3D,
- a spectator HUD (top bar, kill feed, caster cards, first-person HUD), a scoreboard, a tactical minimap, a replay library and a timeline with event markers.

Nothing from the game ships with this app. Everything is read from **your** installation on **your** PC at runtime. See [Legal notes](#legal-notes).

> Not affiliated with, endorsed or sponsored by Ubisoft. Rainbow Six Siege is a trademark of Ubisoft Entertainment.

## Requirements

- **Windows 10 or 11, 64-bit**, with a GPU that supports WebGL 2 (any recent DirectX 11/12 card).
- **Rainbow Six Siege X installed.** The Steam location is detected automatically (`C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege`). For other locations, pick the folder in **Settings**.
- **Match Replay enabled in the game** (Options → General). The game keeps your last 30 matches in `<game>\MatchReplay\Match-*`. Turn on the replay archive in **Settings** to keep older ones.
- **An Oodle decompressor DLL** (`oo2core_*_win64.dll`). Siege compiles Oodle into its executable, so the app borrows the DLL from **another game you have installed**. Many games ship one (for example `oo2core_8_win64.dll` or `oo2core_6_win64.dll`). The app searches your Steam libraries automatically and checks each candidate by loading it in a separate worker. If it finds none, **Settings › Oodle › Download from Steam** fetches `oo2core_9_win64.dll` (0.6 MB) from the depot of Destiny 2, which is free to play: sign in to Steam once with the QR code, Steam adds the game to your library without installing it, and the app keeps the one DLL in its data folder. With a remembered Steam login this happens automatically. You can also set the path in **Settings**. The DLL is never bundled or redistributed.
- **Free disk space** for the local asset cache: a few hundred MB per map at the default texture quality, more at higher tiers.

## Install

Download one of the builds from the [Releases](https://github.com/yesBad/R6-replay-viewer/releases) page:

| Build                                       | What it does                                                                                                                             |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `R6ReplayViewer-<version>-setup-x64.exe`    | Per-user installer (no admin rights needed). You choose the install folder; it adds Start-menu and desktop shortcuts and an uninstaller. |
| `R6ReplayViewer-<version>-portable-x64.exe` | A single executable that runs without installing. It unpacks itself to a temp folder on each start, so it starts a little slower.        |
| `R6ReplayViewer-<version>-win-x64.zip`      | The app folder as a zip: unzip anywhere and run `R6ReplayViewer.exe`. Starts fastest; nothing is installed.                              |

The builds are **not code-signed**. On first launch Windows SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**.

## First run

1. **Game and replays**: the app detects the install and lists the matches in `MatchReplay`.
2. **Oodle**: the app picks the first working DLL it finds. You can change it in Settings.
3. **Asset index**: the app scans the game's `.forge` archives once (about 1–2 minutes, read-only) and stores the index in your profile at `<cache>\index\forge-index.bin`.
4. **Open a round**: the first time you open a map, its 3D scene is rebuilt and cached (roughly 15–40 s). Later opens take a few seconds. The sound index is built once in the same way.

Your settings and caches live in `%APPDATA%\R6 Replay Viewer`:

| Path                      | Contents                                                                                            |
| ------------------------- | --------------------------------------------------------------------------------------------------- |
| `assets\` (the `<cache>`) | Extracted assets: forge index, map scenes, characters, UI art, decoded sounds. Move it in Settings. |
| `cache\`                  | Parsed replay rounds and match summaries.                                                           |
| `logs\`                   | Log files for bug reports.                                                                          |

## Using the player

Open a match in the library and pick a round. The control bar at the bottom has play/pause, rewind, speed, the camera modes, the player buttons and the timeline. Kills, the plant, the defuse and the end of the prep phase are marked on the timeline.

### Keys

Keys follow the in-game Match Replay, with a few additions.

| Key               | Action                                       |
| ----------------- | -------------------------------------------- |
| `Space`           | Play / pause                                 |
| `L`               | Rewind 5 s                                   |
| `←` / `→`         | Seek −5 s / +5 s                             |
| `K`               | Cycle speed (0.5× → 1× → 1.5× → 2×)          |
| `U`               | Round select                                 |
| `Q` / `E`         | Previous / next player                       |
| `1`–`5` / `6`–`0` | Follow a blue / orange player                |
| `C`               | Toggle overhead ↔ first person               |
| `F`               | Free camera                                  |
| `T`               | Third-person follow                          |
| `V`               | View the drone or camera the player is using |
| `[` / `]` / `\`   | Floor down / up / automatic (overhead view)  |
| `PgUp` / `PgDn`   | Zoom                                         |
| `H`               | Hide / show the HUD                          |
| `R`               | Hide / show the control bar                  |
| `Tab` (hold)      | Scoreboard                                   |
| `Esc`             | Release the mouse, or go back to the library |

**Free camera:** click the view to capture the mouse. Use `W` `A` `S` `D` to move, `Space` or `E` to go up, `Ctrl` or `Q` to go down, `Shift` to move 4× faster and `Alt` to move at 0.25×. The mouse wheel sets the base speed.

## Troubleshooting

| Problem                                     | What to try                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| "Game not found"                            | Set the install folder in **Settings**. It is the folder that contains the game's `.forge` files and `MatchReplay\`.                                                                                                                                                                                                                 |
| "No Oodle DLL found"                        | Use **Settings › Oodle › Download from Steam** (Steam QR sign-in), install any game that ships `oo2core_*_win64.dll`, or point the Oodle setting in **Settings** at one. Use a 64-bit DLL. If a candidate fails validation, the app rejects it and tells you why.                                                                    |
| No matches in the library                   | Enable Match Replay in the game and play a match. Check that `<game>\MatchReplay\Match-*` exists, or add other replay folders in **Settings**, then rescan.                                                                                                                                                                          |
| Grey or untextured map                      | The map scene was built at a low texture tier or was interrupted. Raise the texture quality in **Settings**, clear the map-scene cache there, then reopen the round.                                                                                                                                                                 |
| No sound                                    | Check the volume sliders in **Settings**. Game sound needs the Oodle DLL and the one-time sound index; Settings shows its progress. The **Sound Lab** screen plays individual sounds to test playback.                                                                                                                               |
| Black 3D view or a crash on start           | Update your GPU driver. As a last resort, start the app with the environment variable `R6_SWGL=1` to use software rendering (slow).                                                                                                                                                                                                  |
| A replay from an older season fails to load | Siege X replays (Y11S3 and Y11S4) play in full. Older seasons (Y10 and earlier) show the scoreboard, kill feed and outcome; their 3D playback is in progress. The library shows each match's season and what can be shown. A season that is not installed needs its game files: **Settings › Game files** downloads them from Steam. |
| Start over                                  | Close the app and delete `%APPDATA%\R6 Replay Viewer`. This removes settings and every cached asset. Your replays are not touched.                                                                                                                                                                                                   |
| Check that an install works                 | Run `R6ReplayViewer.exe --r6-selftest=%TEMP%\r6-shot.png`. It opens a built-in demo round, saves a screenshot and exits with code 0 when the 3D view and the HUD rendered. It needs no game files.                                                                                                                                   |

Uninstalling (Windows **Settings → Apps** or the Start-menu uninstaller) keeps `%APPDATA%\R6 Replay Viewer`, so a reinstall does not have to extract everything again. Delete that folder if you want it gone.

## Legal notes

- **No game content is distributed.** Maps, models, textures, UI art, fonts and audio are extracted **locally, at runtime, from your own Siege installation** into your own profile folder. Nothing is uploaded, and nothing from the game is bundled with or redistributed by this app.
- **The app only reads** the game folder and your replays. It never modifies the installation and never interacts with the running game.
- **The Oodle DLL is never bundled.** It is proprietary software (© Epic Games Tools) that you already have from another game, or that the app downloads for you from a free Steam game's depot under your own Steam account. The app loads it from where it is.
- **Wwise event names (wwnames)** are never bundled. If enabled, the list is downloaded from [bnnm/wwiser-utils](https://github.com/bnnm/wwiser-utils) at runtime, with attribution.
- The bundled fonts (Archivo, Barlow Condensed, IBM Plex Mono) are open fonts under the SIL OFL 1.1. The game's own Scout fonts are commercial. They are used only when extracted from your install, and never shipped.
- Third-party code and licences: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Replay decoding builds on [r6-dissect](https://github.com/redraskal/r6-dissect) (MIT) and map alignment on [3DHeat-Ext-R6](https://github.com/Holdi601/3DHeat-Ext-R6) (MIT). Wwise Vorbis decoding uses [ww2ogg-ts](https://www.npmjs.com/package/ww2ogg-ts) (BSD-3-Clause, a port of hcs's ww2ogg).
- Rainbow Six, Siege and Siege X are trademarks of Ubisoft Entertainment. This is an unofficial fan tool for viewing your own replays and is not affiliated with Ubisoft.

## For developers

- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md): setup, scripts, environment variables, tests, the e2e harness, packaging and code signing.
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): processes, packages and the data flow from `.rec` and `.forge` files to pixels and sound.
- [docs/research/](docs/research/): the reverse-engineering notes (replay format, forge archives, 3D maps, characters, sound, UX).
