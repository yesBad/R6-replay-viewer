# User guide

How to install, set up and use R6 Replay Viewer. Problems: [TROUBLESHOOTING.md](TROUBLESHOOTING.md). What the app reads and never distributes: [LEGAL.md](LEGAL.md).

## Requirements in detail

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

The builds are **not code-signed**. On first launch Windows SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**. `SHA256SUMS.txt` on the release page lists the checksums.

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

**Hide player names** (Settings › HUD & interface) is a streamer mode: every player name in the HUD, kill feed, scoreboard, name tags, timeline and library becomes a neutral label, "Blue 1" … "Blue 5" and "Orange 1" … "Orange 5", numbered in the same order as the follow keys below.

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

### Free camera

Click the view to capture the mouse. Use `W` `A` `S` `D` to move, `Space` or `E` to go up, `Ctrl` or `Q` to go down, `Shift` to move 4× faster and `Alt` to move at 0.25×. The mouse wheel sets the base speed.

## Older seasons and game files

Siege X replays (Y11S3 and Y11S4) play in full. Older seasons (Y10 and earlier) show the scoreboard, kill feed and outcome; their 3D playback is in progress. The library shows each match's season and what can be shown. A season that is not installed needs its game files: **Settings › Game files** downloads them from Steam.
