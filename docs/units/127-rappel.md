# Unit 127: rappelling (`rappel`)

Unit 127 shows players on rappel ropes. Before it the viewer had no rappel support. The parser did not decode
it, and the renderer took the yaw of the tilted body quaternion, which is meaningless on a rope, so it drew a
standing figure with its root in the wall plane, its eye inside the wall. The only rappel asset in use was the
carabiner model (`fpitems.ts`, slot 10 "RAPPEL").

Every result below is marked **data** (read from the replay or the game's files), **judgement** (a choice the
data does not make) or **not in the data**.

| Part                        | Result                                                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Detect rappelling           | Data. The body quaternion tilts onto the wall: 911 spans in 314 rounds, all attackers, no false positive seen (research: rec-format.md §2.6).           |
| Seated / Aussie (head down) | Data. The sign of the body forward's z; stance changes on the rope included (126 spans with an Aussie phase).                                           |
| Moving up / down / sideways | Data. The replay's position on the rope; the clip choice from it is judgement (thresholds below).                                                       |
| Hook (rope top)             | Data. The hook entity (template `0x5A23121FFD`), matched to 905 of 911 spans.                                                                           |
| Clips                       | Data. The rappel machine `0x2BA06426E7`'s 14 navigation clips, authored in the replay's tilted pawn frame.                                              |
| Attach / detach / stance    | Judgement. The game's entry, detach and stance-change clips don't fit the replay's 0.15–0.35 s frame turns; the base poses blend over the tilt instead. |
| Rope                        | Judgement. The game's rope is simulated, with no model in the archives read; a straight thin cylinder from the hook to the Hips.                        |
| Aim on the rope             | Judgement. The spine turns the clip's weapon towards the view (at most 70°); the rappel machine's aim layers are not decoded.                           |
| First person                | Data + judgement. The eye hangs with the body (pawn frame); the eye's offset from the clips' Head is judgement. The view direction is the replay's.     |
| Rappel breach, window entry | Not in the data as a separate state: the replay shows the body leaving the rope (detach) and the position going through the window.                     |

## Findings

### Replay (docs/research/rec-format.md §2.6)

- **The body frame.** Yaw-only everywhere else; on the rope its forward (+Y) runs along the wall (up when
  seated, down for Aussie) and its up (+Z) points out of the wall. Attach and detach are 0.15–0.2 s tilt
  ramps; a stance change turns the frame 180° about the wall normal in ≈ 0.35 s without passing upright.
- **The root** hangs in the wall plane below the hook; the foot IK targets put the feet on the wall 0.9 m below
  it. The IK component changes during the attach and detach (field byte 06 → 04 / 05, hashes `0x6FA387E3` /
  `0xFB24C4BB`), which the decoder does not need.
- **The hook and rope entities** (one pair per attacker, pooled at z = −100 from the prep phase). The hook is
  placed on the edge above the attach point and slides along it with the player; the rope entity streams
  its simulated end points (component `0x40`).
- **Speeds**: climbing peaks at 2.5–3 m/s with a shoulder at 1.5–2 m/s, descent to −8 m/s (fast descent),
  sideways 1–3 m/s.
- **Shooting while rappelling** is recorded like any other shot (shots, view quaternion); the rope adds
  nothing to it.

### Game files (docs/research/animation.md "Rappel")

- The third-person rappel graph is the state machine `0x2BA06426E7` (343 clip refs; variables
  `PawnRappel_State`, `PawnRappel_Stance`, `PawnRappel_FastDescent`, …). Its navigation states name their
  clips: seated base pose, up / down slow and fast, left, right, fast descent; Aussie idle, up, down, left,
  right, fast descent.
- The clips are authored in the pawn frame on the rope, so the replay's body quaternion places them as they
  are. They are authored in place (no root motion).
- The clips turn the pawn bone `b_22E53C03` (between Root and Hips, ≈ −80° about +X in the seated base pose)
  and pose the Hips under it. The characters' skinned skeletons start at the Hips, so the renderer applies
  the pawn bone's rotation itself (`pawnTurn`). The first real-round run without it drew the body turned
  over (head down, legs in the wall).
