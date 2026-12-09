# Legal notes

> Not affiliated with, endorsed or sponsored by Ubisoft. Rainbow Six Siege is a trademark of Ubisoft Entertainment.

- **No game content is distributed.** Maps, models, textures, UI art, fonts and audio are extracted **locally, at runtime, from your own Siege installation** into your own profile folder. Nothing is uploaded, and nothing from the game is bundled with or redistributed by this app.
- **The app only reads** the game folder and your replays. It never modifies the installation and never interacts with the running game.
- **The Oodle DLL is never bundled.** It is proprietary software (© Epic Games Tools) that you already have from another game, or that the app downloads for you from a free Steam game's depot under your own Steam account. The app loads it from where it is.
- **DepotDownloader is never bundled.** To fetch the game files of an older season, the app downloads [SteamRE/DepotDownloader](https://github.com/SteamRE/DepotDownloader) (GPL-2.0) at runtime and runs it as a separate program; none of its code is part of this app. Downloaded builds come from Steam under your own account and stay in your profile folder.
- **Wwise event names (wwnames)** are never bundled. If enabled, the list is downloaded from [bnnm/wwiser-utils](https://github.com/bnnm/wwiser-utils) at runtime, with attribution.
- The bundled fonts (Archivo, Barlow Condensed, IBM Plex Mono) are open fonts under the SIL OFL 1.1. The game's own Scout fonts are commercial. They are used only when extracted from your install, and never shipped.
- Third-party code and licences: see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md). Replay decoding builds on [r6-dissect](https://github.com/redraskal/r6-dissect) (MIT) and map alignment on [3DHeat-Ext-R6](https://github.com/Holdi601/3DHeat-Ext-R6) (MIT). Wwise Vorbis decoding uses [ww2ogg-ts](https://www.npmjs.com/package/ww2ogg-ts) (BSD-3-Clause, a port of hcs's ww2ogg).
- The README screenshots are captures of this app rendering a replay with locally installed game files, with player names hidden. No extracted game files are committed or shipped.
- Rainbow Six, Siege and Siege X are trademarks of Ubisoft Entertainment. This is an unofficial fan tool for viewing your own replays and is not affiliated with Ubisoft.
