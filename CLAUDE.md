# CLAUDE.md

Guidance for coding agents working in this repo. Read it before you start; the linked docs have the details.

## What this is

A desktop app (Electron + three.js) that plays back **Rainbow Six Siege X match replays** (`.rec`) with the game's own
map, characters, weapons, effects and sound, extracted locally from the installed game. The goals are **1:1 parity**
with the in-game look and feel (holes, reinforcements, equipment, guns, …) and **smooth 60 fps** playback with lean
GPU, CPU and RAM use.

- Users: `README.md`, `docs/USER_GUIDE.md`, `docs/TROUBLESHOOTING.md`
- Developers: `docs/DEVELOPMENT.md`, `docs/ARCHITECTURE.md`, `packages/shared/CONVENTIONS.md`
- Per-feature reports with measurements: `docs/units/<NN>-<slug>.md`; ground truth on file formats and the game:
  `docs/research/*.md`; merge log: `INTEGRATION.md`; releases: `docs/RELEASING.md`

## Layout

Bun workspaces: `packages/shared` (contracts, mocks, stats), `packages/rec-parser` (`.rec` decoding, per-season
profiles, legacy reader), `packages/forge` (game archive extraction: maps, characters, textures, sound),
`packages/game-data` (operators, weapons, maps, seasons/builds), `apps/desktop` (Electron main, preload, React
renderer, three.js engine under `src/renderer/src/features/engine`).

## Commands

Node must be on `PATH` for Vitest (Git Bash: `export PATH="/c/Program Files/nodejs:$PATH"`); under Bun's runtime the
tests fail to compile WASM.

```
bun install --frozen-lockfile
bun run typecheck && bun run lint && R6_WORKER=1 bun run test     # the gates; all must pass
bunx biome check --write <files>                                   # format (Biome also formats markdown)
bun run --cwd apps/desktop e2e <spec>.spec.ts --retries=0          # Playwright + Electron e2e
```

- Real data: `source .cache/realenv.sh` sets `R6_GAME_DIR`, `R6_OODLE_DLL`, `R6_REPLAY_DIR`, `R6_REAL=1` (local only;
  `.cache/` is gitignored). Real-data unit tests: `R6_REAL=1 bunx vitest run --project <package>`.
- Replay corpus: `MatchReplay/` (gitignored); reference rounds are listed in `docs/DEVELOPMENT.md`.
- Frame cost: `apps/desktop/e2e/46-frame-cost.spec.ts -g "real round"` (`R6_46_DRAWS=1` attribution,
  `R6_46_SHOTS=1` screenshots); look parity: spec 86; overhead per floor: spec 91. GPU timings swing with other load:
  use p10 and interleaved A/B runs.
- The `24-engine` stress fps check also fails on master under machine load; compare back to back against master.

## Conventions

- TypeScript strict ESM; plain objects and typed arrays across boundaries (`packages/shared/CONVENTIONS.md`).
- Contracts (`packages/shared/src/contracts/**`) change **additively only** (new optional fields, new types).
- Renderer changes that can alter the image go behind `engine.experiment({ … })` switches; turn one on by default
  only when image diffs show no visible change against a repeat run. Document defaults in the unit doc.
- Changing forge output (map scene, characters, animations): bump that builder's version on purpose and keep the
  unaffected output byte-identical. Build into a cache dir under `%TEMP%` while experimenting.
- No new dependencies without a reason in the PR. DepotDownloader (GPL-2.0) is only ever run as an external CLI.
- Tests are colocated `*.test.ts`; add unit tests for new decode, posing and selection logic.
- Keep docs current with the change: the unit doc, plus top-level docs when behaviour or workflow changes.

## Privacy and safety (hard rules)

- Replays contain real account names. Never commit replays, real-round screenshots, game files, extracted assets,
  Oodle or other DLLs, or anything under `.cache/`.
- Committed screenshots (`docs/images/`, from `bun run readme:shots`) are taken with **Hide player names** on and
  without x-ray outlines, aim indicators or name tags; the spec fails if a real name is on screen. Still look at every
  image before committing.
- Never write a Steam username, credentials or tokens into the repo, git config or logs (use `<user>` as a
  placeholder). Never write into the game install.

## Workflow

- Branch from `master`; one topic per PR. Wait for CI to be green before merging, and for master's CI to be green
  before tagging a release (`docs/RELEASING.md`: bump `apps/desktop/package.json` and the `bun.lock` version line,
  regenerate and check the README shots, PR, merge, tag `v<version>`).
- Record merges of worker branches in `INTEGRATION.md`.
