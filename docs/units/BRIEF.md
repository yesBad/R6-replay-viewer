# Worker brief (shared by all 30 units)

This brief applies to every unit's prompt, alongside it. Read it fully before starting.

## Goal

We are building a desktop app that plays back **Rainbow Six Siege X match replays** (`<game>/MatchReplay/Match-*/*-Rxx.rec`) and looks and feels like the in-game Match Replay. It reuses the game's **installed assets**, extracted locally at runtime. The user has made three things **mandatory**:

- **working game sound**
- a **first-person camera**
- the **real 3D map**

## Repo and toolchain

- Bun workspaces monorepo (hoisted linker): `packages/{shared,rec-parser,forge,game-data}` and `apps/desktop`.
- TypeScript strict ESM. TypeScript 7 native `tsc` runs via `bun run typecheck`.
- Biome is the linter (`bun run lint`). Vitest runs as projects (`bun run test`). E2E uses Playwright with Electron.
- Desktop stack: Electron 45, electron-vite 6, React 19, zustand 5, Tailwind 4, three r187.
- Read `packages/shared/CONVENTIONS.md`: time, coordinate frame, ids, and the "plain objects + typed arrays" rule.
- The research docs (ground truth, with byte layouts and validation numbers) are `docs/research/{rec-format,forge-format,map3d,characters,sound,ux-style}.md`. Corpus: `docs/research/test-corpus.json`.

## Setup (in your worktree root)

```
bun install --frozen-lockfile      # ~30 s, hardlinks from D:/.bun-cache
node scripts/guard.mjs             # must pass (packages resolve inside your worktree)
```

## Gates (all must pass before you commit)

```
bun run typecheck && bun run lint && R6_WORKER=1 bun run test
bun run check-owned <NN>           # your unit number, e.g. 07
```
Real-data tests are opt-in with `R6_REAL=1`. Run them **for your own package only**.

## Environment (already the defaults in `packages/shared/src/node/testEnv.ts`)

| Env               | Value                                                                                                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `R6_GAME_DIR`     | `C:\Program Files (x86)\Steam\steamapps\common\Tom Clancy's Rainbow Six Siege`                                                                                          |
| `R6_REPLAY_DIR`   | `<game>\MatchReplay`                                                                                                                                                    |
| `R6_OODLE_DLL`    | `D:\SteamLibrary\steamapps\common\Battlefield 2042\oo2core_8_win64.dll`                                                                                                 |
| `R6_FIXTURES_DIR` | `D:\Git\R6ReplayViewer\.fixtures`. Contains `forge-index.bin` (all 314 forges indexed), `mock-mapscene/`, and `clouds/<map>.json` (pawn position clouds per corpus map) |
| `R6_FORGE_INDEX`  | `D:\Git\R6ReplayViewer\.fixtures\forge-index.bin`                                                                                                                       |

Use `testEnv()`, `corpus()`, `corpusRounds()`, `primaryRound()` and `scratchDir(name)` from `@r6/shared/node`. Write outputs to `%TEMP%\r6-e2e\<NN>`, never to the repo or the game folder.

## Rules

1. **Ownership.** Edit only your unit's owned paths (`ownership.json`), plus `docs/units/<NN>-<slug>.md` and `apps/desktop/e2e/<NN>-<slug>.spec.ts`.
   - Frozen files are coordinator-only: package.json files, bun.lock, all configs, `scripts/*`, `e2e/helpers.ts`, `engine/{context,registry,systems}.ts`, `App.tsx`, `main.tsx`.
   - `bun run check-owned <NN>` enforces this.
2. **Other units' work.** Other units are being built **in parallel**. In your worktree they are typed stubs or mocks. Code against their exported signatures; do not reimplement them.
   - Throwaway test-only probes are fine (e.g. a minimal local decoder inside a `*.test.ts` helper to obtain real input), but production code calls the owning unit's API.
   - List what you needed from others under **Integration needs** in your report.
