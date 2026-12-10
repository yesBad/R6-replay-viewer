# Conventions (all packages)

These apply to every unit. Contracts in `src/contracts/` are **frozen**: changes are additive only (new
optional fields, new union members via interface augmentation). Report any contract edit in your unit doc.

## Time

- `t` = **seconds from recording start** (the `.rec` frame-table seconds), as `number` / `Float32Array`.
- `RoundData.phases`: `prepStart` (≈0), `actionStart`, `plantAt`, `end`. `duration` = last frame time.
- Epoch timestamps (`startTime`, `endTime`) are **ms UTC** numbers.

## Space

- World frame = replay frame: **metres, Z up**, positions are the pawn's **feet**.
- **Yaw** (radians): `0` = facing **+Y**, increasing **counter-clockwise seen from above** (+90° faces −X).
  `yaw = atan2(-forward.x, forward.y)`, `pitch = asin(forward.z)`; `forward = q · (0,1,0)`.
- Quaternions are `[x, y, z, w]` (4 floats per sample in tracks).
- three.js is Y up: use **only** `worldToThree` / `quatWorldToThree` / `WORLD_ROOT_ROTATION_X`
  (`src/math/worldToThree.ts`): `(x, y, z) → (x, z, −y)`, i.e. the world root group has
  `rotation.x = −π/2`. Unit 09 owns any mirroring fix (`MIRROR_X`).
- MapScene instance matrices and CharacterAsset GLBs are in the game/replay frame (Z up).
- Floors: `FloorKey` (`B2 B 1F 2F 3F R`) with z-ranges in `FloorInfo`; select with `floorForZIn` (hysteresis).

## Ids

- 64-bit ids (`U64`) are **decimal strings** — never `bigint` in contracts (structured-clone + JSON safe).
- `MatchId` = the replay folder name (`Match-YYYY-MM-DD_HH-mm-ss-NNNN`).
- `RoundRef` = `{ matchId, roundIndex }` (library) or `{ file }` (direct open).
- `OperatorRef`: any subset of `{ id, key, name, heroName, roleImageUid, rolePortraitUid, side }`;
  `key` comes from `@r6/game-data` (lower snake case, e.g. `thermite`, `solid_snake`).
- Player references inside `RoundData` are **player indices** into `RoundData.players`.

## Data shape

- `RoundData` holds only plain objects, arrays and typed arrays (no classes, Maps, getters, bigint) so it
  crosses IPC / worker boundaries by structured clone.
- Tracks are column arrays: `t: Float32Array` + values (stride 3 for vec3, 4 for quats). Sample with
  `sampleTrack / sampleVec3 / sampleQuat / sampleStep` (`src/math/track.ts`).
- Registries extend through declaration merging, e.g.
  `declare module '@r6/shared' { interface GameEventMap { myKind: MyEvent } }` (same for `IpcInvokeMap`,
  `IpcEventMap`).

## Code

- TypeScript strict ESM, no default exports for library code, Biome formatting (2 spaces, single quotes,
  width 110). Tests are colocated `*.test.ts` (Vitest). Real-data tests are gated by `testEnv().real`
  (`R6_REAL=1`) and must never write into the game folder.
- `@r6/shared` is browser-safe; Node-only helpers are in `@r6/shared/node`.
- Every silent fallback (stand-in model, procedural clip, default lighting, missing texture or sound) records itself
  once per item with `recordFallback(area, item, fallback, reason)` on its load or state path, never per frame and
  never with a player name (`docs/DEVELOPMENT.md` "Fallbacks, logs and diagnostics", unit 124).
- Mocks (`src/mock/`) are the stand-ins for other units' work: `createMockRound`, `createMockMapScene`,
  `createMockCharacter`, `createMockSoundMap`, `mockMediaWav`, `createMockLibrary`.

## Safety / legal

- Never write to the game install or touch the game process. Never commit replays, extracted assets,
  audio, DLLs, wwnames or real player names (tests print counts, not names).
- The Oodle DLL is discovered on the user's machine and never bundled.
- MIT code (r6-dissect & forks, 3DHeat) may be ported with an attribution header. Never copy GPL code
  (R6-Extractor, Reliquary, ooz) or unlicensed code (wwiser, replay-tool outside `dissect/`,
  RainbowForge) — use facts from `docs/research/` and reimplement.
