# Unit 33 — destruction-rec (replay destruction and melee)

The `.rec` records destruction in the entity channel. It is carried by the **destructible component** (spawn tag `0x351CA56E`) of map breakables and barricades:

- every hit on a destructible object, with its impact points, damage resource and instigator;
- a "destroyed" mark.

The parser decodes it byte-exactly and emits `destruction` and `melee` events into `RoundData.events`. The byte layout is in `docs/research/rec-format.md` §2.4.

## What was built

| Piece                                                                  | Where                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Byte layout: update framing, deployable component, hit / entry records | `packages/rec-parser/src/channels/destruction/parse.ts`                                                                                                                                    |
| One pass over the entity channel → per-object destruction history      | `channels/destruction/scan.ts` (`scanDestruction`, cached per stream)                                                                                                                      |
| History → events (world transform, attribution, break and melee rules) | `channels/destruction/events.ts`                                                                                                                                                           |
| `decodeDestruction(ps, ctx)`, `destructionEvents(scan, pawnToPlayer)`  | `channels/destruction/index.ts`                                                                                                                                                            |
| Registered as decoder `destruction`                                    | `match/decoders.ts` (`DECODER_ORDER` last, `DEFAULT_DECODERS`, `emptyResults`, `SHAPE`, diagnostics note "holes / breaks / melee") and `contracts.ts` (`DecoderName`, `DestructionResult`) |
| Merge into `RoundData.events`                                          | `match/assemble.ts` → `match/destruction.ts`                                                                                                                                               |
| Cache bump                                                             | `ROUND_CACHE_VERSION` 2 → 3 (`serialize/codec.ts`)                                                                                                                                         |
| Damage-resource table (76 uids → category, radius, cause)              | `packages/game-data/src/destruction.ts`: `damageByUid`, `causeOfCategory`, `MELEE_WEAPON_HASH`, `MELEE_CATEGORY`                                                                           |
| CLI                                                                    | `bun run --cwd packages/rec-parser cli dump <file.rec> --decoder destruction [--json]`                                                                                                     |
| Tests                                                                  | `channels/destruction/destruction.test.ts` (synthetic bytes, 10 tests), `game-data/src/destruction.test.ts`, `channels/destruction/real.test.ts` (`R6_REAL=1`)                             |

`match/destruction.ts` does two things during assembly:

- it gives gadget and projectile hits the owner of the device as `player`;
- it turns kill-feed melee kills into `melee` events.

The real-data test covers three things:

- the whole corpus parses;
- events land in `RoundData`;
- a forge check: the round's map is loaded with `readMapPlacements(forge, worldId, { fragments: true })` through a runtime `import('@r6/forge')`.

### Events

**Hits.** Every unique hit on an object becomes one `destruction` event with `action: 'hole'`; a hit without impact points would be `'damage'`, but none occurs in the corpus. Its fields:

- `target`: the map entity uid, for map breakables. `entityId` is set instead for barricades and gadgets.
- `pos`: the first impact point, in world coordinates. `points` holds the others (shotgun pellets, the faces or pieces one bullet crossed).
- `dir`: the travel direction. When the hit has none (pellets, explosions), `dir` is the surface normal, as the contract says.
- `normal`, `radius`, `cause`, `pieces`.
- `player`, plus the raw `instigator` and `damageUid`.

**Destroyed mark.** It becomes one `action: 'break'` event. It is attributed (cause, player, pos) to the hit right before it in the delta list, when that hit is ≤ 0.25 s older. Otherwise the break is unattributed; see "collateral" below.

**Melee.** A melee-category hit by a player becomes one `melee` event per swing (`hit: true`, `target`, `pos`). Elements of one swing within 0.1 s are merged.

**Melee kills.** A kill-feed kill with weapon hash `3099101909` becomes a `melee` event with a `victim`. This is done in assembly.

## Findings

### Corpus statistics

30 matches, first and last rounds: 57 rounds. Full numbers are in `%TEMP%\r6-e2e\33\validation.json`.

