# UX & visual style reference (Siege X Match Replay)

## 1. In-game Match Replay

Match Replay = spectator mode on local `.rec` files (Options > General to enable; PC keeps 30 matches since Y11S2).
History: Y6S1 beta · Y8S3 free cam + H hides HUD · Y9S3 caster cards in one row at the bottom (live location, device, health) · Y10S2 Siege X UI rebuild · Y11S1 smoother free cam, move-slow, camera speed/zoom options, redesigned Replay HUD with per-element hiding · Y11S3.1 replay uses the user's custom team colours · Y11S4 aim indicator showing where each operator aims.
Drone view exists. Teams are labelled "blue" and "orange". Players outlined in team colours by default.

### Controls (older guides; mirror them, plus our additions)

| Key              | Action                                                                             |
| ---------------- | ---------------------------------------------------------------------------------- |
| Space            | Play / pause                                                                       |
| U                | Round select                                                                       |
| L                | Rewind 5 s                                                                         |
| K                | Cycle speed 0.5x → 1x → 1.5x → 2x                                                  |
| Q / E            | Previous / next player                                                             |
| 1–5 / 6–0        | Follow blue / orange player                                                        |
| C                | Toggle overhead ↔ first-person                                                     |
| R                | Show / hide control bar                                                            |
| PgUp / PgDn      | Zoom                                                                               |
| H                | Hide HUD                                                                           |
| Tab              | Scoreboard (hold)                                                                  |
| ours: F          | Free cam (WASD + mouse, Space/E up, Ctrl/Q down, Shift ×4, Alt ×0.25, wheel speed) |
| ours: T          | Third-person follow                                                                |
| ours: V          | View the device the player is watching (drone / camera)                            |
| ours: [ / ] / \\ | Floor down / up / auto (overhead)                                                  |
| ours: ← / →      | Seek −5 / +5 s                                                                     |
| ours: Esc        | Back to library / release pointer                                                  |

Camera modes: first-person of any player; overhead (follow from above, descendant of the 2015 "Tactical View"); free cam; drone & security-camera feeds of the followed player.

### HUD anatomy (spectator HUD; confirm against screenshots)

- **Top centre**: blue score | round timer (→ defuser countdown after plant) | orange score; five operator portraits each side (greyed when dead); round number and ATK/DEF side icons nearby.
- **Kill feed, top right**: stacked rows on translucent dark background: killer (team colour), white weapon icon, headshot icon, victim (team colour). Rows fade after a few seconds.
- **Caster cards along the bottom**: blue left, orange right; operator icon, name, health bar, current gadget; followed player's card highlighted. (No room callout data — omit.)
- **Control bar bottom centre**: play/pause, rewind 5 s, speed, round selector, progress/timeline with event markers (kills, plant, defuse, prep end) — markers come from third-party viewers, not the game.
- **Scoreboard (Tab)**: one table per team: operator icon, name, score (star), kills (target), deaths, assists, ping. Middle band: round history icons (elimination = target, time = timer, objective = diamond with tick) in the winner's colour.
- **First-person HUD**: ammo (mag / reserve), weapon name, health, stance/lean/ADS indicators, "VIEWING DRONE/CAM" label, crosshair (hidden when scoped, zoom < 0.5).
- **Team colours**: relative ("your team" blue, enemy orange by default); options red, orange, blue, purple, green, yellow (+ light blue, pink, white). User setting with defaults blue/orange.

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
