# UX & visual style reference (Siege X Match Replay)

## 1. In-game Match Replay

Match Replay = spectator mode on local `.rec` files (Options > General to enable; PC keeps 30 matches since Y11S2).
History: Y6S1 beta · Y8S3 free cam + H hides HUD · Y9S3 caster cards in one row at the bottom (live location, device, health) · Y10S2 Siege X UI rebuild · Y10S3 replay control widget modernised for mouse/keyboard and controller · Y11S1 smoother free cam, remappable move-slow, camera speed/zoom options, redesigned Replay HUD with a "Customize Replay HUD" panel that hides elements · Y11S3.1 fix: entering/leaving Match Replay no longer resets custom team colours (the setting itself dates from Y6S4) · Y11S4 aim indicator showing where each operator aims (Match Replay and Spectator). Sources and confidence: [Public sources](#public-sources-dec-2026).
Drone view exists. Teams are labelled "blue" and "orange". Players outlined in team colours by default.

### Controls (Year 6 guides, unverified for Siege X; plus our additions)

The in-game rows come from 2021 press guides (Dexerto, Siege.gg) and predate two control reworks (Y10S3,
Y11S1). The 2026 research found no current source for any of them, and its verifiers refuted Q / E and
1–5 / 6–0 (0–3): only the Year 6 articles list them. Keep them as our defaults, but confirm each against the
in-game controls menu before calling it parity.

| Key              | Action                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------ |
| Space            | Play / pause                                                                                           |
| U                | Round select                                                                                           |
| L                | Rewind 5 s                                                                                             |
| K                | Cycle speed 0.5x → 1x → 1.5x → 2x                                                                      |
| Q / E            | Previous / next player                                                                                 |
| 1–5 / 6–0        | Follow blue / orange player                                                                            |
| C                | Toggle overhead ↔ first-person                                                                         |
| R                | Show / hide control bar                                                                                |
| PgUp / PgDn      | Zoom                                                                                                   |
| H                | Hide HUD                                                                                               |
| Tab              | Scoreboard (hold)                                                                                      |
| ours: F          | Free cam (WASD + mouse, X up, Z or Ctrl down, Shift ×4, Alt or Caps Lock move slow ×0.25, wheel speed) |
| ours: T          | Third-person follow                                                                                    |
| ours: V          | View the device the player is watching (drone / camera)                                                |
| ours: [ / ] / \\ | Floor down / up / auto (overhead)                                                                      |
| ours: ← / →      | Seek −5 / +5 s                                                                                         |
| ours: Esc        | Back to library / release pointer                                                                      |

Camera modes: first-person of any player; overhead (follow from above, descendant of the 2015 "Tactical View"); free cam; drone & security-camera feeds of the followed player.

### HUD anatomy (spectator HUD; confirm against screenshots)

- **Top centre**: blue score | round timer (→ defuser countdown after plant) | orange score; five operator portraits each side (greyed when dead); round number and ATK/DEF side icons nearby.
- **Kill feed, top right**: stacked rows on translucent dark background: killer (team colour), white weapon icon, headshot icon, victim (team colour). Rows fade after a few seconds.
- **Caster cards along the bottom**: blue left, orange right; operator icon, name, health bar, current gadget; followed player's card highlighted. (No room callout data — omit.)
- **Control bar bottom centre**: play/pause, rewind 5 s, speed, round selector, progress/timeline with event markers (kills, plant, defuse, prep end) — markers come from third-party viewers, not the game.
- **Scoreboard (Tab)**: one table per team: operator icon, name, score (star), kills (target), deaths, assists, ping. Middle band: round history icons (elimination = target, time = timer, objective = diamond with tick) in the winner's colour.
- **First-person HUD**: ammo (mag / reserve), weapon name, health, stance/lean/ADS indicators, "VIEWING DRONE/CAM" label, crosshair (hidden when scoped, zoom < 0.5).
- **Team colours**: relative ("your team" blue, enemy orange by default); options red, orange, blue, purple, green, yellow (+ light blue, pink, white). User setting with defaults blue/orange.

### Public sources (Dec 2026)

A deep-research pass (Dec 2026: 18 sources, 25 claims checked by three adversarial verifiers each) found only
prose in Ubisoft's patch notes and season pages: no layouts, colours, FOV, speeds or audio rules. What held up:

| Claim                                                                                                                     | Season                      | Source                           | Confidence |
| ------------------------------------------------------------------------------------------------------------------------- | --------------------------- | -------------------------------- | ---------- |
| "Customize Replay HUD" panel hides HUD elements; it works in free cam (cursor fix in the Y11S4 addendum)                  | Y11S1 (Mar 2026) on         | Silent Hunt season page, addenda | high       |
| Smoother M&K free cam; move-slow remappable to any input; camera speed and zoom options                                   | Y11S1                       | Silent Hunt season page          | high       |
| Aim indicator in Match Replay and Spectator mode; look (line / cone, colour, default) not described                       | Y11S4 (Vital Signal)        | Vital Signal season page         | high       |
| Match Replay resetting custom team colours on enter / exit was a bug, fixed                                               | Y11S3.1 (22 Sep 2026)       | Y11S3.1 patch notes              | high       |
| Replay control widget modernised for mouse / keyboard and controller                                                      | Y10S3 (Sep 2025)            | High Stakes season page, MP1st   | medium     |
| Spectators see a non-black outline on the bomb objective (black was a bug); "match spectators", may not mean Match Replay | Y11S1 addendum (3 Mar 2026) | Y11S1 patch notes addendum       | medium     |
| All players outlined by default (historical)                                                                              | Y6S1 beta (2021)            | PC Gamer hands-on                | low        |

Refuted: team colours tinting gadgets (the Y11S3.1 "C4 detonator shows as white" fix does not show it).

Open, needs captures from the current game: current keybinds and speed steps; camera transitions and FOV;
player-card, kill-feed and scoreboard layout; the aim indicator's look and default; outline / x-ray defaults;
whether replay audio follows the free / overhead camera; replay vs live post-processing. The viewer draws no
bomb-objective outline: add one only once a capture shows its colour in Match Replay.

## 2. Siege X visual language (verified from the live Siege X site stylesheet)

### Colours

| Token (frozen name) | Hex                                                                                        | Use                                                       |
| ------------------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `bg`                | `#0C0F16`                                                                                  | main background                                           |
| `raised`            | `#151D30`                                                                                  | panels, inset vignettes, text shadows                     |
| `info`              | `#0A3550`                                                                                  | behind monospace date labels                              |
| `muted`             | `#B0BAC6`                                                                                  | muted text (also `rgba(176,186,198,.5)`)                  |
| `slate`             | `#70808F`                                                                                  | secondary text                                            |
| `accent`            | `#FF3D2C`                                                                                  | Siege X red-orange: active borders, button bars, headings |
| `team-a`            | `#2499FF`                                                                                  | blue team (button hover bg with dark text on the site)    |
| `team-b`            | `#F58223`                                                                                  | orange team (inferred)                                    |
| `yellow`            | `#FFC113`                                                                                  | objective / "new" highlights                              |
| `border`            | `rgba(176,186,198,.18)`                                                                    | hairlines                                                 |
| store               | `#DB287F`                                                                                  | buy buttons (unused)                                      |
| seasonal            | yellow `#FFD161/#FFC113/#FFA200`, orange `#F58223/#FE7E00/#FF6D20`, blue `#45ABF3/#36A9E0` | accents                                                   |
| overlays            | `rgba(0,0,0,.5)`, `rgba(12,15,22,.5)`                                                      | translucent panels                                        |

### Type

- In-game UI typeface: **Scout / ScoutCond** family (extracted at runtime from `datapc64_ui_playgo.forge`; commercial — never bundle). Also ScoutMonoNum / ScoutCondMonoNum for numbers.
- Website stack: `GT America Compressed` (display, uppercase) · `FKGrotesk` (body/buttons) · `SimplonMono` (dates/labels) · `ubisans` · fallback `Roboto Condensed`.
- Open fallbacks (bundled via fontsource): **Barlow Condensed** 600/700 (display + HUD numbers with `tabular-nums`), **Archivo** variable (body), **IBM Plex Mono** (labels).
- Frozen font tokens: `font-display`, `font-body`, `font-mono`.

### Layout conventions

- Hard-edged rectangles, no radius.
- Active/hover: `border: solid #FF3D2C; border-width: 1px 1px 4px` (thick bottom accent bar), or a 5 px accent bar fading in; some buttons have a 50×50 solid accent square.
- Buttons 40–42 px tall, body font 600, 14 px/14 px, uppercase.
- Headings: display font, uppercase, e.g. 36/36 px in accent with `text-shadow: 0 0 2px #151D30`.
- Date chips: mono 16/20 px, padding 2px 6px, `#B0BAC6` on `#0A3550`.
- Vignettes: `box-shadow: inset 0 0 150px 100px #151D30`.
- Transitions `.15s ease-in`; hover sometimes `scale(1.15)`.
- Identity: "attack and defence, light and shadow"; UI goal "dark, gritty and tactical", not esports.
- Backgrounds: the game's own hub videos `videos\ui\*.webm` (2560×1440 VP8) — e.g. the newest `y11s*` file — muted, looped, darkened.

## 3. Library screen

Career › Replays style: match list grouped by date; cards with map art, date chip, mode, W/L, score, duration, operators played; filters (map, mode, result); match detail: round list with outcome icons + match scoreboard; open round → player.

## 4. Prior art (for UX ideas only)

RainbowReplays (2D/2.5D, event log, stats), r6tv.online (isometric 2D, trails, FOV cones, timeline, floors, heatmaps), SiegeTrace, Arenyze; r6maps/R6Calls (floors & callouts).
