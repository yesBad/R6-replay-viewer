# Unit 148: sound cue gaps

Branch `feat/148-sound-gaps`. Four gaps left open by units 28 and 131: no cues for weapon switches and revives,
no per-play variation, game parameters evaluated at 0 instead of their game defaults, and a drone's cockpit
layers muted in the device view.

| Switch           | Default | What                                                                                                                                                  |
| ---------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `soundVariation` | on      | Each play offsets every layer's gain and pitch by a draw in its Wwise randomizer range, seeded by the cue. Off: the static gain and pitch, as before. |
| `soundRtpc`      | on      | (Unit 131.) Now also: curves without an input sit at the game's default, and loops on the drone in view play their first-person layers.               |

`CueOptions.actions` (default true) turns the new cue pass off. The sound map's build version goes 3 → 4 (5 once merged with unit 143, which also took 4), so
cached sound maps rebuild once (about 80 s on the full install).

## What changed

**Contracts (additive).**

- `SoundLayer.gainRandDb` / `pitchRandCents`: `[min, max]`.
- `SoundRtpc.default`: the game parameter's default value, omitted when 0.
- `SoundRtpcInput` gains `view.firstPerson`.
- `SoundCategory` gains `weapon.switch` and `player.revive`.
- `SoundCueKind` gains `weaponSwitch` and `revive`.
- `AudioEngineStats.scheduledByKind`: cues scheduled per kind.

**Forge (sound map v4).**

- `readGlobalSettings` parses the Init bank's STMG chunk: state and switch groups are skipped and the
  game-parameter table is read. See [sound.md §3](../research/sound.md) for the v154 layout. Another bank
  version (an older season's install) gives no defaults, as before, rather than misread ones.
- The provider reads it once and puts each curve's non-zero default on the curve.
- Parameter 686111808 (unnamed, the first-person switch) is mapped to `view.firstPerson` by id
  (`GAME_PARAM_ID_INPUTS`).
- Voices pass the randomizer ranges they already summed along their chain (unit 16) through to the layers.
- New named rules, both marked confidence `medium`:
  - `weapon.switch` → `Play_F_G_Common_Equip`, the shared equip foley.
  - `player.revive` → `Play_S_G_StimPistol_Hit`, the stim injection.

  The weapon-handling bank `BNK_Global_Foley_Weapon` is unnamed and its 22 events can't be told apart by
  structure (sound.md).
- Fallbacks: `weapon.switch` → reload, gadget deploy. `player.revive` has none: an equip or deploy sound at a
  downed player would read as something else, so an install without the stim event plays no revive.

**Cues (`cues/actions.ts`).**

- `weaponSwitch` events → `weapon.switch` at the draw time, following the player at 1.2 m. A switch is skipped
  when:
  - it is the first item (`initial`);
  - it re-creates the item already in hand (`from === to`);
  - the player is dead;
  - it comes within `switchMinGap` (0.25 s) of that player's previous switch.
- `revive` events → `player.revive` at the revived player (0.4 m), attributed to the reviver. A revive for or
  by the perspective player gets the usual +10 priority.

**Engine.**

- `rtpcValue`: a curve's value is its input, else the parameter default, else 0. This applies to `shapeLayer`
  and to `deadLayer`.
- A shaped loop's curves now apply from its start, also when no curve has a driven input: they are evaluated
  once, at the defaults and the voice's view. Before, unit 131 ignored the curves of such loops. On the v4 map
  this changes only map ambience (off by default): 132 of its 549 live loop layers start 9 dB lower (parameter
  4061653853 at its default 0). The defuser beep loop is unchanged.
- `view.firstPerson` is a per-voice input. The audio frame carries `viewDevice`, the entity the device-view
  camera looks through.
  - A loop that follows that entity starts with its cockpit layers. Its third-person layers are dead and never
    start.
  - When the camera enters or leaves the device, `updateView` restarts only the loops on that entity whose
    layers have a first-person curve. The restart uses the 100 ms loop fade-in at the loop's offset.
  - Each pump compares one id and allocates nothing.
- `variation(range, cue, layer, salt)` draws each one-shot or loop layer's offset when the voice starts. The
  draw is a pure 32-bit hash of the cue index, the layer index and the property, so a seek or a replay gets the
  same values and there are no allocations. The gain offset goes into the layer's base gain. The pitch offset
  goes into the source detune, and the RTPC updates keep it.

## Measurements

**Init bank** (`stmg.test.ts` is the synthetic layout test):

- 284 game parameters, 36 state groups and 13 switch groups.
- 41 parameters have a non-zero default.
- The drone parameters (velocity, RPM, stick, slope), first person, barbed wire and the occlusion-like 1124325299
  all default to 0. Unit 131's assumption holds, and the drone voices are unchanged: `drones.real.test.ts` with
  the v4 map on Chalet R01 gives 22 → 12 loop voices, 242 → 84 sources and 0 muted-layer sources, as before.
- The only used curves with a non-zero default are 104 curves on parameter 100932818 (−1), in the PCX-33's two
  NPC single-shot recipes.

**Randomizers.**

| Measure                              | Value                                                |
| ------------------------------------ | ---------------------------------------------------- |
| Node objects in the banks            | 233,824                                              |
| … with a pitch range                 | 2,561 (±75 cents ×655, ±50 ×456, ±100 ×270)          |
| … with a volume range                | 82 (−3..0 dB ×31, −6..0 ×17)                         |
| Sound-map layers                     | 7,975                                                |
| … with a pitch range / a gain range  | 3,761 / 50                                           |
| Recipes with a range, by category    | `destruction.hit` 72/78, `destruction.break` 99/117, |
|                                      | `destruction.destroy` 40/48, `melee.hit` 13/13,      |
|                                      | ambience 9/35, weapons 26/1,173, impacts, damage     |
| Footsteps, shots, reloads, UI, drone | none                                                 |

Footsteps, shots and the rest have no range in the banks, so the game varies them only by picking among
alternatives (units 17 and 29 already do). No invented defaults were added.

**Weapon switch and revive** (`actions.real.test.ts`, Villa `Match-2026-11-26_21-21-48-3440`, v4 map,
`%TEMP%\r6-e2e\148\actions.json`):

| Round | Switch events | Switch cues | Revives | Revive cues |
| ----- | ------------- | ----------- | ------- | ----------- |
| R01   | 89            | 75          | 0       | 0           |
| R02   | 134           | 120         | 0       | 0           |
| R03   | 118           | 104         | 1       | 1           |
| R04   | 91            | 79          | 1       | 1           |
| R05   | 113           | 100         | 0       | 0           |
| R06   | 116           | 104         | 0       | 0           |
| R07   | 96            | 87          | 0       | 0           |
| R08   | 75            | 66          | 0       | 0           |

Of the events that get no cue, 9–10 per round are the players' first items (`initial`). The other 0–4 come
within 0.25 s of the same player's previous switch. No switch in this match re-creates the item in hand or
comes from a dead player. The test asserts the cue count against an independent count of the same rules, and that every cue has
a position.

**Sound map v4 build** (full install): 1,547 recipes (v3: 1,545), 41/41 categories, 79 s.

## Tests

- `loopRtpc.test.ts`: the defaults, the first-person live and dead layers, `viewLayers`, and the spread and
  determinism of `variation` (2,000 draws reach both ends of ±75 with a mean of 0) plus its switch.
- `engine.test.ts`:
  - One-shots get offsets within the recipe ranges, the same on two runs, and none with `soundVariation` off.
  - The device view on the drone restarts the motor with the cockpit layer. Another device in view restarts
    nothing, and leaving the view restores the outside layer.
  - A loop without a driven curve starts at its curve's value for the game default (and at its static gain
    with `soundRtpc` off).
