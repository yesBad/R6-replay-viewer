# Unit 21: Replay library screen (`library-ui`)

## What I built

`LibraryScreen` is rebuilt as the in-game **Career › Replays** page. Its export and props are unchanged: `LibraryScreen({ matchId? })`.

All files are under `apps/desktop/src/renderer/src/features/library/`.

| File                       | Role                                                                                                                                                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LibraryScreen.tsx`        | Two-pane layout: list (600 px) and detail. Covers loading, error, empty, filtered-empty and detail states, `markReady('library')` / `data-ready`, selection logic, live updates and the rescan button (which has its own progress state).                                                     |
| `MatchList.tsx`            | **Virtualized** list (`@tanstack/react-virtual`, fixed row heights) of day headers and match cards. Roving keyboard focus: ↑/↓, PgUp/PgDn, Home/End select; Enter/→ jumps into the round strip.                                                                                               |
| `MatchDetailView.tsx`      | Map-art banner header (date chip, mode, badges, map name, result, own–enemy score, team names); **Archive** (`library:archiveMatch`) and **Watch replay** actions; match facts; round strip; `<MatchScoreboard>` slot.                                                                        |
| `RoundStrip.tsx`           | One tile per round: number, ATK/DEF side, win-reason icon and score after the round, tinted by the winner's team colour. Click/Enter opens the round with `navigate('player', { round: { matchId, roundIndex } })`. ←/→/Home/End move between tiles; ← on the first tile returns to the list. |
| `FilterBar.tsx`            | Map, mode and sort dropdowns, plus a result segmented control (All / Victory / Defeat / Draw / No result) with faceted counts. The active option gets the 4 px accent bar.                                                                                                                    |
| `MapArt.tsx`, `glyphs.tsx` | Map art fallback chain and SVG glyphs (details below).                                                                                                                                                                                                                                        |
| `model.ts`                 | Pure view-model: de-duplication, faceted filter options, filters, sort, day grouping, formatting, the recording player's perspective (operators played, own–enemy score, side and won/lost per round), reason→`IconKey` mapping, badges, merging live updates.                                |
| `store.ts`                 | Module-level zustand stores. They hold filters, sort and selection (kept across player round trips), the last list and detail (painted instantly on remount), live `library:matchUpdated` details, and per-match archive status.                                                              |

### MapArt and glyphs

- **Map art.** Uses the extracted map art when `AssetManifest.mapArt[worldId]` lists it (its `url`, else `mapArtUrl(worldId)`), and falls back to the glyph if the image fails to load. It never requests art the manifest doesn't list, so missing art causes no 404 console errors.
- **Map glyph.** A deterministic "blueprint" floor plan built by binary space partition, seeded by `crc32(mapKey)` → `mulberry32` from `@r6/shared`.
- **Reason and side glyphs.** Round reasons (target / timer / diamond with tick / flag) and ATK/DEF glyphs, drawn in `currentColor`.
- **`GameIcon`.** Renders `<Icon name>` from the UI kit when the manifest has that HUD icon, otherwise the glyph.

### Behaviour notes

- **Result.** `unknown` is shown as **"No result"** in slate, a neutral colour, never as a loss. Result colours are semantic and do not depend on the team colours: victory `#45ABF3`, defeat accent, draw muted, unknown slate.
- **Score.** Shown from the recording player's side (own–enemy), coloured by team index.
- **Operators.** The operators the recording player played come from `rounds[].operators[recIdx]`, de-duplicated and in play order.
- **Badges.** Archived (yellow), extra folder (info) and mock (slate).
  - Summaries that share a `matchId` (the game copy plus the archive copy) collapse into one row. The game copy wins, and the row is flagged archived.
- **`library:matchUpdated`.** Subscribed once with the preload `on`, typed locally and defensively: the payload is narrowed with `asMatchDetail`, and the subscription is wrapped in `try`. It starts at module import, so updates that arrive while the player is open are kept.
  - Each update invalidates `library:match:<id>` and is overlaid on the list row and the detail, including its stats.
  - The archive state, source, folder and size of the base are kept.
  - An update covering **fewer rounds** than the base is ignored as outdated (the match kept recording after it was parsed).
- **Archive.**
  - The status lives in the store, so it survives switching matches mid-request.
  - A second request while one is in flight is ignored.
  - Errors show inline under the button.
  - On success, the row and detail show the badge and a disabled "Archived" button.
- **Selection.**
  - The first visible match is auto-selected, and that choice is persisted, so re-sorting never moves the highlight.
  - Selection, filters and sort survive opening a round and coming back.
  - The `matchId` prop is applied once per distinct value, synchronously on the first render, and clears filters so the match is visible. A `goBack` that restores the same params therefore keeps the user's later selection.
- **No flashing.**
  - While the next match loads, the previous detail stays on screen, dimmed and `inert`, with `data-stale="true"` and no `data-ready`.
  - On remount, the last list and detail paint at once instead of the skeleton.
  - Day headers ("Today" / "Yesterday" / "Sat 03 Jan 2026") re-render at local midnight.

## Key numbers

