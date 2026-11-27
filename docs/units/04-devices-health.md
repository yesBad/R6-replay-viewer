# Unit 04 — devices, health, loadouts, misc

Decoders `decodeDevices`, `decodeHealth`, `decodeLoadouts` and `decodeMisc` in
`packages/rec-parser/src/channels/{devices,health,loadout,misc}/`. Exported names and signatures are
unchanged. All ids are decimal-string u64; times are seconds from recording start; positions are world
metres (Z up); quaternions `[x, y, z, w]`.

## What was built

| File                    | Purpose                                                                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `devices/entityScan.ts` | Full scan of entity channel `E3C4A520`: spawn / update / map-spawn / despawn records, per-entity lives, placements (pooled at z = −100 → parked) |
| `devices/classify.ts`   | Device class from spawn archetype tags (§Devices)                                                                                                |
| `devices/pawns.ts`      | Pawn lives mapped to players through `ctx.pawnToPlayer`; nearest living pawn queries                                                             |
| `devices/index.ts`      | `decodeDevices`: one `DeviceTrack` per placement, owner attribution (§Owners), gadget / explosion events                                         |
| `loadout/playerTree.ts` | Index of the property tree `0BDD8FA9` sub-trees per player: health component, inventory slots, item → asset chain, owner refs, magazines         |
| `loadout/index.ts`      | `decodeLoadouts`: final slot assignment per player plus weapon attachments                                                                       |
| `health/index.ts`       | `decodeHealth`: normalised health tracks, damage / dbno / revive events with `by`                                                                |
| `misc/index.ts`         | `decodeMisc`: decals (impacts, blood), pings, death markers, map barricades                                                                      |
| `devices/testkit.ts`    | Test-only byte / token builders and a fake `PacketStream` for synthetic tests                                                                    |
| `*/**.test.ts`          | Synthetic tests for every decoder plus `R6_REAL=1` corpus tests                                                                                  |

`playerTree.ts` carries an attribution header (facts learned from prestonwillis10/r6-dissect, MIT,
© 2022 Benjamin Ryan; no code copied). No GPL or unlicensed code was used.

The property-tree link-owner rule from unit 02 is applied in `playerTree.ts` (not in `core/`): after a
`0x1b` link, the following `0x22` properties belong to the link owner (the context entity), not to the
tokenizer's current entity. `0x23` entity properties keep the tokenizer's entity.

## Health and DBNO

`D354FE63` (named "health" in rec-format.md) does **not** hold player health in Y11S3 (§Unknowns).
Health lives in the property tree:

```
player ─C845D4EE─ playerid
  └─C4DC5441→ health component
        C9762625 hp (u32)        72A64911 max hp (100 / 110 / 125 by armour)
        A5F688E7 state (u32)     0 healthy · 1 boosted (hp > max) · 2 wounded / just revived · 3 DBNO · 4 dead
        F9995E72 bleed (f32)     0 while up; rises ≈ 0.02 / s while downed; back to 0 on revive
        38DF5F91 downed (u8)     toggles 0/1 while downed (meaning unclear, not used)
        FB9DBF08 hp / max ratio · C9527BDD previous ratio · D961FC99 "damaged" flag
```

DBNO is state 3 (hp 0, bleed rising). A kill is `hp 0` followed by state 4 within ~0.04 s; a one-tap
can go straight to state 4. A revive is state 3 → 0/1/2 with hp > 0 (state and hp can arrive in
separate records up to ~0.1 s apart).

Quirks handled in `healthSamples`:

- The t = 0 static snapshot holds stale values for attackers (previous round's operator or hp 0), so
  every player starts the round at full health.
- A spawn reset can pass through `hp 0, state 2` for one update before `max, state 0`. That zero sample
  is dropped.
- A max-hp change (operator swap, stale snapshot) is never damage. Boost decay (1-hp ticks above max)
  is not damage. A boosted drop landing exactly on max counts only if a shooter is found.

Output: `HealthTrack` per player (`entityId` = health component id, `playerIndex`), `hp` normalised
0..1, `dbno` 0/1, plus `hpRaw`, `state` and `maxHp` (augmented fields). `ctx.playerEntityToPlayer` is
filled with player-tree entity → player index. When a player has several health components
(reconnect), the one with the most samples wins.

Players are matched to the header by the tree's `C845D4EE` playerid. In one corpus round a roster
slot carries an unrelated id in the tree; `playerEntityIndex` pairs the two when exactly one header
player and exactly one tree id are unmatched (never guesses otherwise).

Corpus (all 171 rounds): 1683 tracks for 1684 header players (170/171 rounds complete; the miss is a
9-player round with two unmatched tree ids, left unpaired), 1194 deaths, 336 DBNO, 23 revives, 3477
damage events, no resurrection (state never leaves 4), every track starts at t = 0.

### Damage attribution (`by`)

The health component holds no attacker. The shooter is the enemy whose magazine (`DE96CA77` on an ammo
node under their inventory) drops closest to the hp change within [−0.15 s, +0.1 s]. The shooter's
magazine update lands within ±0.05 s of the hp change for 977 / 1171 damage events. DBNO takes the `by`
of the damage that downed (within 0.5 s), else the closest shot. Revive `by` is the nearest living
team-mate pawn within 2.5 m (undefined for self-revives or unmapped pawns).

57 rounds (first two of every match): 986 / 1144 damage events (86 %) and 91 / 97 DBNO (94 %) get a
`by`; consecutive hits on the same victim agree on the shooter 354 / 379 times (93 %); `by` is always
an enemy (asserted in the real test). Explosive and gadget damage has no magazine change and stays
unattributed.

## Devices

Classification by spawn archetype tags (`classify.ts`, from a survey of 60 rounds):

| Tags                                         | Result                                                        |
| -------------------------------------------- | ------------------------------------------------------------- |
| `DDA8C5A6` pawn, `F7D56BD9` item             | not a device                                                  |
| `725A7F58` viewable + `00F6E547` drone       | `drone`                                                       |
| `725A7F58` on a map spawn (class `FE857362`) | `camera`, gadget `security_camera`, no deploy event, no owner |
| `725A7F58` + `16F69084` thrown + `B2133B51`  | `blackEye`, gadget `black_eye`                                |
| `725A7F58` (other)                           | `camera` (placed gadget cameras)                              |
| `16F69084` thrown (no viewable)              | `projectile` (grenades, Airjabs, launcher rounds …)           |
| `9A86604C` deployable + `2959F6D0`           | `gadget`, gadget `defuser`                                    |
| `9A86604C` + `351CA56E` at t = 0             | map default barricade → misc `barricade`                      |
| `9A86604C` (other)                           | `gadget` (reinforcements, shields, traps …)                   |

Pooled entities sit at z = −100 until used. An entity can be placed, parked and placed again (picked
up and redeployed), so every placement becomes its own `DeviceTrack`: **the same `entityId` can appear
in several tracks** with disjoint `[spawn, despawn]`. `despawn` = park or despawn, whichever is first.
Rotations are merged onto the position timeline (held values).

Events: `gadget` `deploy` (placed) / `throw` (projectile, Black Eye) when a placement starts after
0.5 s; when a placement ends before the round end, `pickup` if the entity is placed again, else
`destroy` (map cameras included: shot out); `explosion` when a projectile despawns after a flight of
0.05–8 s.

Survey (84 rounds): no entity id reuse after despawn (handled anyway: a respawn retires the old life);
63 gadget and 7 camera multi-placements; 7 devices parked then despawned.

### Owners

First hit wins (`DeviceTrack.ownerSource`):

1. `tree` — property tree: player → inventory → item sub-tree (depth ≤ 5) → node with `0AD3AA3E` = the
   device's entity id (prep drones).
2. `uid` — the device's spawn resource uid appears in exactly one pawn's spawn comps.
3. `kind` — another device of the same kind and resource uid already has a single owner (action-phase
   drones share their owner's prep-drone uid).
4. `near` — nearest living player's pawn (+1.2 m hand height) within 2.5 m of the first placed sample.

57-round e2e: drones 443 / 448 owned (279 tree, 163 uid, 1 near); prep drones 280 (4–5 per round, one
team); projectiles 334 / 1328 owned; gadgets 110 / 1036; placed cameras 0 / 49; Black Eye 0 / 42; map
cameras 496, unowned by design. Gadget, camera and projectile owners are limited by the scaffold
possession decoder, which maps only about half the pawns (see Integration needs).

### Explosions

517 explosion events in the 57 e2e rounds. 44 have a damage event within ±0.3 s; the offset histogram
peaks at +0.10 s (19 of 70 hits), i.e. damage arrives one health update after the projectile despawns.
22 of the 158 damage events without a shooter lie within 0.3 s of an explosion. Most projectiles are
non-lethal (smokes, flashes, Airjabs), so most explosions have no damage; projectile type names need
the forge asset index. No broken map barricade lines up with an explosion (27 broken, none within 3 m /
0.3 s), so breach charges cannot be told apart from barricade breaks yet.

## Loadouts

`832DE4EE` (named "loadouts") does not hold the loadout (§Unknowns). The loadout is the property-tree
inventory:

```
player ─39E5D1E8→ inventory ─<slot field>→ item ─16579CD1→ X ─29AA7AA5→ Y { 88BE9E0E asset id, 0CEF97B2 uid }
slot fields: BCACE5ED 1 drone · 2BA12793 2 primary · 83409903 3 secondary · C7A0D64C 4 ability ·
             F7B590D8 5 gadget · 34C6389B 6 extra
```

Prep re-picks and operator swaps re-send items; the last assignment per slot wins (`0` empties a
slot). Grouping is per player (several inventory entities can belong to one player); `entityId` is the
most recently active player entity and `playerId` the header id. A `0` only empties a slot on the
inventory that filled it: players can get a fresh, all-empty inventory seconds before the round end
(seen at t = 210.7 of 214.5), which must not wipe the loadout.

`attachments` come from the weapon model's entity spawn: the pawn spawn lists its primary
(`C2CFDC64`) and secondary (`70D8A5B4`) weapon uids, and the weapon spawn with that uid lists
`{uid, part-slot hash}` pairs (part names need the forge index). A uid shared by weapon spawns with
different parts is skipped. Attachments need the pawn → player map, so they follow possession coverage.

Check against unit 02's `%TEMP%\r6-e2e\02\weapon-hashes.md`: 3316 / 3364 (98.6 %) slot 2/3 weapon items
match by hash, slot and operator; the 48 misses are shield primaries (`133651069xxx`). All 171 rounds:
1685 loadouts (1683 for header players, 170/171 rounds complete, the rest are leavers), none empty,
every one with a primary and a secondary; 845 have 4 items (defenders) and 840 have 5 (attackers, drone
slot).

## Misc

| Kind          | Source                                                         | 57-round count |
| ------------- | -------------------------------------------------------------- | -------------- |
| `impact`      | decal channel `6F97875F`, k = 2 (bullet impacts, per material) | 27249          |
| `blood`       | decal type `F51CEB4C` (at deaths)                              | 1409           |
| `decal`       | other decal types (unknown)                                    | 919            |
| `ping`        | ping channel `C1C2B926`, type 3 location / 1 object            | 1196           |
| `deathMarker` | ping type 6 (pawn entity instead of playerid)                  | 812            |
| `barricade`   | map default barricades (spawn tags), `data.despawn` if broken  | 1203           |

Decal entry (82 B): u64 target · u32 type · u32 k · f32 rgba[4] · f32 pos[3] · f32 a[3] (normal-like)
· f32 b[3] · f32 c[2] · f32 size · u8[2]. Ping entry (57 B): f32 pos[3] · f32 w (1 = has position) ·
u64 pinger (playerid, or pawn for markers) · u64 target · u32 · u32 alliance (3 / 4; 5 markers) · u32
14 · u32 squad slot · u32 type · u32 · u8. `playerIndex` comes from `playerIndexById` (pings: 1186 /
1196) or `pawnToPlayer` (death markers: 340 / 812, limited by the scaffold possession decoder).

## Unknowns

- **`D354FE63`** ("health" in rec-format.md): u16 section mask, then sections. Bit 0: u16 n declaration
  entries (~58 B: u64 key (address or entity), u32 0, u64 resource uid, u64 dup, u64 ptr, u16 type?,
  u16 seq, u64 entity, u32 kind 10/4/0 …); a positions section `{u64 key, f32 x, y, z, u32 0}`; a
  direction-vector section; `{u64 key, u32 hash, u32 value}` props such as `4171D3C3` and `C2D846F8`
  (= 100.0). Looks like FX / sound / physics emitters. Not decoded; no health found there.
- **`832DE4EE`** ("loadouts"): u32 count of cumulative entries; first entry `09 a4 32 00 00 03 00 00
  00`; later 62-byte entries `{u8 1, u32 id, u64 0x516BCE2C (weapon-asset-like), u64 pawn entity, u64
  hash, u64 uid, u32 4, u64 playerid, u64 uid, u32 3, u8 flag}`. The asset matches no loadout weapon;
  maybe a cosmetic / pickup record. Not emitted.
- **`1C78F6E3`**: 6-byte static plus ~4 records of 3–7 bytes (`01 c8 af 00 00`, `04 04 00`, `05 20 bf
  02 00 08 00` …), possibly round-phase markers. Not decoded.
- Hit indicator: player ─`3C8A7831`→ component; array `86BA476F` holds one node per hit with `C1406A0D`
  = angle (−180..180, apparently victim-relative). Not used yet; could give the hit direction.
- `38DF5F91` toggles while downed (being helped? crawling?). The bleed scale at full bleed-out is
  unverified.
- Decal k = 6 type `0E39E93E` and the other non-impact decal types.
- Projectile and gadget names (frag vs smoke vs breach): spawn `assetUid` is exposed on every track
  for a future forge-index join.

## E2E evidence

`bun run --cwd packages/rec-parser cli dump --decoder <devices|health|loadouts|misc> --json "<round>"` on
the first and last round of all 30 corpus matches (57 rounds, 228 runs, 0 failures; each decoder takes
17–104 ms per round after open). Outputs: `%TEMP%\r6-e2e\04\<round>.<decoder>.json`, per-round counts
in `%TEMP%\r6-e2e\04\summary.txt`. The only warning besides the scaffold possession notice is "1 health
components without a known player" (the leaver in 5 of the 9-player rounds).

| Round (map)               | Devices                                               | Health                        | Loadouts | Misc                      |
| ------------------------- | ----------------------------------------------------- | ----------------------------- | -------- | ------------------------- |
| 26_21-21-48 R01 Villa     | 65: 15 cam, 6 drone (5 prep), 28 proj, 16 gadget      | 10 · 17 dmg · 5 dead          | 10       | 533 impact · 22 barricade |
| 26_20-57-31 R01 Clubhouse | 74: 8 cam, 8 drone (5 prep), 40 proj, 18 gadget       | 10 · 15 dmg · 1 dbno · 7 dead | 10       | 420 impact · 18 barricade |
| 24_19-09-07 R01 Border    | 51: 8 cam, 8 drone (5 prep), 20 proj, 12 gadget, 3 BE | 10 · 30 dmg · 9 dead          | 10       | 597 impact · 16 barricade |
| 26_19-44-10 R01 Oregon    | 57: 9 cam, 5 drone (5 prep), 25 proj, 18 gadget       | 10 · 18 dmg · 3 dbno · 7 dead | 10       | 485 impact · 33 barricade |
| 25_21-44-36 R01 Chalet    | 52: 8 cam, 7 drone (5 prep), 25 proj, 12 gadget       | 10 · 29 dmg · 2 dbno · 8 dead | 10       | 698 impact · 19 barricade |
| 26_19-40-42 R01 Kafe      | 26: 8 cam, 4 drone (4 prep), 8 proj, 6 gadget         | 9 (4v5) · 1 dmg · 0 dead      | 9        | 201 impact · 17 barricade |

Totals (57 rounds): 3399 device tracks (545 camera, 448 drone, 42 Black Eye, 1328 projectile, 1036
gadget); events 1370 throw, 1253 deploy, 515 destroy, 49 pickup, 517 explosion. Health and loadouts:
every header player has a track and a loadout in all 57 rounds (48 rounds with 10 players, 9 rounds
with a 9-player header). 561 health tracks, 388 deaths (6.8 per round), 1129 damage, 105 DBNO, 7
revives, 1065 / 1234 damage + DBNO with `by`.

Scoreboard plausibility: 46 teams are wiped out according to the health tracks, and all 46 lost the
round (header score delta); no wiped team won.

Gates: `bun run typecheck` ok; `R6_WORKER=1 bun run test` 12 files, 54 passed / 9 skipped;
`R6_REAL=1` unit tests 4 files, 25 passed; `bun run check-owned 04` ok. `bun run lint` reports one
error, the formatting of the coordinator's frozen `docs/units/BRIEF.md`; nothing in unit 04 paths.

## Contract changes

None to `packages/shared` contracts or `packages/rec-parser/src/contracts.ts`. Additive module
augmentations of `@r6/shared` (optional fields only):

- `DeviceTrack.assetUid?: U64` (spawn resource uid), `DeviceTrack.ownerSource?: 'tree' | 'uid' | 'kind' | 'near'`
- `HealthTrack.hpRaw?: Uint16Array`, `HealthTrack.state?: Uint8Array`, `HealthTrack.maxHp?: number`
- `Loadout.attachments?: { slot: number; part: string; uid: U64 }[]`

Semantics to note: `HealthTrack.entityId` is the property-tree health component id (the contract comment
still says "key from D354FE63"); `DeviceTrack.entityId` can repeat (one track per placement);
`MiscObject.kind` values are `impact`, `blood`, `decal`, `ping`, `deathMarker`, `barricade`.

## Integration needs

- **Unit 03** (possession): a full `pawnToPlayer` raises gadget / camera / projectile `near` and `uid`
  owners, revive `by`, death-marker players and attachments; the scaffold maps only about half the
  pawns.
- **Unit 05** (match assembly / assists): join on `HealthTrack.playerIndex` (or `entityId`);
  `damage.by` and `dbno.by` come from magazine decrements; `ctx.playerEntityToPlayer` is filled by
  `decodeHealth`. Shooterless damage within 0.3 s of an `explosion` can take the explosion's `player`.
  `decodeDevices` calls `deathTimes` (health) internally, so the decoders can run in any order.
- **Unit 06** (game data): `WEAPONS` table for `weaponByHash` names; shield ids `133651069xxx`.
- **Forge index units**: names for spawn `assetUid` (projectile / gadget types) and attachment part
  uids.
- **Renderer / UI**: tracks with the same `entityId` are separate placements; map cameras carry
  `gadget: 'security_camera'` and no owner.

## Dependencies needed

None.

## Known gaps

- Projectile kinds are not named, so smokes and flashes produce `explosion` events like frags; breach
  charges are not told apart.
- Explosive and gadget damage has no `by`.
- Black Eye and placed-camera owners are missing: no tree link, their spawn uid is not in a pawn's
  comps, and `near` finds no pawn within 2.5 m of the first placed sample.
- One corpus round (`Match-2026-11-25_20-06-26-22976-R07`) has a header player whose tree id is
  ambiguous (two unmatched tree ids), so that player has no health track or loadout.
- `D354FE63`, `832DE4EE`, `1C78F6E3`, the hit-indicator angle and `38DF5F91` remain undecoded.