| Per round                          | Total  | min | p50 | p90 | max   |
| ---------------------------------- | ------ | --- | --- | --- | ----- |
| Hits (`hole` events)               | 31,077 | 190 | 533 | 835 | 1,252 |
| Map-object breaks                  | 1,337  | 6   | 19  | 47  | 52    |
| Barricade / gadget breaks          | 285    | 0   | 5   | 8   | 12    |
| Melee swings on walls / barricades | 272    | 1   | 3   | 11  | 13    |
| Melee kills                        | 2      | 0   | 0   | 0   | 1     |
| Map barricades (misc)              | 1,203  | 16  | 21  | 28  | 33    |
| … broken (`break` event)           | 267    | 0   | 5   | 7   | 10    |
| … despawned (misc `data.despawn`)  | 27     | 0   | 0   | 1   | 4     |
| `decodeDestruction` time (ms)      | 4,721  | 25  | 82  | 122 | 166   |

### Validation

| Check                              | Result                                                                                                                                                                        |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parse                              | 0 failures over all destructible updates. The framing search fallback was never needed.                                                                                       |
| Targets → forge breakables         | **27,267 / 27,353 = 99.7 %** resolve (see below for the 86 that don't).                                                                                                       |
| Hole position on or in the target  | 96.2 % within the target's intact bounds grown by the hit radius. Below: the 3.8 % outliers and the 2 cm figure.                                                              |
| No event before the object exists  | 0 hits before the object's replicated spawn. Barricade / gadget events: 3,842 on misc barricades, 1,501 on device tracks, 3 on entities neither lists.                        |
| Barricade hit → barricade position | 4,290 ≤ 1.5 m, 980 ≤ 3 m, 12 > 3 m (the barricade origin is at a frame corner).                                                                                               |
| Attribution                        | 95.9 % of 28,596 hits with an instigator get a player. Details below.                                                                                                         |
| Piece indices                      | 96.3 % of 7,186 piece references on fractured objects are within the forge fragment count.                                                                                    |
| Melee                              | 272 swings. Distance from the swinger's track position to the impact point: p10 0.51, p50 1.31, p90 2.38, max 2.47 m. Both melee kills have a `melee` event, by construction. |
| Level pre-damage                   | Hits at t ≈ 0.04 with no instigator: 27–124 per map. They are the same objects at the same points in both rounds of a match (14 matches: 75/75, 124/122, 27/27 …).            |

- **Unresolved targets:** the 86 events are on 24 Outback objects (uids `4418420…`) that are not among forge's collected world entities, probably a sub-world unit 09 does not collect.
- **Hole bounds:** 90 % lie inside within 2 cm. The 3.8 % outliers are explosions and breach blasts whose recorded point is the blast centre, and hits on pieces beyond the forge fragment list.
- **Attribution sources:**

  | Source                                                        | Share of hits with an instigator |
  | ------------------------------------------------------------- | -------------------------------- |
  | Pawn instigator (`ctx.pawnToPlayer` + track presence)         | 90.2 %                           |
  | Device owner (gadget / projectile)                            | 5.3 %                            |
  | Per-player shooter id `k`, learned from the round's pawn hits | 0.4 %                            |
  | Unresolved                                                    | 4.1 %                            |

  2,397 hits have no instigator: level pre-damage and ownerless explosions.

### Brief assumption that does not hold: barricade breaks ≈ despawns

The brief expected barricade breaks to match misc barricade despawns. They don't. Barricades **do not despawn when broken**: 267 breaks vs 27 despawns.

- The `FE` destroyed mark is the break. It follows the destroying hit in the same delta list (1,205 of 1,272 breaks with a prior hit are ≤ 0.05 s after it).
- Hits still arrive after a barricade breaks (100), on the leftover frame pieces.
- Despawns are cancelled or pooled deploys: spawned and gone within 0.3–2 s, 28 with no break.

### What the replay records, and what it does not

| Coverage                               | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Soft wall holes and breaks          | **Recorded** for bullets (18,138 holes), shotguns (8,143), melee (331), breach charges / impact grenades (category 9), Sledge (11), Hibana / Kali / Oryx / Ace / Maverick (15 / 24 / 25 / 26 / 29), explosions (1,516). Each wall is several replicated objects (front and back surface layers, stud-frame halves, trims, wall props), and one shot produces one hit per layer it crosses, with `strength` 1 → 0.5 → 0.25. A layer or object that is fully broken gets a `break`.                                                                 |
| 2. Floors, ceilings, hatches           | **Recorded** the same way (map breakables): 3,984 holes with vertical normals on runtime-cut surfaces of 797 floor / ceiling objects, plus 2,057 on fractured ones. Kind (floor vs hatch) is unit 34's table.                                                                                                                                                                                                                                                                                                                                     |
| 3. Map barricades                      | **Recorded:** partial damage (holes with `pieces`), melee holes, full break (`break`), by `entityId` = the misc `barricade` / device `entityId`.                                                                                                                                                                                                                                                                                                                                                                                                  |
| 4. Reinforcements                      | **Not recorded as destruction.** Reinforcement-like deployables (`[9A86604C]`, `[9A86604C,B2133B51]`) have no destructible component. Their deployed state is the existing DeviceTrack placement. A breach cannot be read reliably: only 7 of 110 early-ending `[9A86604C]` placements had a hard-breach hit within 2.5 m / 20 s. The `[9A86604C,B2133B51]` ones that end after a hard breach are the breaching charges themselves (Ace / Thermite, placed < 5 s). The hard-breach holes in the wall layers behind are recorded (cause `breach`). |
| 5. Pre-fractured props, glass, windows | **Recorded:** hits list the pieces they hit (1-based in the replay, emitted 0-based as `pieces`); `break` when the whole object goes. 304 of the 313 breaks with no hit of their own are _collateral_: a fractured object breaks at the same moment as a hit ≤ 1 m away on another object, often a melee hit on the wall it hangs on. These stay unattributed.                                                                                                                                                                                    |
| 6. Castle-style gadget walls           | Destructible gadget entities exist: `[9A86604C,351CA56E,23A2C6C1(,85637E76)]` (79 + 4 lives, mostly pairs at t = 0 in every round), and Osa's shield `[…,B2133B51,23A2C6C1,85637E76]` (5). Their hits and breaks are emitted by `entityId` like barricades. Which gadget each asset uid is, is not resolved.                                                                                                                                                                                                                                      |
| 7. Melee swings                        | **Partly recorded.** Swings that hit a destructible (category-22 damage, 272) give `melee` events with target and impact point. Melee kills come from the kill feed (hash `3099101909`, 2). **Not recorded:** swings that miss or hit a player without killing.                                                                                                                                                                                                                                                                                   |

Searches for a per-swing marker that found nothing:

- pawn update masks and IK tokens (tokens enriched 30–70× before melee hits are present in < 10 % of swings and also in every t = 0 full update);
- `D354FE63` sound events (per-round pointer values);
- health damage events (no weapon or cause field).

## For units 34, 35, 40

**Frames.** All positions are world (replay frame, metres, Z up). Hits are stored relative to the object's transform: the map spawn pos / quat, which equals the forge entity matrix (26,086 / 26,094 within 1 cm), or the barricade's current placed transform.

**`radius`** is the damage resource's destruction radius (f32 at payload +0x63). These radii are the game's own values, but how the game applies them per surface is not in the replay.

| Damage                                                  | Radius (m)  |
| ------------------------------------------------------- | ----------- |
| Bullets                                                 | 0.007–0.011 |
| Pellets                                                 | 0.01–0.025  |
| Shotgun "breach" blast (`309b7854fb`, Buck `a4c4f934c`) | 0.4         |
| Melee                                                   | 0.433       |
| Sledge                                                  | 0.95        |
| Breach charges, impact grenades                         | 0.5         |
| Grenades / explosions                                   | 0.6–2.3     |
| `f55e49b50`                                             | 3           |
| Thermite `9be7fe382`, debris                            | 0 (no cut)  |

**`hole` on runtime-cut surfaces** (procedural, no fragments):

- Cut a hole of `radius` at `pos` and at every `points` entry. Points are on the surface that was hit.
- Each layer of a wall is its own `target`, and a shot cuts each layer it crosses.
- For area hits (explosion / breach), `pos` is the blast centre and may lie up to `radius` off the surface.

**`hole` on pre-fractured objects:**

- `pieces` are **0-based indices into `MapBreakable.fragments` pairs**. The replay stores 1-based piece numbers; the decoder subtracts 1.
- Geometric check (Villa / Outback): 635 / 635 entries fall inside fragment `idx − 1`'s bounds.
- `pieces` ≥ `fragments.length` happen on 396 of 1,239 objects (3.7 % of references). Those points lie outside the known geometry, so forge has fewer pieces than the game for those objects. Unit 34, please check whether such objects have a second breakable group.
- Hits with entry index −1 (no piece) on fractured objects are blasts that touched the object; `pos` / `radius` give the sphere.

**`break`:** hide the intact visual and show the pieces (map objects), or remove the barricade / gadget (`entityId`). Hits after a `break` are real (leftover frame pieces, debris). `repair` is never emitted: nothing in the replay restores an object, and a re-deployed barricade is a new entity.

**Cause mapping** (`causeOfCategory`, inferred from which operators use each resource):

| Category                               | Cause     |
| -------------------------------------- | --------- |
| 0                                      | bullet    |
| 1–3                                    | shotgun   |
| 4–7 / 12 / 16 / 18 / 23 / 27 / 36 / 37 | explosion |
| 9 / 11 / 15 / 24–26 / 29               | breach    |
| 17 / 28 / 32–34                        | gadget    |
| 22                                     | melee     |
| 10 / 13 / unknown                      | unknown   |

Category 10 (r 0.17, every operator, mostly state 0, close range) is not identified; it may be vaulting or rappel. For sound (unit 40), `damageUid` is the precise key; `instigator` tells gadget hits from pawn hits.

## Contract changes (additive)

`packages/shared/src/contracts/destruction.ts`, `DestructionEvent` gained four optional fields:

- `points?: Vec3[]`: further impact points of the same hit.
- `normal?: Vec3`: surface normal at `pos`.
- `instigator?: U64`: replay entity that dealt the hit.
- `damageUid?: U64`: damage resource uid (see `damageByUid`).

No other contract change. Parser-internal additions:

- `DecoderName` gained `'destruction'`;
- new `DestructionResult`;
- `DecoderResults.destruction`.

## Integration needs

- **Unit 35 (renderer):**
  - Fold `destruction` events by `target` (map) or `entityId` (barricades: misc `barricade.entityId` and device `entityId`).
  - Misc `data.despawn` is not a break signal; use `break` events.
  - `pieces` are 0-based into `MapBreakable.fragments` pairs; ignore indices ≥ the fragment count.
  - Expect ~500 hits per round (max 1,252).
- **Unit 34 (map breakables):**
  - Every replay target is a forge breakable entity uid (99.7 %). The 24 Outback uids `4418420…` are outside the collected entities.
  - Piece counts on 396 objects are short of what the replay uses.
- **Unit 40 (sound):**
  - Cues for `hole` / `break` by `cause` / `damageUid`.
  - Melee: `melee` events (wall / barricade hits and kills only).
- **Coordinator:** misc / devices output is unchanged. `classify.ts` calls `0x351CA56E` "barricade", but it is the generic destructible tag. The `isMapBarricade` test therefore also matches the `[9A86604C,351CA56E,23A2C6C1]` gadget pairs. Left as is.

## E2E evidence

This unit is parser-only and changes nothing on screen, so there are no screenshots. Evidence:

- `%TEMP%\r6-e2e\33\validation.json`: per-round table and every distribution above.
- `%TEMP%\r6-e2e\33\villa-r01-destruction.json`: `cli dump --decoder destruction --json` of Villa R01.
- `%TEMP%\r6-e2e\33\res-forge.json`: damage resource survey (category, radius, users).
- `%TEMP%\r6-e2e\33\world\*.json`: forge breakables of the 12 corpus maps.
- `R6_REAL=1 bunx vitest run packages/rec-parser/src/channels/destruction` passes, including the forge check on Villa R01: targets ≥ 99 % (0 unresolved there), holes in bounds ≥ 93 %, pieces in range ≥ 85 %.

Gates: typecheck, lint and `R6_WORKER=1 bun run test` pass (1131 tests); `check-owned 33 --base phase4` is ok.

## Known gaps

- **Melee:** swings that miss or hit a player are not decoded (no marker found). The melee kill hash comes from two kills.
- **Reinforcements:** reinforced state and reinforcement breaches are not in the destructible data; see coverage item 4.
- **Collateral breaks:** 313 breaks have no hit of their own and stay unattributed (they coincide with a hit ≤ 1 m away in 304 cases).
- **Unresolved fields:** hit fields `a`, `b`, `x`, the 3×3 `basis` and the deployable component's field values are parsed but not interpreted.
- **Unidentified items:** damage category 10 and the gadget-entity asset uids are unidentified.
- **Unknown damage uids:** a uid outside the 76-entry table gets `cause: 'unknown'` and no `radius`. The table is static; new seasons may add resources. `res-forge.json` shows how to read them from the forge: kind `0x92712E48`, u32 at +0x10, f32 at +0x63.
- **Event count:** events grow RoundData by ~500–1,250 per round (~150–300 KB JSON in the cache).