- Unit tests (happy-dom): **34** in this feature. `model.test.ts` has 16 and `LibraryScreen.test.tsx` has 18, using `createMockLibrary()` / `createMockMatchDetail()` through a controllable `vi.mock('../../bridge')`.
  - The screen tests cover list and grouping, auto-select, faceted filters, a stale filter value, sort, opening round 2, selection memory, applying the `matchId` prop once, the stale detail, keyboard navigation, archive (success, failure across a match switch, retry), `matchUpdated` (live and after remount), rescan (success and error), loading, empty, error, detail error, and **400 matches virtualized** (fewer than 40 rows in the DOM).
- Full suite: `R6_WORKER=1 bun run test` gives 68 passed and 4 skipped. `bun run typecheck` is clean. `bun run lint` shows only the known `docs/units/BRIEF.md` format error; the 10 warnings are in files I don't own. `bun run check-owned 21` is ok.

## E2E evidence

`apps/desktop/e2e/21-library-ui.spec.ts` passes 2/2 (`bun run --cwd apps/desktop e2e 21-library-ui.spec.ts`). The smoke spec's library test still passes.

1. Launch the mock library and check 3 rows, 3 day headers and the detail. Keyboard ↓ and Home move the selection. The result filter Defeat leaves 1 row and All gives 3; the map filter Clubhouse leaves 1. Select the match, check the detail and its 6 round tiles, open **round 2**, and `waitForFeature('hud')`. No console errors.
2. Rescan keeps the list, sort Map A–Z drops the day headers, a detail is selected, and the view scrolls to the scoreboard. No console errors.

Screenshots (read and compared with `docs/research/ux-style.md`: hard edges, condensed uppercase display type, accent heading, mono date chips on `#0A3550`, 1/1/4 px accent selection border, accent-bar segmented control, team-coloured scores, round history icons in the winner's colour):

- `apps/desktop/e2e/artifacts/21-library-ui/overview.png`
- `apps/desktop/e2e/artifacts/21-library-ui/filtered-detail.png`
- `apps/desktop/e2e/artifacts/21-library-ui/scoreboard.png`
- `apps/desktop/e2e/artifacts/21-library-ui/player-round2.png` (the player after opening round 2)

## Contract changes

None. `library:matchUpdated` is typed locally in `store.ts` as `MATCH_UPDATED_EVENT` with a loose `on` cast, because it is not in this worktree's `IpcEventMap`.

## Integration needs

- **Unit 18.** Emit `library:matchUpdated` (a `MatchDetail` with `stats`) and implement `library:archiveMatch`; the scaffold throws, and the UI shows the error inline. If main's `library:list` / `getMatch` return the parsed data after a background parse, rows and detail stay correct without the overlay.
  - Without `stats`, the scoreboard panel shows a static "Round stats not parsed yet" note.
- **Unit 07 / 19.** Fill `AssetManifest.mapArt[worldId]`. Map art is only requested when it is listed there. They should also fill the HUD icons `roundWin.*`, `roundLoss.*`, `attack` and `defense` so `GameIcon` switches from the SVG glyphs to the game's own icons.
- **Unit 06.** The brief mentions a "game-data SVG glyph" for maps, but `@r6/game-data` has none in this worktree. I generate a deterministic glyph locally (`MapGlyph`). If unit 06 exports one, swap it in `MapArt.tsx`.
- **Unit 23.** `<MatchScoreboard match>` is used as is, as the slot.
- **Data layer (`data/index.ts`, coordinator).** `invalidate()` does not notify hooks that are already mounted, and `useAsync` always starts in `loading` even when the cache already resolved. I work around this locally (overlay store, last list and detail). A versioned or observable cache would remove those workarounds, as well as the one-frame glyph→image swap when a `MapArt` mounts before `useAssetManifest` resolves.

## Dependencies needed

None. It uses only the already installed `@tanstack/react-virtual`, `zustand`, `clsx`, `@testing-library/*` and happy-dom.

## Known gaps

- No real map art or HUD icons in mock mode, so the screenshots show the SVG fallbacks.
- In the mock library every round's win reason is `defuse` (from `createMockRound`), so the strip shows only the objective icon.
- The mode filter keys on `playlist ?? gameMode`. Real playlist names depend on unit 05/06 tables.
- There is no "open folder" action (`app:openPath`). It would be easy to add, but it wasn't requested.

## Follow-up: map art for legacy and alternate world ids

Map art is extracted only under each map's primary world id, but replays can carry a legacy or alternate one (Clubhouse `837214085`, Oregon `231702797556`, and others). `resolveMapArt` in `MapArt.tsx` now tries the replay's exact world id, then every world id of the same map (`mapByWorldId(worldId).worldIds`, then `mapByKey(mapKey).worldIds`). It falls back to `MapGlyph` only when none of them is in `manifest.mapArt`, or when every candidate's image fails to load. `MapArt` is the only renderer consumer of `manifest.mapArt`. `data-art-world` on `[data-testid="map-art"]` names the world id whose art is shown. Tests are in `MapArt.test.tsx`.

The `21-library-ui` e2e has a real-mode test (`R6_REAL=1`) that checks every replay world id in the corpus against the manifest. The current corpus (30 matches, 12 world ids) records only primary world ids, so every map with art shows it directly. Clubhouse and Oregon still show the glyph because their art is not extracted yet; see INTEGRATION.md.
