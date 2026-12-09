# Releasing

How a release is cut. Packaging details (what goes into the package, targets, signing) are in [DEVELOPMENT.md](DEVELOPMENT.md#packaging).

## Checklist

1. Bump `"version"` in `apps/desktop/package.json` (the marketing version; `scripts/release/version.mjs` adds the commit count for the Windows file version).
2. [Regenerate the README screenshots](#readme-screenshots) for that version and look at every image.
3. Check that [INTEGRATION.md](../INTEGRATION.md#pull-request-log) lists every merged pull request, and that the user-facing docs match what ships.
4. Commit, merge to `master`.
5. Tag and push: `git tag v<version>` then `git push origin v<version>`. The tag must equal the version.

A version with a `-` suffix (`0.2.0-beta.1`) is published as a **pre-release**.

## What the Release workflow does

[`.github/workflows/release.yml`](../.github/workflows/release.yml) runs on `windows-latest` when a `v*` tag is pushed:

1. Install (`bun install --frozen-lockfile`).
2. **Version**: reads `apps/desktop/package.json`; on a tag push it fails unless the tag is `v<version>`. A `-` in the version marks the release as a pre-release.
3. **Typecheck**, then **Lint** (`biome check .`, which also formats Markdown, JSON and YAML: an unformatted docs table fails the release).
4. **README screenshots are current**: `node scripts/check-readme-shots.mjs --version <version>` fails unless `docs/images/shots.json` has that version and every README image exists.
5. **Unit tests**, then `node scripts/release/dist.mjs` (electron-builder with the version stamp).
6. **Packaged self-test** (`R6_SWGL=1`, since runners have no GPU): the packaged exe renders the built-in demo round.
7. Collects `R6ReplayViewer-<v>-setup-x64.exe`, `-portable-x64.exe`, `-win-x64.zip` and `SHA256SUMS.txt`, uploads them as a workflow artifact and publishes the GitHub Release `v<version>` (release notes plus generated notes; files are replaced if the release already exists).

**Trial build:** Actions → Release → Run workflow. The files are uploaded as a workflow artifact. With "draft" checked the run also creates or updates the draft release `v<version>` (collaborators only), and the screenshot check runs too; publishing that draft creates the tag.

## README screenshots

The README images in `docs/images/` are made by the real app on a real round with real game assets, by the Playwright spec [`apps/desktop/e2e/90-readme-shots.spec.ts`](../apps/desktop/e2e/90-readme-shots.spec.ts). CI has no game files, so **they are generated locally before tagging**, and the release fails while `docs/images/shots.json` names an older version.

```sh
source .cache/realenv.sh   # R6_GAME_DIR (game files), R6_OODLE_DLL, R6_REPLAY_DIR, R6_REAL=1
export R6_SHOTS_ROUND="$PWD/MatchReplay/Match-…/Match-…-R04.rec"   # a Siege X round with some action
export R6_SHOTS_CACHE="$PWD/.cache/assets"                         # existing asset cache: no map rebuild
bun run readme:shots
bun run readme:check       # the same check the release runs
```

Without `.cache/realenv.sh`, set `R6_REAL=1` and, if the game is not in the default Steam folder, `R6_GAME_DIR` and `R6_OODLE_DLL` yourself.

The spec opens the round with **Settings › HUD & interface › Hide player names** on, waits until the map and the characters are loaded, and saves `fpv.jpg` (first person just before a kill), `follow.jpg`, `overhead.jpg`, `scoreboard.jpg` and `library.jpg` (JPEG, 1600 × 900) plus `shots.json` (`version`, `date`, and the round as season and map name only). `R6_README_FPV=<t>@<player index>`, `R6_README_FOLLOW=…` and `R6_README_OVERHEAD=<t>` override the automatic picks; `R6_README_OUT` writes elsewhere. On a machine without a GPU (software GL) a run takes several minutes.

The shots are clean views: no x-ray outlines, no aim indicators and no name tags, so the operators and the map read as in the game. The spec also reads the real account names of the match from the main process (and of any other match the library shows) and fails if one of them appears in the text on screen in any shot. That check covers the library's background updates, which once showed real names in the scoreboard and "Recorded by" with names hidden (fixed in 0.2.0-beta.3).

**Before committing, open every image** and check that no player name, gamertag, Steam or Ubisoft account name, or local path with a user name is visible, and that the views look right (no grey map, no mannequins). Never screenshot account or login screens. Keep the set under about 3 MB.
