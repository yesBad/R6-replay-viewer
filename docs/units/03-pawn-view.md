# Unit 03: pawn and view tracks (`pawn-view`)

Branch `worktree-agent-ac9d873d14cfb83c0`, based on the `scaffold` tag.

## What was built

### `channels/possession`: `decodePossession(ps, ctx)`

- **`parse.ts`** parses every bit of the possession channel `35C4A4AC`. Records are `u8 count` × `{u64 playerId, u16 flags, fields}`. They are deltas; the static snapshot holds the full state. Fields are written in this order:

  | Bit    | Payload                                                 |
  | ------ | ------------------------------------------------------- |
  | 0x08   | slot u8                                                 |
  | 0x10   | team u8                                                 |
  | 0x20   | recording-player flag u8                                |
  | 0x40   | index u8                                                |
  | 0x80   | view type u8                                            |
  | 0x100  | viewed entity u64                                       |
  | 0x1000 | yaw f32, pitch f32. Written **before** 0x400 and 0x800. |
  | 0x400  | body pawn u64 (0 = dead)                                |
  | 0x800  | spectated player id u64 (all-ones = none)               |
  | 0x2000 | `u32 n` × `{u64 playerId, u8}`                          |

  Bits 0x01, 0x02, 0x04 and 0x200 carry no payload. The parser never throws; it reports `exact=false` on unknown bits or truncation.
- **`possessionTimeline`** builds de-duplicated per-player change lists: bodies, viewed device plus the view type in effect, look angles, and spectating. It is memoised per `PacketStream` and per header id map.
- **`pawnToPlayer`** comes from the 0x400 body. A player can own several pawns: Skopós shells and respawns all map to their owner. On a conflict, the first player that claimed the pawn keeps it and a warning is logged.
- **Fallbacks** cover header players that never get a body:
  1. the player-link trailer of a likely pawn's initial update, which ends with the owner's header player id;
  2. the scaffold byte-search heuristic.

  Neither fallback fired on the corpus.
- **Outputs:** `presence` spans (body changes; 0 = death), `viewing` segments (0x100 + 0x80), `lookAngles` (0x1000) and an additive optional `spectating` (0x800). `PossessionResultExt` extends `PossessionResult` with that one optional field.

### `channels/entities`: `decodePawns(ps, ctx)` (`pawnPayload.ts` holds the byte layouts)

Each pawn update `u32 class, u16 mask` is decoded as follows.

- **Transform.** The position (feet) is present when `(mask & 0x180) == 0x180`. The body quaternion is present when `(mask & 0x280) == 0x280`.
- **Foot IK.** Each foot is `[00][LeftFoot 0x58988870 | RightFoot 0x9B14362C][f32 x,y,z,1, quat×4, 1]`, which is 40 bytes from the hash. Targets are local to the pawn root.
- **Hand targets.** Each hand is `[07|0b][LeftHand 0xB675F36C | RightHand 0x75F94D30][u16][u64 entity]`, the held entity. Only changes are emitted, to `ik.held`.
- **Camera block** (the last component when `mask & 0x08`):
  - Optional header: `A5F3B2A5, u32 1, f32`, sometimes followed by `u8 n` × 15 B.
  - Then `u32 flags`:

    | Flag    | Payload                       |
    | ------- | ----------------------------- |
    | 0x2     | view quat                     |
    | 0x8     | zoom f32                      |
    | 0x10    | f32                           |
    | 0x20    | u64 entity                    |
    | 0x40    | f32                           |
    | 0x80    | f32                           |
    | 0x100   | u8                            |
    | 0x200   | 24 B                          |
    | 0x400   | 9 B                           |
    | 0x40000 | `u32 n` × 8 B                 |
    | 0x80000 | `A644FE30` marker + speed f32 |
    | 0x4000  | stance u8                     |
    | 0x8000  | lean u8                       |

  - Terminated by `0`, or by `1` plus one byte.
  - An optional mask-0x04 player-link trailer follows: `10 00`, `07` + 10 B, or `0f` + 14 B.
  - The header alone can be the whole block, with no flags. That means no view field changed.
  - The block is found by the magic anchor first. If that fails, a backward scan looks for a block that consumes the payload exactly.
  - Some pawns carry an unidentified 62-byte component (`u32 0x98C11363`, mostly zeros) just before the camera block. When that component ends a mask-0x08 update, the update has no camera block at all (`cameraAbsent`). Such updates are not counted as parse failures. Y10S4 and Y11S1 write the component one byte shorter (61 bytes, without the leading `u8 1`; `CamLayout.preCamLength`, unit 143).
  - Full-state (spawn) records, where `mask & 0x1ff0 == 0x1ff0`, carry the view quaternion at magic+19. Only that quaternion is decoded from them.

