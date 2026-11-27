# Unit 23 — HUD & scoreboards (`hud`)

Owned: `apps/desktop/src/renderer/src/features/{hud,scoreboard}/**`. Frozen exports kept: `HudLayer`
(`HudLayerProps`), `Scoreboard` (`ScoreboardProps`), `MatchScoreboard` (`MatchScoreboardProps`).

## What was built

### `<HudLayer/>` (Siege X spectator / replay HUD)

| Element (settings key)                                           | Content                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Top bar (`topBar`)                                               | 5 + 5 operator portraits (team colour bar, red X when dead, pulsing red ring + DBNO glyph when down, white bar on the followed player), team-colour score boxes, round clock, ATK/DEF chips, `Round N`, phase line (`Preparation phase`, `Planting defuser`, `Defuser planted`, `Disabling defuser`, …), winner banner (`TEAM B WINS · Defuser disabled`) once `roundEnd` passes.                                                                                                                |
| Clock                                                            | Prep / action countdown from `snap.clock` (fallback: 45 s prep, 180 s action from `phases.actionStart`). After the plant it switches to the **defuser countdown**: red box + defuser glyph. It uses the clock track when that track is in phase 2, otherwise 45 s from plant completion (`phases.plantAt`, else the `plant complete` event). Defused / detonated freeze it. Under 10 s it turns urgent.                                                                                          |
| Kill feed (`killFeed`)                                           | Top right, newest at the bottom, at most 5 rows, 6 s TTL. Rows slide in (WAAPI) and fade over the last 1.2 s. Each row shows the killer in team colour, the weapon name, a headshot glyph and the victim in team colour. Team kills get an accent bar and a `TK` tag. Suicides and environment deaths show only the victim. Rows involving the followed player are outlined. The feed is built from the round's sorted kill index, so it does not depend on `getSceneAt`'s `recentKills` window. |
| Caster cards (`casterCards`)                                     | Bottom row, blue on the left and orange on the right, above the control bar. Each card shows the operator icon, name, health bar (red pulse when DBNO), kills so far, a drone/camera glyph while viewing a device, and a defuser glyph while planting or defusing. The followed card is wider and shows the operator name, an HP number and a white bar. Clicking a card follows that player.                                                                                                    |
| First-person HUD (`fpvHud`, `fpv` / `follow3p` / `device` modes) | Health number and bar, with `DOWN` and a red vignette when DBNO, or `ELIMINATED by <killer>` when dead. Stance pictogram (stand / crouch / prone), lean ◀ ▶, ADS indicator. Ammo `mag / reserve` in red when low (≤ 20 % of the weapon's max magazine), with the weapon name (falls back to the loadout). A **Viewing drone / camera** banner.                                                                                                                                                   |
| Crosshair (`crosshair`)                                          | 4-line cross whose gap grows with speed, and a red reticle dot while ADS. Hidden when scoped (zoom < 0.5), dead or viewing a device, and outside `fpv` / `follow3p`.                                                                                                                                                                                                                                                                                                                             |
| Minimap slot (`minimap`)                                         | `<Minimap/>` (unit 27) at top left, hidden in overhead.                                                                                                                                                                                                                                                                                                                                                                                                                                          |

- **H**: `usePlayback.hudVisible` (bound by unit 22) hides everything and leaves a hidden `data-testid="hud"` with `data-visible="false"`.
- Per-element toggles: each element reads `settings.hud.elements`. `controlBar` and `controlsVisible` decide how much room is reserved at the bottom.
- `settings.ui.reducedMotion` turns off pulses and the slide-in.
- `markReady('hud')` fires when a snapshot exists, and `data-ready` is set on the root.

**Performance.** `getSceneAt` runs once per UI tick (~10 Hz) in `HudLayer`. Every element gets a plain-data model from `model.ts`, with the clock quantised to whole displayed seconds and HP rounded to 0.01. `useStable` deep-compares each model and returns the previous reference while it is unchanged, and every element is `memo`. A typical tick therefore re-renders nothing below `HudLayer`, and the clock re-renders once per second. A test checks that DOM nodes stay identical across ticks. Per-round indices (sorted kills, plant time, roundEnd, device kinds, max magazine, loadout weapon) are cached in a `WeakMap` by round.

**Icons.** `HudIcon` renders the game icon from the asset manifest (`Icon` from `../../ui`) when unit 07/19 has extracted it. Otherwise it draws an original vector glyph in `currentColor`. Operator art always comes from `OperatorIcon`.

### `<Scoreboard/>` (hold Tab)

The Tab scoreboard has one table per team: operator, name (with `REC` on the recording player, a red X when dead, the DBNO glyph when down), score, K, D, A and a ping column.

- **Ping** is not recorded in replays, so that column shows a dimmed bars glyph.
- **K/D** count up to time t. Team kills and suicides are excluded, using the same `creditedKill` rule as the caster cards.
- **Assists** are estimated: an enemy of the victim who damaged or downed them before someone else got the kill.
- **Score and recorded assists** come from `round.scoreboard` once the round is decided. An all-zero recorded scoreboard is treated as unknown.
- **Middle band**: ATK/DEF and team-colour scores, `Round N`, and round-history pips (target, timer or objective glyph in the winner's colour). Earlier rounds come from `useMatch(round.matchId)` (library detail, plus stats reasons). The current round is added once `roundEnd` passes.
- **Recompute**: the lines only recompute when another kill, damage or DBNO event passes (`liveLinesKey`), not on every tick. The event index is sorted, so the result does not depend on event order.

### `<MatchScoreboard/>` (library)

One table per team: team name, final score and a `Victory` / `Defeat` / `Draw` tag.

- Each row shows the operators played (icons from `RoundSummary.operators` when they match `PlayerStats.operators`), name and `REC`, then Score (when present), K, D, A, K/D, HS%, Entry (opening kills–deaths), KOST and Obj (plants + defuses).
- Rows are sorted by score, then kills, then deaths.
- **`result: 'unknown'`** (incomplete or abandoned match) shows "Result unknown — match incomplete or abandoned" and no Victory or Defeat tags.
- Missing stats render a `data-empty` note.
- The row test id is `match-stat-row`, so it does not collide with the library's `match-row`.

## Key numbers (mock round `mock:1`)

| t             | HUD                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------- |
| 30            | prep `0:15`, "Preparation phase"                                                                   |
| 50            | action `2:55`; ammo `30 / 150 · 556XI`; HP 100; crosshair gap 9 px (3 m/s)                         |
| 69.5 → 72     | no feed → 1 row `MockFoxtrot · MPX · headshot · MockBravo`; slot and card for player 1 → dead      |
| 96 (follow 3) | DBNO: `10 DOWN`, red bar, vignette, pulsing slot                                                   |
| 158 / 160     | defuser countdown `0:44` / `0:42`, red box, "Defuser planted"                                      |
| 200           | `0:02` "Disabling defuser", defuser glyph on MockHotel's card                                      |
| 202.5         | "Defuser disabled"                                                                                 |
| 204           | `TEAM B WINS · Defuser disabled`, score 2–2 (the score ticks at `roundEnd`, not at the last frame) |

## Tests

- `hud/model.test.ts` (16 tests): clock, defuser fallback without a clock track, kill feed (before and after 70, fade, TTL, team kill), top bar, caster cards, first-person model, health normalisation (0..1 and raw), crosshair, model stability.
- `hud/HudLayer.test.tsx` (13 tests, happy-dom): renders at 50, 69.5 → 72 → 80, 158 → 160, 200 → 202.5 → 204, 96 (DBNO), 20 (viewing drone) and 75 (eliminated by). Also covers overhead, H toggle, per-element toggles, card click → follow, and DOM stability across ticks.
- `scoreboard/Scoreboard.test.tsx` (14 tests): `liveLines` (K/D, team kill, assists, event-order independence, recorded score incl. real zeros), `roundHistory`, Tab scoreboard at 69 / 72 / 96 / 158 → 204, `MatchScoreboard` (teams, sort, REC, Victory/Defeat, `unknown`, draw, missing stats).

Gates: `typecheck` ok; `lint` is clean for my files (only the known BRIEF.md format error plus other units' warnings); `R6_WORKER=1 bun run test` 75 passed, 4 skipped; `check-owned 23` ok.

## E2E evidence

`apps/desktop/e2e/23-hud.spec.ts` has 6 tests, all passing. It covers seeks 50, 72, 160 and 200 (HUD screenshot, hold Tab for the scoreboard, H hides and restores the HUD, no console errors), DBNO and overhead at 96, and the library match scoreboard.

Screenshots (copied from `e2e/artifacts/23-hud`) are in `%TEMP%\r6-e2e\23\`: `t50.png`, `t72.png`, `t72-hidden.png`, `t160.png`, `t200.png`, `t{50,72,160,200}-scoreboard.png`, `t96-dbno.png`, `t96-overhead.png`, `library-match-scoreboard.png`.

I read them and compared them with `ux-style.md`. They show the top-centre score / clock / portrait bar with the defuser countdown turning red after the plant, the kill feed top right on translucent dark rows, caster cards along the bottom with the followed card highlighted, the first-person health and ammo blocks, and the Tab scoreboard with two team tables and a middle history band. Everything uses hard edges, condensed uppercase type and team colours.

## Contract changes

None.

## Integration needs

- **Unit 22 (playback)**: H (`hud.toggle`) and Tab (`hud.scoreboard`) are already bound in `PlayerScreen`.
  - The HUD reserves 104 px at the bottom when `controlsVisible && settings.hud.elements.controlBar`. If the control bar's height changes, `CONTROL_BAR_PX` in `HudLayer.tsx` should follow.
  - It would help if `ControlBar` also honoured `settings.hud.elements.controlBar`.
  - `getSceneAt` `scores` switch at `phases.end`. The HUD switches at `roundEnd` itself (`displayScores`).
- **Unit 07 / 19 (assets)**: when the manifest has `icons[IconKey]` (kill, headshot, dbno, death, defuser, defuserPlanted, attack, defense, drone, camera, suicide, teamkill), the HUD switches to the real game icons automatically. Operator portraits come through `OperatorIcon`.
- **Unit 05 (stats)**: `MatchScoreboard` shows KOST, Entry and assists as computed. Scaffold stats leave KOST and assists at 0. Round reasons (`stats.rounds[].reason`) drive the history pip glyphs.
- **Unit 04 (health)**: `hp` can be normalised (0..1) or raw (> 1 is treated as raw HP / 100). A missing HP shows `—`.
- **Unit 18 (library)**: the Tab scoreboard calls `useMatch(round.matchId)` for round history. It is cached, and a missing match is ignored.
- **Unit 27 (tactical)**: the minimap is placed at `left-4 top-4` inside `data-testid="hud-minimap-slot"`, with default props (220 px).

## Dependencies needed

None.

## Known gaps

- There is no weapon or gadget icon art; the kill feed shows the weapon **name**. A weapon icon could replace it when a weapon-icon manifest exists.
- The current gadget per caster card is not shown, because the snapshot has no gadget or inventory data.
- Ping is not in replays, so the column is a placeholder.
- In-round score is only known when the round is decided (from the recorded scoreboard).
- Assists before the round is decided are estimated from damage and DBNO events.
- The round label does not distinguish overtime. `header.overtimeRoundNumber` semantics are unconfirmed.