3. **Contracts** (`packages/shared/src/contracts/**`) may change **additively only**: new optional fields, new types, union members. Never rename or remove anything. Prefer declaring types locally or using interface augmentation. Report every contract edit.
4. **Dependencies.** Add none and never commit `bun.lock`. These are already installed:
   - **Forge, audio and shared:** koffi, pngjs, texture2ddecoder.js, fzstd, ww2ogg-ts (if present), @gltf-transform/core
   - **Renderer:** three, three-mesh-bvh, react, zustand, motion, @tanstack/react-virtual, clsx, tailwind
   - **Testing:** happy-dom, @testing-library/react, @testing-library/user-event, @playwright/test

   If something is truly missing, implement it in your package or report it.
5. **Safety and legal.**
   - Never write to the game install or touch the game process.
   - Never commit replays, extracted assets (images, meshes, audio), DLLs, wwnames lists, or real player names. Tests may read real data at runtime.
   - **Licences:** you may port MIT code (r6-dissect and its forks, 3DHeat-Ext-R6) with an attribution header. Never copy GPL code (R6-Extractor, Reliquary, ooz) or unlicensed code (wwiser, RainbowForge, replay-tool outside `dissect/`). Learning facts from them is fine.
6. **Style.** Colocated `*.test.ts`. Public APIs use `@r6/shared` contract types. Keep the existing exported names and signatures of your stubs; they are what other units call.

## Mocks available (from `@r6/shared`)

- `createMockRound(seed)`: 10 players; kills, DBNO, plant/defuse, shots, reloads, view, stance and lean; 2 drones, a camera, a frag.
- `createMockMapScene()`: a textured two-floor building in the mock round's frame.
- `createMockCharacter()`, `MOCK_SKELETON`, `BONE_HASH`.
- `createMockSoundMap()`, `MOCK_MEDIA`, `mockMediaWav(id)`, `mockPlugInfo(id)` (synthetic tones served by main as `r6snd://media/<id>.wav`).
- `createMockLibrary()`, `createMockMatchDetail()`.

The desktop app runs fully on mocks with `R6_MOCK=1`.

## E2E recipe (by unit group)

- **Replay units 01–06.** Run `bun run --cwd packages/rec-parser cli dump --decoder <yours> "<.rec>"` on corpus rounds (unit 05: `cli match <folder>`; units 03 and 06: `cli plot-tracks` → PNG, which you then Read). Check the plausibility thresholds from your research doc:
  - kills ≈ scoreboard
  - 10 players attributed
  - kill-aim p50 ≤ 2.5°
  - shots ≤ magazine between reloads
- **Forge units 07–13.** Run `bun run --cwd packages/forge cli <your-cmd> …` against the real install, writing to `%TEMP%\r6-e2e\<NN>`.
  - Render with `renderPreview`/`writePreview` from `packages/forge/src/core/preview.ts` (map top-down and side, mesh, character in bind pose) and **Read the PNGs**.
  - Compare against the research numbers.
- **Sound units 14–17.** Run your CLI on real data and compare counts with `docs/research/sound.md`. Then write a Playwright spec that decodes sample outputs in Chromium with `decodeAudioInRenderer` (duration > 0, rms > 0, no NaN). Unit 17 also screenshots the Sound Lab.
- **App units 18–29.** Write `apps/desktop/e2e/<NN>-<slug>.spec.ts`:
  - Use `launchApp({ mock: true, screen, round: 'mock:1', view, seek, paused })` with `waitForFeature`, `expectNoConsoleErrors`, `shot(page, '<NN>-<slug>', name)`, `canvasNonBlank` (engine, camera, characters, tactical) and `audioGraphStats` (audio).
  - Run `bun run --cwd apps/desktop e2e <NN>-<slug>.spec.ts` (this builds first).
  - **Read your screenshots** and compare them with `docs/research/ux-style.md`.

  Real-data e2e happens after merge (coordinator).
- **Unit 30.** Run `bun run dist:dir`, then `release\win-unpacked\<exe> --r6-selftest=%TEMP%\r6-e2e\30\shot.png`, and Read the result.

## Report

Write `docs/units/<NN>-<slug>.md` covering:

- what you built
- key findings and numbers
- e2e evidence (paths to screenshots/PNGs in `%TEMP%`)
- **Contract changes**
- **Integration needs**
- **Dependencies needed**
- known gaps

Commit it with your work.

There is no git remote and no `gh`: commit on your branch, then end your final message with `PR: none — local branch <your-branch-name>`.
