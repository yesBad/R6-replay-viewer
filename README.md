# R6 Replay Viewer

A Windows desktop app that plays back **Rainbow Six Siege X match replays** (the `.rec` files the game writes to `MatchReplay\`) like the in-game Match Replay. Nothing from the game ships with the app; everything is read from **your** installation at runtime.

> Not affiliated with, endorsed or sponsored by Ubisoft. Rainbow Six Siege is a trademark of Ubisoft Entertainment.

![First-person view with the spectator HUD](docs/images/fpv.jpg)

| Third-person follow                            | Overhead view                              |
| ---------------------------------------------- | ------------------------------------------ |
| ![Third-person follow](docs/images/follow.jpg) | ![Overhead view](docs/images/overhead.jpg) |
| **Scoreboard**                                 | **Replay library**                         |
| ![Scoreboard](docs/images/scoreboard.jpg)      | ![Replay library](docs/images/library.jpg) |

Screenshots of the real app on a real round, with **Settings › HUD & interface › Hide player names** on and without x-ray outlines, aim indicators or name tags. They are regenerated for every release ([how](docs/RELEASING.md#readme-screenshots)).

## Features

- **The real map** rebuilt from your game install: the game's materials, lighting (GI bake, lamps, sun, sky, exposure), level-of-detail distances and destruction (holes, breaches, barricades, debris).
- **Every camera**: first person for every player (the game's weapon models, attachments, skins and viewmodel animations), third-person follow, overhead with floor plans, free camera, and the drone or camera a player is watching.
- **Operators** with the game's own models, LODs, animations, held gadgets and shields (Blitz, Montagne, Fuze, Clash).
- **3D game sound**: gunfire, footsteps, gadgets and explosions from the game's own banks, with distance and occlusion.
- **Spectator HUD**: top bar, kill feed, player cards, scoreboard, a tactical minimap and a timeline with kills, plant and defuse.
- **Replay library** with match details, an archive for matches older than the game's last 30, and a streamer mode (**Hide player names**).
- **Older seasons**: replays back to Y10S4 decode in full, and the matching game files can be downloaded from Steam in the app.

## Requirements

- **Windows 10 or 11, 64-bit**, with a GPU that supports WebGL 2.
- **Rainbow Six Siege X installed** (the Steam location is found automatically; other folders can be picked in Settings), with **Match Replay** enabled in the game.
- **An Oodle DLL** (`oo2core_*_win64.dll`) from another game you have installed. The app finds one automatically, or downloads it from a free Steam game's depot for you. It is never bundled.
- A few hundred MB of disk space per map for the local asset cache.

## Install

Download the installer, the portable exe or the zip from the [Releases](https://github.com/yesBad/R6-replay-viewer/releases) page. The builds are not code-signed, so Windows SmartScreen may show "Windows protected your PC": click **More info → Run anyway**.

## Quick start

1. Start the app. It finds the game, your replays and an Oodle DLL (check **Settings** if something is missing).
2. Wait for the one-time asset index (about 1–2 minutes; it only reads the game files).
3. Pick a match in the library and open a round. The first time a map opens, its 3D scene is built and cached (roughly 15–40 s).
4. Play: `Space` plays or pauses, `1`–`0` follow a player, `C` toggles overhead, `F` is the free camera, `Tab` the scoreboard.

## Docs

- [User guide](docs/USER_GUIDE.md): first run, where caches live, the player, every key, the free camera, older seasons.
- [Troubleshooting](docs/TROUBLESHOOTING.md): common problems, starting over, uninstalling.
- [Legal notes](docs/LEGAL.md): what is and is not distributed, Oodle, wwnames, fonts, third-party code.
- [Development](docs/DEVELOPMENT.md): setup, scripts, environment variables, tests, renderer switches, packaging.
- [Architecture](docs/ARCHITECTURE.md): processes, packages and the data flow from `.rec` and `.forge` files to pixels and sound.
- [Releasing](docs/RELEASING.md): cutting a release and refreshing the README screenshots.
- [Integration log](INTEGRATION.md): what each merge brought, with measurements.
- [Research notes](docs/research/) and [unit reports](docs/units/): the reverse-engineering notes (replay format, forge archives, 3D maps, characters, sound, lighting) and per-feature reports.
