# User guide

How to install, set up and use R6 Replay Viewer. Problems: [TROUBLESHOOTING.md](TROUBLESHOOTING.md). What the app reads and never distributes: [LEGAL.md](LEGAL.md).

## Requirements in detail

- **Windows 10 or 11, 64-bit**, with a GPU that supports WebGL 2 (any recent DirectX 11/12 card).
- **Rainbow Six Siege X installed.** The Steam location is detected automatically (`C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege`). For other locations, pick the folder in **Settings**.
- **Match Replay enabled in the game** (Options → General). The game keeps your last 30 matches in `<game>\MatchReplay\Match-*`. Turn on the replay archive in **Settings** to keep older ones.
- **An Oodle decompressor DLL** (`oo2core_*_win64.dll`). Siege compiles Oodle into its executable, so the app borrows the DLL from **another game you have installed**. Many games ship one (for example `oo2core_8_win64.dll` or `oo2core_6_win64.dll`). The app searches your Steam libraries automatically and checks each candidate by loading it in a separate worker. If it finds none, **Download from Steam** (on the first-run screen and under **Settings › Assets › Oodle DLL**) fetches `oo2core_9_win64.dll` (0.6 MB) from the depot of Destiny 2, which is free to play: sign in to Steam once with the QR code, Steam adds the game to your library without installing it, and the app keeps the one DLL in its data folder. With a remembered Steam login this happens automatically. You can also set the path there. The DLL is never bundled or redistributed.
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
2. **Oodle**: the app picks the first working DLL it finds. You can change it in **Settings › Assets**.
3. **Asset index**: the app scans the game's `.forge` archives once (about 1–2 minutes, read-only) and stores the index in your profile at `<cache>\index\forge-index.bin`.
4. **Open a round**: the first time you open a map, its 3D scene is rebuilt and cached (roughly 15–40 s). Later opens take a few seconds. The sound index is built once in the same way.

Your settings and caches live in `%APPDATA%\R6 Replay Viewer`:

| Path                      | Contents                                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assets\` (the `<cache>`) | Extracted assets: forge index, map scenes, characters, UI art, decoded sounds. Move it in **Settings › Storage**. Assets of a downloaded game build go to `assets\builds\<build>\`. |
| `cache\`                  | Parsed replay rounds and match summaries.                                                                                                                                           |
| `builds\`                 | Game files downloaded in **Settings › Game files** (one folder per game build). The folder can be changed there.                                                                    |
| `tools\`                  | DepotDownloader and a downloaded Oodle DLL, if the app fetched them.                                                                                                                |
| `logs\`                   | Log files for bug reports.                                                                                                                                                          |

## Using the player

The match **scoreboard** in the library (kills, deaths, assists, headshots and more per player) needs every round of the match read once. The app reads them in the background after the library opens: the scoreboard fills in round by round and its header says **Reading rounds 3/9** until it is done. If a round cannot be read, the scoreboard shows the other rounds and says so (for example **8 of 9 rounds**). Opening a round in the player also reads it.

Open a match in the library and pick a round. The control bar at the bottom has play/pause, rewind, speed, the camera modes, the player buttons and the timeline. Kills, the plant, the defuse and the end of the prep phase are marked on the timeline.

**Hide player names** (Settings › HUD & interface) is a streamer mode: every player name in the HUD, kill feed, scoreboard, name tags, timeline and library becomes a neutral label, "Blue 1" … "Blue 5" and "Orange 1" … "Orange 5", numbered in the same order as the follow keys below. This includes the match details the library fills in while it parses in the background, such as the scoreboard and "Recorded by".

The same section turns single HUD elements on and off: top bar, kill feed, player cards, minimap, first-person HUD, control bar, aim indicators, name tags and crosshair. The team-coloured operator outlines are under **Settings › Graphics › Operator outlines**.

**Settings › Graphics › Target 60 fps** (off by default) lowers the 3D view's resolution, down to two thirds, while the graphics card is what holds the frame rate back; the HUD stays sharp and the image is sharpened after upscaling. It cannot help when the processor is the limit.

**Settings › Graphics › Render quality** has four presets:

| Preset | What it renders                                                                                                                                                                                                                                                                                       |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Low    | For integrated graphics and older laptops. The same exposure and colour grading, an edge-smoothing pass instead of multisampling, no ambient occlusion or bloom, a 1024 px shadow map, 4 shaded lights per surface, operators switch to simpler models sooner, the minimap redraws 10 times a second. |
| Medium | 4× multisampling and bloom, no screen-space ambient occlusion, 2048 px shadows, 8 lights per surface.                                                                                                                                                                                                 |
| High   | The default on a desktop graphics card: up to 1.5× resolution on high-DPI screens, 4× multisampling, ambient occlusion, bloom, 4096 px shadows, 16 lights per surface.                                                                                                                                |
| Ultra  | Up to 2× resolution on high-DPI screens, stronger ambient occlusion, finer indirect light, 24 lights per surface and no texture size cap.                                                                                                                                                             |

On the first start the app looks at the graphics card, its texture limit, the number of processor cores and the memory, and picks a preset for this PC: Low on integrated graphics (Intel UHD / Iris Xe, most AMD Radeon Graphics APUs, GeForce MX), Medium on entry cards (GTX 1050–1650, RX 550–6500) and fast APUs (Radeon 780M), High otherwise. Settings › Graphics then says **Chosen for this PC: Medium · change any time**. Low also sets the draw distance to 400 m. On cards with little video memory the app also turns on **Reduced texture memory**, which leaves out the largest size of every map texture (about a quarter of the map's texture memory; textures look slightly softer up close). Your own choice always wins: once you pick a preset, the app never changes it, and the note turns into **Recommended for this PC**. **Restore defaults** in the Graphics section clears your pick and checks the PC again; so does starting the app on a different graphics card, as long as you have not picked a preset.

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

What a replay shows depends on its season (the match details in the library list the replay's version):

| Season                                | What plays                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| Y11S3, Y11S4 (and newer)              | Everything. A season newer than Y11S4 is decoded with the Y11S4 layout until it is verified.  |
| Y10S4, Y11S1                          | Everything (Y10S4 is verified; Y11S1 was measured with the same layout).                      |
| Y7S1 to Y11S2, except the two above   | Scoreboard, kill feed and outcome only (the legacy reader). Their 3D playback is in progress. |
| Older, or a file that is not a replay | Listed in the library, but the round does not open; the error says why.                       |

A replay is drawn with the game files of its own build: the map, operators, gadgets and weapon attachments come from that build. Your installed game covers its own season. For any other season, **Settings › Game files** downloads the core files and the map that replay needs from Steam with DepotDownloader (sign in once with the Steam app's QR code; there is no password field). With **Download automatically** on, opening such a replay starts the download by itself. Until the files are there, the round still plays, drawn with your installed game's models and, when it has the same map, its map. A full build is about 53 GB; one map and the core files are a few GB.