**Held state is kept per pawn**, because every field is replicated only when it changes:

- Every update of a mapped pawn updates that pawn's state.
- Samples reach the player's track only inside the pawn's possession window.
- When possession switches (Skopós shell swap, respawn), a **snapshot** of the new pawn's held state is emitted at the switch time: position, body, view, IK and held entity. An idle shell therefore shows its real position and view at once.
- The first body also contributes its pre-possession samples. The last body keeps its post-death (corpse) samples.

`PlayerTrack` is then filled as follows:

- `t/pos` and `bodyT/bodyQ` at about 28.6 Hz while moving.
- `view {t, q, zoom, stance, lean, speed}`. Every sample carries the full held state. Before any view is replicated, the view starts from the body facing.
- `ik {t, lFoot, rFoot, held}`.
- `presence`: the same spans as decodePossession.
- `viewing`, `lookAngles` and `spectating` (derived with the same helpers as decodePossession).

The module also exports:

- `EYE_HEIGHT_BY_STANCE = [1.64, 1.23, 0.66]` and `LEAN_EYE_OFFSET = [0, -0.10, 0.13]`;
- `pawnDecodeStats(ps)`, for diagnostics.

### `cli calibrate-eye` (`entities/cli.ts`, `entities/calibrate.ts`)

Run it as `bun run --cwd packages/rec-parser cli calibrate-eye [<match folder | .rec>…] [--edge] [--json]`. It defaults to the test corpus, prints counts and angles only, and catches failures per round.

How it works:

- **Kill source.** Kills come from unit 01's `decodeMatchEvents`. While that returns none, a **calibration-only** kill-feed probe reads the kill-feed entity directly: marker `23 <ent> 59 34 E5 8B 04 <u32 0>`, then props `BA3C13D9` killer name, `700F19AC` victim name and `4EA45BC3` headshot. Names are matched in memory and never printed.
- **Aim error.** For each kill it compares the view forward with the vector from the killer's eye to the victim's chest (or head, for headshots). The chest point is the victim's feet + 0.825 × eye height, from the bind-pose chest and head bones.
- **Standing eye height** is anchored to the bind-pose Head bone (1.641 m).
- **Crouch and prone eye heights** come from a 1 cm grid search that minimises the median aim error.
- **Lean offsets** are the 1/d-weighted median lateral miss for each lean state.

## Key findings and numbers (30 corpus rounds)

| Check                                                               | Result                                                                                                                           |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Possession records parsed exactly                                   | **100 %** (149,125 records)                                                                                                      |
| Rounds with every header player attributed (pawn + presence + view) | **30 / 30**. 4 rounds have only 9 header players; the missing player is absent from possession too, so there are no unknown ids. |
| Camera block parsed (mask 0x08 updates)                             | **99.94 %** (609,523 / 609,901); worst round 99.87 %; no pawn warnings in any round                                              |
| Kill aim, calibrated model, 211 kills: chest p50 / p75 / p90        | **2.36° / 3.62° / 6.24°**; target (head for headshots) p50 1.87°; 96 % < 10°                                                     |
| Kill aim, prior model (1.6 / 1.1 / 0.4, no lean)                    | chest p50 2.52°, p90 7.19°                                                                                                       |
| View yaw vs body yaw (same-time samples within 0.5°)                | 95.4 %                                                                                                                           |
| Speed median by stance (stand / crouch / prone, m/s)                | 3.12 / 1.90 / 0.73                                                                                                               |
| Zoom                                                                | 1.0 hip; 0.9–1.0 for 1×–1.5× sights; about 0.42 for scopes; < 0.1 % of samples outside (0.3, 1]                                  |
| Stance / lean values                                                | always ≤ 2                                                                                                                       |
| Planted-foot IK z (median of the lower foot)                        | 0.03–0.2 m (bind foot 0.114)                                                                                                     |
| `decodePawns` time                                                  | 190–260 ms (Villa R01), about 90 ms (Clubhouse R03)                                                                              |

`cli calibrate-eye` output:

```
stance   kills  source  eye height (m)  prior (m)  median aim (deg)  implied h p50 (m)
stand      120  anchor            1.64       1.60              1.89               1.54
crouch      75  grid              1.23       1.10              1.85               1.15
prone       12  grid              0.66       0.40              1.39               0.53
lean     kills  lateral offset (m, + = right)
none        15      0.07
left(1)    102     -0.10
right(2)    90      0.13
model: stand 1.64 / crouch 1.23 / prone 0.66 m; lean L -0.10 / R 0.13 m
```

Other findings:

