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

| Build                                       | What it does                                                                                                                                                                                                                                   |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R6ReplayViewer-<version>-setup-x64.exe`    | Per-user installer (no admin rights needed). You choose the install folder; it adds Start-menu and desktop shortcuts and an uninstaller.                                                                                                       |
| `R6ReplayViewer-<version>-portable-x64.exe` | A single executable that runs without installing. It unpacks itself to a temp folder on each start, so it starts a little slower. Fully portable: its data goes into `R6ReplayViewer-data\` next to the exe ([Portable data](#portable-data)). |
| `R6ReplayViewer-<version>-win-x64.zip`      | The app folder as a zip: unzip anywhere and run `R6ReplayViewer.exe`. Starts fastest; nothing is installed. Portable once you create a `R6ReplayViewer-data` folder next to `R6ReplayViewer.exe`.                                              |

The builds are **not code-signed**. On first launch Windows SmartScreen may say "Windows protected your PC". Click **More info → Run anyway**. `SHA256SUMS.txt` on the release page lists the checksums.

## First run

1. **Game and replays**: the app detects the install and lists the matches in `MatchReplay`.
2. **Oodle**: the app picks the first working DLL it finds. You can change it in **Settings › Assets**.
3. **Asset index**: the app scans the game's `.forge` archives once (about 1–2 minutes, read-only) and stores the index in your profile at `<cache>\index\forge-index.bin`.
4. **Open a round**: the first time you open a map, its 3D scene is rebuilt and cached (roughly 15–40 s). Later opens take a few seconds. The sound index is built once in the same way.
   The loading screen stays up until the map, every operator's models (body, head, their detail levels, first-person arms, weapons), the game's animations and the round's equipment (gadgets, weapon attachments, items in hand) are loaded and their shaders compiled, so nothing pops in or stutters when the round starts. If an operator model fails to load, the **Operators** row turns red and the screen says which ones (for example **1 operator model failed: THERMITE body**); **Watch anyway** (or waiting 10 s) plays the round with a plain figure in its place. Later rounds with the same operator do not stop again; the row notes what is still missing. If some equipment cannot be extracted, the screen says why and **Watch with stand-ins** plays the round with simple stand-in shapes for it.

Your settings and caches live in `%APPDATA%\R6 Replay Viewer`, or for a portable build in `R6ReplayViewer-data\` next to
the exe. **Settings › Storage › Data folder** shows which one and opens it:

| Path                      | Contents                                                                                                                                                                            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assets\` (the `<cache>`) | Extracted assets: forge index, map scenes, characters, UI art, decoded sounds. Move it in **Settings › Storage**. Assets of a downloaded game build go to `assets\builds\<build>\`. |
| `cache\`                  | Parsed replay rounds and match summaries.                                                                                                                                           |
| `builds\`                 | Game files downloaded in **Settings › Game files** (one folder per game build). The folder can be changed there.                                                                    |
| `tools\`                  | DepotDownloader and a downloaded Oodle DLL, if the app fetched them.                                                                                                                |
| `logs\`                   | Log files for bug reports.                                                                                                                                                          |

### Portable data

The portable exe keeps everything it writes in `R6ReplayViewer-data\` in the folder you run it from: settings, the
asset cache and forge index, parsed rounds, downloaded game builds, DepotDownloader and Oodle, logs, and Chromium's own
caches and temp files. Move the exe together with that folder and nothing is left in your Windows profile. The zip
build does the same once you create an empty `R6ReplayViewer-data` folder next to `R6ReplayViewer.exe`; without it,
the zip build uses `%APPDATA%\R6 Replay Viewer` like the installer.

- A portable build starts with an empty folder, so it builds the forge index and extracts assets again on first use.
  To keep an existing cache, copy the contents of `%APPDATA%\R6 Replay Viewer` into `R6ReplayViewer-data\` once.
- If the folder next to the exe cannot be written (a read-only drive, or a protected folder such as Program Files),
  the app uses `%APPDATA%\R6 Replay Viewer` instead, and **Settings › Storage › Data folder** says why.
- One exception: after a Steam sign-in for game downloads, DepotDownloader keeps its remembered login in your Windows
  profile (`%LOCALAPPDATA%\IsolatedStorage`). The tool chooses that place, not the app.

## Using the player

The match **scoreboard** in the library (kills, deaths, assists, headshots and more per player) needs every round of the match read once. The app reads them in the background after the library opens: the scoreboard fills in round by round and its header says **Reading rounds 3/9** until it is done. If a round cannot be read, the scoreboard shows the other rounds and says so (for example **8 of 9 rounds**). Opening a round in the player also reads it.

Open a match in the library and pick a round. The control bar at the bottom has play/pause, rewind, speed, the camera modes, the player buttons and the timeline.

The timeline marks kills (tall ticks in the killer's team colour, a white cap for a headshot), players downed (short ticks), the plant and the defuse (diamonds), the detonation and the end of the prep phase. Gadget deployments (drones, cameras and other placed gadgets) are small dots below the line. Hover a marker to see what happened; **click it** to watch from 2 s before it. Gadget dots answer from their own strip just below the line: point a little lower to hover or click one, while a click on the line itself still seeks to that spot. Drag anywhere on the timeline to scrub: the view follows the pointer and lands exactly where you let go. **Previous / next event** (the buttons on either side of play in windows 1280 px and wider, or `↑` / `↓`) jumps from one marker to the next in the same way, skipping the gadget dots. `,` and `.` pause and step one frame (1/60 s) back or forward; holding them steps continuously. `-` and `=` step the speed through 0.25×, 0.5×, 1×, 1.5×, 2× and 4×, and so does the mouse wheel over the speed button; `K` keeps the in-game cycle.

Until the round is ready, a loading screen shows each step (replay data, map scene, map, operators, renderer) with its progress, and where the round came from (for example **From memory cache** or **Parsed (9.1 MB)**). Once the app has seen how long a step takes on your computer, it also shows the time left, for example **About 12 s left**. That estimate improves with every load. The first time a map is opened, and again after a game update, its scene is built from the game files, which takes about a minute.

**Hide player names** (Settings › HUD & interface) is a streamer mode: every player name in the HUD, kill feed, scoreboard, name tags, timeline and library becomes a neutral label, "Blue 1" … "Blue 5" and "Orange 1" … "Orange 5", numbered in the same order as the follow keys below. This includes the match details the library fills in while it parses in the background, such as the scoreboard and "Recorded by".

The kill feed shows the weapon as the game's own white silhouette, read from the replay's game files. Until the icon is loaded, and for replays of seasons read by the legacy reader, it shows the weapon's name instead.

The same section turns single HUD elements on and off: top bar, kill feed, player cards, minimap, first-person HUD, control bar, aim indicators, name tags and crosshair. The team-coloured operator outlines are under **Settings › Graphics › Operator outlines**.

**Settings › Graphics › Target 60 fps** (off by default) trades detail for frame rate while playback runs below 60 fps. It works out whether the graphics card or the processor holds the frame rate back and lowers one thing at a time. For the graphics card: the 3D view's resolution (down to two thirds; the HUD stays sharp and the image is sharpened after upscaling), anti-aliasing, ambient occlusion and, last, the bounced light. For the processor: the minimap's refresh rate, the depth pre-pass and the draw distance (300 m, then 200 m). When there is headroom again it puts them back, newest first. A change that did not help is undone and left alone for a while, so the picture does not keep flipping.

**Performance overlay** (Settings › Graphics, or `F3`) shows the frame rate, frame times (median and worst 1 %), the processor's and the graphics card's milliseconds per frame, draw calls and triangles, and what Target 60 fps has changed. The fps figure is green at 55 and above, amber from 40, red below. The first line ends with your display's refresh rate as the app measures it (for example **54 Hz**): the frame rate cannot go above it.

If playback stays under 55 fps for about 20 seconds while Target 60 fps is off, the player asks once: **Playback is running at N fps. Enable Target 60 fps?** **Enable** turns it on. **Not now** hides the question until the next start. **Don't ask again** stops it for good. It only counts while a round plays in the focused window, not while paused, loading or seeking, and only when the viewer itself is the limit. On a display that refreshes below 55 Hz the limit is that display's rate: 53 fps on a 54 Hz display is as fast as it can show, so it does not ask. Target 60 fps also measures the display's refresh rate when playback starts and aims for it, instead of trying to beat it.

**Settings › Graphics › Render quality** has four presets:

| Preset | What it renders                                                                                                                                                                                                                                                                                                                               |
| ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Low    | For integrated graphics and older laptops. The same exposure and colour grading, an edge-smoothing pass instead of multisampling, no ambient occlusion or bloom, a 1024 px shadow map, 4 shaded lights per surface, operators animated as at the other presets but switching to simpler models sooner, the minimap redraws 10 times a second. |
| Medium | 4× multisampling and bloom, no screen-space ambient occlusion, 2048 px shadows, 8 lights per surface.                                                                                                                                                                                                                                         |
| High   | The default on a desktop graphics card: up to 1.5× resolution on high-DPI screens, 4× multisampling, ambient occlusion, bloom, 4096 px shadows, 16 lights per surface.                                                                                                                                                                        |
| Ultra  | Up to 2× resolution on high-DPI screens, stronger ambient occlusion, finer indirect light, 24 lights per surface and no texture size cap.                                                                                                                                                                                                     |

On the first start the app looks at the graphics card, its texture limit, the number of processor cores and the memory, and picks a preset for this PC: Low on integrated graphics (Intel UHD / Iris Xe, most AMD Radeon Graphics APUs, GeForce MX), Medium on entry cards (GTX 1050–1650, RX 550–6500) and fast APUs (Radeon 780M), High otherwise. Settings › Graphics then says **Chosen for this PC: Medium · change any time**. Low also sets the draw distance to 400 m. On cards with little video memory the app also turns on **Reduced texture memory**, which leaves out the largest size of every map texture (about a quarter of the map's texture memory; textures look slightly softer up close). Your own choice always wins: once you pick a preset, the app never changes it, and the note turns into **Recommended for this PC**. **Restore defaults** in the Graphics section clears your pick and checks the PC again; so does starting the app on a different graphics card, as long as you have not picked a preset.

**Settings › Graphics › Keep 3D view loaded** (Auto by default) keeps the 3D view's shaders, the last map and the last round's operators while you are back in the library, so the next round skips most of the loading: the shaders are compiled already, and on the same map the map is already there. Auto gives that memory back on computers with 8 GB of RAM or less and whenever memory runs low; On always keeps it, Off frees it every time you leave a round.

### Keys

Keys follow the in-game Match Replay, with a few additions.

| Key               | Action                                                            |
| ----------------- | ----------------------------------------------------------------- |
| `Space`           | Play / pause                                                      |
| `L`               | Rewind 5 s                                                        |
| `←` / `→`         | Seek −5 s / +5 s                                                  |
| `K`               | Cycle speed (0.5× → 1× → 1.5× → 2×)                               |
| `-` / `=`         | Slower / faster: 0.25× to 4× (or the wheel over the speed button) |
| `↑` / `↓`         | Previous / next event (2 s before it)                             |
| `,` / `.`         | One frame back / forward (pauses)                                 |
| `U`               | Round select                                                      |
| `Q` / `E`         | Previous / next player                                            |
| `1`–`5` / `6`–`0` | Follow a blue / orange player                                     |
| `C`               | Toggle overhead ↔ first person                                    |
| `F`               | Free camera                                                       |
| `T`               | Third-person follow                                               |
| `V`               | View the drone or camera the player is using                      |
| `[` / `]` / `\`   | Floor down / up / automatic (overhead view)                       |
| `PgUp` / `PgDn`   | Zoom                                                              |
| `H`               | Hide / show the HUD                                               |
| `R`               | Hide / show the control bar                                       |
| `Tab` (hold)      | Scoreboard                                                        |
| `F3`              | Performance overlay                                               |
| `F11`             | Full screen                                                       |
| `Esc`             | Release the mouse, or go back to the library                      |

### Free camera

Press `F` (or pick Free in the camera buttons), then:

| Input              | Action                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------- |
| `W` `A` `S` `D`    | Move along the view                                                                       |
| `X`                | Up                                                                                        |
| `Z` or `Ctrl`      | Down                                                                                      |
| `Shift` (hold)     | 4× faster                                                                                 |
| `Alt` (hold)       | 0.25× (slow)                                                                              |
| `Caps Lock` (hold) | 0.25× (slow), the game's move-slow key; change it under **Settings › Camera › Move slow** |
| Mouse wheel        | Base speed (×0.1 to ×16; **Settings › Camera › Free cam speed**)                          |
| Right-drag         | Look around; the mouse is captured while the button is held                               |
| Left-drag          | Look around without capturing the mouse                                                   |

`Space` stays play / pause and `Q` / `E` still switch players, so they do not fly the camera. While `Ctrl` or `Alt` is held, the other keys (pause, player switch) wait until you let go. Mouse sensitivity and Invert Y are under **Settings › Camera**. The free camera works while paused.

## Diagnostics

**Settings › Diagnostics** is for bug reports:

- **Copy diagnostics** copies a report on this PC (app version, graphics card, driver and limits, quality preset and the settings you changed), the game install (its Steam build and whether the app knows it), the game files and the round you opened last. It works without a round too.
- **Save debug report…** saves the same report and the end of the log files as one `.txt` file. Attach it to a bug report.
- **Open logs folder** opens `%APPDATA%\R6 Replay Viewer\logs` (a portable build: `R6ReplayViewer-data\logs`). The app keeps two log files of up to 2 MB each with its warnings and errors.
- **Check game files** reads a few representative parts of the game in the background (the file index, one block of each main archive, a map, an operator, a weapon and its scope, a sound bank, the animation sections) and shows what fails and why. It can be cancelled; the result goes into the report.
- **Fallbacks this session** lists everything that loaded as a stand-in instead of the game's own model, clip, texture or sound (for example a plain gun or scope, a stand-in operator, procedural motion, default lighting), how often, and why. The performance overlay (`F3`) and the loading screen show the count when there is any.

Reports and logs never contain player names, account or Steam names or your Windows user name.

## Older seasons and game files

What a replay shows depends on its season. Every match in the library carries a season chip (for example **Y10S4**), and the match details list the season and the replay's version:

| Season                                | What plays                                                                                    |
| ------------------------------------- | --------------------------------------------------------------------------------------------- |
| Y11S3, Y11S4 (and newer)              | Everything. A season newer than Y11S4 is decoded with the Y11S4 layout until it is verified.  |
| Y10S4, Y11S1                          | Everything (Y10S4 is verified; Y11S1 was measured with the same layout).                      |
| Y9S3                                  | Everything (verified on two builds). One player in a few rounds may have no 3D track.         |
| Y7S1 to Y11S2, except the three above | Scoreboard, kill feed and outcome only (the legacy reader). Their 3D playback is in progress. |
| Older, or a file that is not a replay | Listed in the library, but the round does not open; the error says why.                       |

The library marks the matches that will not play completely, so a round never opens to an empty map without a word:

- **Partial** (yellow): an older replay format read by the legacy reader. The match details say what plays (players, kill feed, plant and defuse, round clock, winner) and what the format does not hold (player positions, weapons, devices, health, destruction). In the player, a notice under the top bar says the round has no player movement; the kill feed, timeline markers, scoreboard and clock still work. **Hide** closes the notice for that round, and `H` hides it with the HUD.
- **Unverified** (blue): a full replay from a game build that was not checked on real replays. It plays with the closest known layout; some players, weapons or devices can be missing or wrong.
- **Read errors** (red): some rounds of the match could not be read (often a file cut short when the game closed). A round that does not open says why; the others play normally.
- **Unsupported** (red): the viewer cannot read the rounds yet. The match stays listed with what its file headers hold.

Hover a badge for the reason (the version, build and layout the reader used, or the read error). The notices never show player names or folder paths.

A replay is drawn with the game files of its own build: the map, operators, gadgets and weapon attachments come from that build. Your installed game covers its own season. For any other season, **Settings › Game files** downloads the core files and the map that replay needs from Steam with DepotDownloader (sign in once with the Steam app's QR code; there is no password field). With **Download automatically** on, opening such a replay starts the download by itself. Until the files are there, the round still plays, drawn with your installed game's models and, when it has the same map, its map. A full build is about 53 GB; one map and the core files are a few GB.

Some builds cannot be downloaded because the app does not know their Steam depot manifests. This covers builds released between mid-March 2024 and mid-February 2025 (the later Y9S1 patches to Y9S4, including the Y9S3 replays of late 2024), builds before September 2023, and a build newer than the app. The game-files line of such a round says which case it is; update the app for a newer build.

Some maps changed since older replays were recorded (for example Coastline, Kanal, House, Oregon and Presidential
Plane in Y10S4, Outback in Y11S1). Your installed game only has their current layout, so the loading screen says
**Older map layout**, names the map and the replay's season, and offers what can get it: **Download Y10S4 map files**
(after a Steam sign-in when needed; the screen stays up, **Show downloads** opens Settings › Game files), or, for a
season whose files cannot be downloaded (Y9S3), says so. **Show current layout (geometry may differ)** draws the
round on the map's current layout instead: walls, doors and holes may not match what was played. It is never chosen
by itself and lasts until the app is closed. **Watch without map** plays the round without one.