- **A forge skeleton gap (not fixed here).** Nomad's body skeleton (`manifest.json`, character
  `153816115804`) lists `LeftLeg`, `LeftFoot`, `LeftToeBase`, `RightFoot` and `RightToeBase` with parent −1;
  the other 25 characters in the e2e cache have no such bones. Clip FK then reads those bones' clip-local
  transforms as root-frame ones. Upright, that leaves the feet near the ground and goes unnoticed; on the rope
  it left Nomad's feet at the root, up the wall. `rappelPose` re-attaches such bones to their canonical
  parent (`adoptOrphans`); the locomotion path and the forge skeleton are left as they are (a separate fix,
  with a character builder version bump).

## What was built

### Contracts (`packages/shared/src/contracts`, additive)

- `PlayerTrack.rappel?: RappelSpan[]`: `start`, `end?` (absent when the track ends on the rope),
  `stances[]` (`seated` / `aussie` from a time), `normal` (out of the wall), `hook?` (entity id and its
  placed positions).
- `AnimLibrary.rappel?: AnimRappelLibrary` (seated / Aussie role → clip index), `AnimRappelStance`,
  `AnimRappelRole`.

### Parser (`packages/rec-parser`)

- `channels/entities/rappel.ts`: `rappelSpans` (tilt `up.z < 0.5`, stance by `fwd.z` with ±0.3 hysteresis,
  normal from the fully tilted samples), `RappelHookScan` (hook spawns by template, their placed positions,
  pooled ones dropped) and `matchHooks` (nearest hook within 1.5 m of the pawn, placed or held within 2 s of
  the span's start).
- `decodePawns` hands the non-pawn entity updates to the hook scan on the way and sets `tr.rappel`.
- The constants are a profile group (`constants.rappel`, the same object on Y10S4, Y11S3 and Y11S4).
- `ROUND_CACHE_VERSION` 6 → 7 (round caches rebuild with the new field).

### Forge (`packages/forge/src/animation/rappel.ts`, `library.ts`)

- `RAPPEL_TABLE`: the 14 clips by stance, role and state; `buildAnimLibrary` packs them **after** every other
  clip and writes `library.rappel`, `stats.rappel` and `stats.rappelInMachine`.
- **`ANIM_LIBRARY_VERSION` 4 → 5.** On the Y11S3 build: 234 clips, 11,545,184 bytes (+514,612). The first 220
  clips (`library.json` entries) and the first 11,030,572 bytes of `clips.bin` are identical to version 4, as
  are `melee`, `locomotion`, `actions`, `deaths`, `deathParams`, `fp` and `reference`; `anim melee` and
  `anim loco` print the same output but for the stats line (two new keys, the clip and byte counts).

### Renderer (`apps/desktop/src/renderer/src/features`)

- **`characters/rappelState.ts`**: the switch and the pure functions of (track, t): `rappelAt` (the span near
  t, the body quaternion, the weight from the tilt, the Aussie share from `fwd.z`, the root yaw as the body
  quaternion's twist about Z), `ropeVelocity`, `standInOffset`, `rappelEye`, `hookAt`.
- **`characters/rappel.ts`**: `rappelPose` blends the rappel clips by the velocity along the wall (idle below
  0.15 m/s; slow → fast between 1.2 and 2.2 m/s; fast descent from 3.5 to 5 m/s down; sideways by the pawn's
  +X), times the cycles by the distance along the wall over speed × duration (1.5 / 2.7 m/s up and down,
  2.3 m/s sideways; a pure function of replay time), turns the pose from the pawn bone into the root frame
  (`qz(yaw)⁻¹ · bodyQ · pawnTurn`) and carries the weapon on the clips' 3P socket; `aimOnRope` turns the spine
  (30 / 65 / 100 % over Spine, Spine1, Spine2) so the barrel follows the view, at most 70°.
- **`characters/index.ts`**: tier 2 blends the live pose into the hanging one by the tilt weight and skips the
  3P aim, held-item, melee and reload layers on the rope; tier 1, capsules and skeletons without rappel
  clips hang upright by their Hips (`standInOffset`); a player on a rope is always posed (no pose skip);
  `stats().rappel` counts posed / clips / stand-in / ropes.
- **`characters/rope.ts`**: every rope in one instanced mesh (dark, 1.4 cm radius, 6 sides), hidden when no
  rope is drawn.
- **`characters/drive.ts`**: the root yaw is `bodyYawOf` (the twist on the rope, unchanged upright).
- **`camera/sampler.ts`**: the first-person eye (and `rawEye`) hangs with the body; the kill lines' eye too.
- **Switch** `engine.experiment({ rappel })`, **on** by default (characters/rappelState.ts; `reset` restores
  it). With it off the renderer is exactly as before.

## Tests

- `packages/rec-parser/src/channels/entities/rappel.test.ts`: synthetic spans (seated, stance changes, an
  open span, hysteresis), the hook scan (template, pooled positions) and hook matching; real (R6_REAL): Villa
  R07's three seated climbs with their hooks (the reference span 74.3–80.5 s, hook at z 18.92), Villa R08's
  Aussie descent from the roof, a Y10S4 and a Y11S4 round's stance changes.
- `packages/forge/src/animation/animation.test.ts`: the rappel section is packed after every other clip, by
  stance and role, with its stats and warning; `animation.real.test.ts`: all 14 clips in the machine, the
  seated base pose's Hips out of the wall and the feet on it.
- `apps/desktop/src/renderer/src/features/characters/rappel.test.ts`: root yaw, weights, the span gate and
  the switch, the stand-in and eye offsets, hook and velocity sampling, the clip selection and its timing,
  the pawn-frame → root-frame rotation of the pose, the pawn bone (applied, blended), bones without a
  parent re-attached, aim on the rope.
- `apps/desktop/e2e/127-rappel.spec.ts`: the switch on the mock round; real rounds' spans from the follow
  camera, from the side and in first person, on / off, with the rope counters checked mid-span.

## Real rounds

`127-rappel.spec.ts` (real round, `R6_SHOTS_ROUND`) seeks to each span's attach (+0.08 s), +0.6 s, middle, each
stance change and detach (−0.05 s). At each moment it takes three shots with the switch on and off: the follow
camera, a camera 3.4 m out of the wall and one along it in profile. It also takes a first-person shot at the
middle. Names hidden, no outlines. Screenshots are not committed.

- **Villa 2026-11-26, round 8** (Y11S3; 7 spans of 3 attackers: 6 seated climbs and descents, 1 Aussie
  descent from the roof). With the switch on, every player on a rope is posed from the clips, with no
  stand-in. The counters at mid-span read posed = clips = ropes = the number of players on a rope in view (1
  to 3). With the switch off they read zero and the image is the old one: a standing or tilted figure with
  its root in the wall plane.
  - Seated: the body sits out from the wall, Hips ≈ 0.85 m out, feet on the wall below, back to the open
    side, gun up. Climbing plays the up cycle with the legs stepping on the wall.
  - Aussie: head down, facing down the wall, feet up against it, the rope at the Hips, the rifle pointing
    down.
  - The rope runs from the hook on the edge above to the Hips.
  - First person on the rope: the replay's view from the hanging eye. For a player on a drone at mid-span the
    shot is the drone's view.
- **What the first run caught.**
  - Without the pawn bone, every body hung turned over: head down, legs in the wall, invisible from outside.
  - Without `adoptOrphans`, Nomad's feet stayed at the root, up the wall above the body.

  Both are fixed and covered by unit tests. The shots above are from the run after the fixes.
- **Villa 2026-11-26, round 7** (Y11S3; 3 seated climbs): all three are posed from the clips with their ropes. Two
  attackers climb side by side (counters 2 / 2 / 2 at mid-span). One sits level with a balcony opening,
  aiming in through it. With the switch off, the counters are zero.