- **The view quaternion has no lean roll** on Y11S3 data; roll is always ≈ 0. Lean comes only from the `lean` u8, so renderers must synthesise the roll and the lateral eye offset.
- **Skopós:** both shells are pawns of the same player, and possession 0x400 swaps between them. The inactive shell keeps replicating. Its samples are not written to the player's track while the other shell is possessed.
- **Spectating (0x800) is replicated only for the recording player.** At most one track per round has `spectating` (19 of 30 rounds).
- **Unassigned "likely pawns"** in `rawTransforms.likelyPawns` are drones and other remote-controlled devices (unit 04).
- **Tokenizer bug:** the core property tokenizer misaligns on the kill-feed entity, so the probe tokenizes starting at the `23` marker itself.

## E2E evidence (`%TEMP%\r6-e2e\03`)

| File                                 | What it shows                                                                                                           |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `dump-villa-R01.txt`                 | `cli dump --decoder pawns` output: 10 tracks, warnings `[]`                                                             |
| `dump-clubhouse-R03.txt`             | `cli dump --decoder pawns` output: 10 tracks, warnings `[]`                                                             |
| `villa-R01.png`, `clubhouse-R03.png` | `cli plot-tracks`: all 10 pawns. The building layout, corridors and spawn paths are clearly visible.                    |
| `villa-R04-killrays.png`             | Decoded tracks with every kill drawn as a view ray from the killer (green); all 7 rays pass through their victims (red) |
| `calibrate-eye.txt`                  | Full `cli calibrate-eye` output (above)                                                                                 |

Tests:

- `R6_WORKER=1 bun run test`: 45 passed, 8 skipped.
- `R6_REAL=1 vitest run packages/rec-parser/src/channels/{entities,possession}`: 15 passed in 14 s. These cover attribution, camera parse ≥ 99 %, zoom / stance / lean / speed plausibility, yaw agreement, foot IK, kill aim p50 ≤ 2.5° and p90 ≤ 12° over ≥ 40 kills, and that recalibration reproduces the exported constants.

## Contract changes

- `packages/shared/src/contracts/replay.ts`: `PlayerTrack.spectating?: { start; end?; playerIndex?; playerId }[]` (possession 0x800, the teammate a dead player is watching). Additive and optional.
- No change to `packages/rec-parser/src/contracts.ts`. `decodePossession` returns `PossessionResultExt`, a `PossessionResult` with one extra optional `spectating` map, so existing callers are unaffected.

## Integration needs

- **Unit 05 (assembly).** `decodePawns` tracks already carry `viewing`, `lookAngles`, `presence` and `spectating`. `parseRound` may keep its possession overwrite, because the values are identical, but it must not drop `tr.spectating`. Alternatively it can copy `poss.spectating[i]`.
- **Unit 25 (cameras).**
  - Replace `EYE_HEIGHT = [1.62, 1.12, 0.36]` in `features/camera` with the calibrated `[1.64, 1.23, 0.66]`.
  - Offset the eye along the view's right vector by `LEAN_EYE_OFFSET[lean]` (left −0.10, right +0.13 m).
  - Synthesise the lean roll, about ±10–15°, from `view.lean`, because the quaternion has no roll.
  - Interpolate `view.q` with slerp and step-sample stance, lean and zoom.
  - Use `zoom` as the ADS FOV factor.
- **Unit 26 (characters).**
  - `ik.lFoot` / `ik.rFoot` are foot targets local to the pawn root (+Y forward). Rotate them by `bodyQ`.
  - `ik.held` gives the entity held in each hand (weapon or gadget).
  - Render the inactive Skopós shell from its own entity (unit 04 or 26).
- **Unit 02 (weapons).** `ik.held` changes in the right hand mark weapon or gadget switches.
- **Unit 01 (match events).** The core tokenizer misaligns on kill-feed tokens. `killFeedProbe` in `entities/calibrate.ts` documents the layout. Once `decodeMatchEvents` emits kills, calibrate-eye uses them automatically.
- **Unit 04 (devices).** Unassigned likely pawns are drones and cameras. `possession.viewing` gives who is viewing which device.

## Dependencies needed

None.

## Known gaps

- **Prone eye height is low confidence:** only 12 prone kills on the corpus.
- **Lean meaning is uncertain.** Values 1 and 2 dominate even without visible leaning (only 15 kills at lean 0), and they correlate with ADS. The lateral offsets fit the aim data, but a renderer should keep the synthesised roll small.
- **Full-state (spawn) camera records:** only the view quaternion is decoded. Zoom, stance and speed are taken from the next delta.
- **Unknown camera fields:** 0x10, 0x40, 0x80, 0x100, 0x200 and 0x400 are parsed for length but not interpreted. The `0x98C11363` pre-camera component (62 bytes; 61 in Y10S4/Y11S1) is also not interpreted.
- **Pre-existing lint error:** `bun run lint` reports a formatting error in `docs/units/BRIEF.md`. That file is coordinator-owned and unchanged here; my files are clean.
