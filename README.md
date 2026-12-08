# R6 Replay Viewer

A Windows desktop app that plays back **Rainbow Six Siege X match replays** (the `.rec` files the game writes to `MatchReplay\`) like the in-game Match Replay: the real 3D map rebuilt from your own game install, a first-person camera for every player (plus overhead, free cam, third-person follow and the drone or camera a player is watching), 3D game sound, the spectator HUD, a scoreboard, a tactical minimap and a replay library. Nothing from the game ships with the app; everything is read from **your** installation at runtime.

> Not affiliated with, endorsed or sponsored by Ubisoft. Rainbow Six Siege is a trademark of Ubisoft Entertainment.

![First-person view with the spectator HUD](docs/images/fpv.jpg)

| Third-person follow                            | Overhead view                              |
| ---------------------------------------------- | ------------------------------------------ |
| ![Third-person follow](docs/images/follow.jpg) | ![Overhead view](docs/images/overhead.jpg) |
| **Scoreboard**                                 | **Replay library**                         |
| ![Scoreboard](docs/images/scoreboard.jpg)      | ![Replay library](docs/images/library.jpg) |

Screenshots of the real app on a real round, with **Settings › Hide player names** on. They are regenerated for every release ([how](docs/RELEASING.md#readme-screenshots)).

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
- [Development](docs/DEVELOPMENT.md): setup, scripts, environment variables, tests, packaging.
- [Architecture](docs/ARCHITECTURE.md): processes, packages and the data flow from `.rec` and `.forge` files to pixels and sound.
- [Releasing](docs/RELEASING.md): cutting a release and refreshing the README screenshots.
- [Research notes](docs/research/): the reverse-engineering notes (replay format, forge archives, 3D maps, characters, sound, UX).