- `cues.test.ts`: the mock round's revive. Synthetic switches cover each skip rule, `actions: false` and a map
  without the categories.
- `stmg.test.ts` (the layout, another bank version, a truncated table), `forgeProvider.test.ts` (defaults, `view.firstPerson`, ranges, `voiceToLayer`) and the category
  counts in `build.test.ts` and `soundlab.test.tsx` (41).
- e2e `29-audio-engine.spec.ts`: a real-round test (R6_REAL=1, `R6_SHOTS_ROUND`, `R6_SHOTS_CACHE`) follows the
  reviver (else the first switching player) in first person. It plays from that player's switch, or 2 s before
  the revive, until both have passed. It asserts `scheduledByKind.weaponSwitch` (and `revive`).
  - The test follows a player because a free camera above the map culls the 20 m switch foley. A first try in
    free view scheduled no switch cues at all.
  - Villa R04, from 42.7 s to 106.3 s: 24 switch cues and 1 revive. The run also scheduled 236 footsteps and
    123 shots; 507 cues were culled and none were missing or unavailable.
  - Results are written to `%TEMP%\r6-e2e\29\real-148.json`.
- Other e2e runs:
  - 17 (mock) passes after its category count went from 39 to 41.
  - 29 (mock) and 95 (real) pass.
  - 95's mock test fails on its first footstep after the drag release (−0.5 to −4 ms lead, 4 of 6 runs). On
    master it fails 6 of 6 the same way (−1.7 to −6.9 ms), so the failure predates this unit.

## What is still not like the game

- **Stand-in events.** The game's weapon-specific equip and holster foley is somewhere in
  `BNK_Global_Foley_Weapon` or the weapon banks, unnamed. The viewer plays the shared gadget equip for every
  switch and no holster sound. Gadget-specific equips (`Play_F_G_<Gadget>_Equip`) exist but would need the
  item → gadget mapping.
- **Revive.** The revive plays at its completion with the stim's hit. The revive's start and its cloth foley are
  not modelled (the replay has no revive-start event). The revive and the switch rules have confidence
  `medium`; a tag in the Sound Lab overrides them.
- **Randomizer shape.** Wwise rolls each node of the chain on its own, so the sum of uniform draws is not uniform.
  The viewer draws once over the summed range, independently per layer, so the layers of one blend do not share
  their parents' roll.
- **Curves on one-shots.** Only loops are shaped (the sound map carries curves for loop voices only, unit 131).
  The two PCX-33 recipes with a non-zero default are one-shot shots, where the −1 default makes the curves
  neutral anyway. Ramp types and built-in bindings (distance, azimuth) are read but not used, and the parameters
  the game sets at run time (occlusion, ambience zones) stay at their defaults.
- **Cockpit.** The device view of a drone plays its cockpit layers. `BNK_S_Cam_GDrone` (the drone camera bank,
  6 unnamed events) is not used. Prefetch and the warm window still fetch the third-person layers, so a cockpit
  layer first decodes when the camera enters the drone.
- **Bullet impacts on players** are the existing `damage.*` cues (borrowing the bullet-impact recipe). Nothing
  new was added.
