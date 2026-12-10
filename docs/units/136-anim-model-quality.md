# Unit 136: character animation and model quality (`anim-model-quality`)

Branch `fix/136-anim-model-quality`. User feedback item 4: "the animations and models look pretty bad (these are hard
to fix, since they may not be available in Siege's files)". The same user plays on the **lowest settings**
(feedback item 3).

This unit triaged what looks bad on real rounds, in third and first person, counted how often each problem shows,
and fixed the largest one the data supports. The ranked list at the end says, for every remaining item, whether
the game files hold what it needs and where.

| Switch      | Default | What                                                                                                                                                                                                 |
| ----------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `charTiers` | on      | Every quality preset draws the animated, textured operators (tier 2). Off: unit 26's tiers, where Low draws team-coloured capsules and Medium draws static meshes in fixed stance poses (`pose.ts`). |

## The finding: Low and Medium never showed the animated operators

`selectTier` (`characters/pose.ts`) still held unit 26's rule from before the game's clips, LODs and materials
were in the cache:

| Preset | Before (`charTiers` off)                                               | Now (`charTiers` on)                                    |
| ------ | ---------------------------------------------------------------------- | ------------------------------------------------------- |
| Low    | tier 0: a capsule in team colour per player                            | tier 2: the operator's model, clips, aim, items, deaths |
| Medium | tier 1: the body mesh frozen in a stand / crouch / prone pose, sliding | tier 2                                                  |
| High+  | tier 2                                                                 | tier 2 (unchanged)                                      |

None of unit 45–127's animation work (locomotion, aim, deaths, DBNO, reloads, held items, rappel) and none of
unit 39 / 48's materials reached a Low or Medium user. The app picks Low by itself on integrated graphics and
Medium on entry cards (unit 107), and the user's own report is from Low. The user guide described Low as
"operators switch to simpler models sooner", which was not what the code did.

The presets already scale what the animated operators cost: Low's character LOD scale is 0.6 (simpler models
from ~1.7× nearer, unit 107) and its character textures are capped at 512 px. The posing cost is the same at
every preset (unit 103 / 120 numbers).

Changing the switch rebuilds the views like a preset change does (`tierKey`: preset + switch).

## Triage on real rounds

### Method

- **Close-ups** (`e2e/136-anim-quality.spec.ts`): for every player of Chalet R04 (`Match-2026-11-25_20-06-26-22976`,
  9 operators), the first 0.4 s stretch after the action start of each kind: running (> 2.6 m/s), walking, idle,
  crouch-moving, prone, aiming (zoom < 0.95). Three cameras at 2.6 m whose line of sight to the hips is clear (map
  raycast): front quarter, side, back; the follow camera; a 1/15 s sequence of 10 frames from a camera tracking the
  body; first person for the walk, run and aim moments. Names hidden, no outlines, HUD off. 47 moments, 188 stills,
  470 sequence frames, 20 first-person shots, under `%TEMP%\r6-e2e\136\chalet\` (not committed).
- **Pose audit** (`characters.poseAudit`, `poseAudit.ts`): while playing 60 s from the action start in the overhead
  view (every player posed every frame), each posed character adds one sample: the path that posed it, the posed
  foot's distance to the replay's foot target, and the barrel's angle to the view direction while aiming (aim weight
  ≥ 0.95), with what sat on top of the aim when that angle is over 20°. Three rounds, three seasons' maps: Chalet R04,
  Clubhouse R02 (`Match-2026-11-22_17-54-36-21624`), Outback R02 (`Match-2026-11-22_15-47-23-21624`), High preset.
  Off by default (one boolean test per character and frame).

### Pose paths at High (pose audit, samples = posed characters × frames)

| Round         | Samples | `clipAim`     | `held`      | `clipProcAim` | `death` / `down` / `rappel` | `procedural` |
| ------------- | ------- | ------------- | ----------- | ------------- | --------------------------- | ------------ |
| Chalet R04    | 20,056  | 16,674 (83 %) | 1,716 (9 %) | 1,207 (6.0 %) | 362 / 0 / 97                | 0            |
| Clubhouse R02 | 16,250  | 13,861 (85 %) | 1,107 (7 %) | 5 (0.03 %)    | 861 / 15 / 401              | 0            |
| Outback R02   | 9,949   | 7,466 (75 %)  | 384 (4 %)   | 296 (3.0 %)   | 1,684 / 7 / 112             | 0            |

- **`procedural`** (the unit 26 rig without clips): **0** samples on all three rounds. Every living character at
  tier 2 is posed from the game's clips.
- **`clipAim`**: locomotion clips with the weapon's own 3P aim / lean / hold clips (unit 64), 75–85 %.
- **`clipProcAim`**: locomotion clips with the procedural aim and arms, 0.03–6 %. On Chalet R04 it is Twitch (1,017) and
  Thatcher (190). With the reason recorded (30 s at Low and at Medium, same round) every one of these samples is `empty:slot`: the
  item in the hands is a gadget slot whose 3P set in the hero's `fpanim.json` has no clips. For Twitch that is the
  shock drone (set `50757936156`, `clips: {}`); unit 61 found no 3P drone set and unit 64 no drone throw clip.
- **`held`**: a gadget or the drone phone on its 3P clips (unit 61 / 71), 4–9 %.
- **`death` / `down` / `rappel`**: the death machine's clips, DBNO, the rope (units 51, 127).

### Foot and aim errors at High

| Round         | Foot to replay target: ≤ 2 cm / 2–5 / 5–10 / 10–20 / > 20 cm | Barrel to view, clip aim: ≤ 2° / 2–5 / 5–10 / 10–20 / > 20° |
| ------------- | ------------------------------------------------------------ | ----------------------------------------------------------- |
| Chalet R04    | 33,737 (98.2 %) / 410 / 131 / 43 / 37                        | 8,137 (89 %) / 118 / 131 / 170 / 559 (6.1 %)                |
| Clubhouse R02 | 23,666 (97.2 %) / 263 / 274 / 74 / 77                        | 7,297 (82 %) / 141 / 130 / 163 / 1,133 (12.8 %)             |
| Outback R02   | 14,953 (96.9 %) / 219 / 121 / 37 / 96                        | 4,584 (84 %) / 81 / 50 / 193 / 524 (9.6 %)                  |

- Feet: 97–98 % of the upright clip-posed feet sit within 2 cm of the foot positions the replay records; over
  10 cm is 0.2–0.9 % (steps onto stairs and ledges, where the clip and the target disagree for a few frames).
- Aim: the samples over 20° are almost all a weapon switch or a reload on top of the aim (the barrel leaves the view
  on purpose there, as in the game). Outback R02: 397 reload (`layered`), 127 switch, 4 on the rope. Chalet R04 at
  Low (30 s): 297 switch, 69 reload, 7 rope, 5 held item. The cause `steep` (view pitch past the aim clips' range)
  and `other-clipAim` never showed.

### What the close-ups show (High)

Counted over the 47 moments of Chalet R04 (9 operators), each looked at from three sides:

| What                                                                        | Moments             | Cause                                                                                                                                                                             |
| --------------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T-pose, bind pose, capsule or procedural fallback                           | 0 / 47              | —                                                                                                                                                                                 |
| Hands off the gun, gun pointing away from the view                          | 0 / 47              | aim outliers are reloads and weapon switches (audit)                                                                                                                              |
| Broken skinning, missing parts or textures, wrong LOD up close              | 0 / 47              | the close cameras draw LOD 0                                                                                                                                                      |
| Stance looks odd on a single frame (wide split, one foot raised while idle) | 3 / 47              | replay foot targets mid-step (the feet sit on the game's own foot positions within 2 cm)                                                                                          |
| Hair as a dark mass, skin flat                                              | every close face    | hair (`0x3051C028`, Kajiya-Kay) and skin (`0x841DC11F9`, detail albedo / normal) shaders not ported (unit 48)                                                                     |
| Gun and optic in a strong purple / white                                    | 1 operator (Mira)   | the equipped skin: skin `364502773791` sets a `_tint` of (0.30, 0.01, 0.82) on 26 attachment builds of the cache; that is the skin's own colour in the data, not an editor colour |
| Follow camera inside the followed player's head                             | 1 / 47 follow shots | camera collision (not this unit)                                                                                                                                                  |

The third-person look at High is close to the game in these shots: clip locomotion with the replay's own foot
placement, the game's aim and hold per weapon, real materials. The visible gap between the app and the game for
the user was the preset.

## Before / after on Low and Medium

Chalet R04, same moments and cameras, the switch off (`x0`) against on (`base`), each preset in its own run
(`R6_136_SETTINGS='{"render":{"quality":"low","qualityChosen":true}}'`, then `"medium"`; players 0, 4, 8 × run,
idle, crouch; four cameras each, first person for the runs).

| Preset | Off (`x0`)                                                                                               | On (`base`)                                                               |
| ------ | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Low    | a red or blue capsule per player in every shot, a capsule in first person                                | the operator, running / crouching / aiming as at High, textures at 512 px |
| Medium | the body mesh standing or kneeling still, gun at rest while running, no stride, sliding along the replay | the same poses as at High                                                 |

The pose audit says the same in numbers (Chalet R04, 30 s from the action start, overhead):

| Preset | Switch | Posed by                                               | Barrel to view while aiming, ≤ 2° / > 20°       |
| ------ | ------ | ------------------------------------------------------ | ----------------------------------------------- |
| Low    | off    | capsule 14,427 (100 %)                                 | — (no gun)                                      |
| Low    | on     | clipAim 7,433, held 932, clipProcAim 1,019, rappel 105 | 3,425 (85 %) / 366 (switches and reloads)       |
| Medium | off    | static 9,239 (100 %)                                   | 12 (0.2 %) / 1,052 (18 %): the gun does not aim |
| Medium | on     | clipAim 7,192, held 846, clipProcAim 961, rappel 107   | 3,335 (86 %) / 353 (switches and reloads)       |

At Low and Medium with the switch on, the feet sit within 2 cm of the replay's targets for 98 % of samples, as at
High.

## Cost

Spec 46 real round (Chalet R04) at **Low**, playing, under the GPU lock, drift-balanced in one session: on (`base`),
off (`+old`), on again (`+new2`); "on" below is the mean of the two on runs. ms per frame, mean of 240 frames.

| View          | `chars` CPU off → on | Scene submit CPU off → on | CPU total off → on | GPU p10 off → on | Frame interval p50 off / on | Draws off → on |
| ------------- | -------------------- | ------------------------- | ------------------ | ---------------- | --------------------------- | -------------- |
| t60 follow 3P | 0.85 → 1.77          | 15.2 → 17.7               | 20.7 → 24.5        | 12.7 → 13.6      | 18.1 / 18.5                 | 738 → 869      |
| t60 overhead  | 0.74 → 1.53          | 9.7 → 12.7                | 12.1 → 16.0        | 14.5 → 15.4      | 18.0 / 18.0                 | 822 → 947      |
| t90 follow 3P | 0.49 → 0.99          | 8.6 → 11.8                | 11.9 → 15.7        | 10.6 → 11.3      | 18.0 / 18.0                 | 459 → 620      |
| t90 overhead  | 0.53 → 1.45          | 9.3 → 13.0                | 11.3 → 16.1        | 14.3 → 15.2      | 18.0 / 18.0                 | 787 → 942      |

- Animated operators cost more than capsules: +0.5–0.9 ms of posing (`chars`), +2.6–3.7 ms of draw submission
  (13–30 draws per operator even at the far LODs, one per sub-mesh × material, against 3 for a capsule) and
  +0.7–1.0 ms of GPU (p10). That is the price of the fix, and it is the same per character as at High; the per-character
  posing cost is unit 103 / 120's.
- On this machine the frame interval stays where it was (p50 18 ms in every view, both ways). The t60 follow view
  has hitches with the switch off too (p90 36.6 ms off and on).
- **High and above are unchanged**: they drew tier 2 before and after. The only per-frame additions on that path are
  the view key (`tierKey`, one short string) and the pose audit's off test, one boolean per posed character; not
  measured separately.
- Item 12 of the ranked list (fewer draws per far-LOD operator) would win back most of the submission cost.

## Tests

- `pose.test.ts`: every preset gives tier 2 with the switch on; unit 26's tiers with it off; the view key changes
  with the preset and with the switch.
- `poseAudit.test.ts`: bins, the barrel-to-view angle (roll does not count), foot errors, recording per source,
  operator and reason, and the hook's start / stop.
- `e2e/136-anim-quality.spec.ts` (real data only): the close-ups, A/B per `R6_136_EXP`, and the audit
  (`R6_136_AUDIT`).

Gates: `bun run typecheck`, `bun run lint`, `R6_WORKER=1 bun run test` pass.

## Ranked list: fixed and remaining

Ranked by visual impact × how often it shows. "Data" says whether the game files hold what a fix needs.

| #   | Item                                                                                   | How often                                                                             | Cause                    | Status / data                                                                                                                                                                                                                                               |
| --- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Low: capsules; Medium: frozen stance meshes                                            | every character, every frame, on Low and Medium                                       | our code (unit 26 tiers) | **Fixed** (`charTiers`, on).                                                                                                                                                                                                                                |
| 2   | Empty hands / procedural arms while a gadget is in the hands                           | 6.0 / 0.03 / 3.0 % of posed samples (Chalet / Clubhouse / Outback); 0 of 47 close-ups | missing 3P item entry    | Partly in the data: unit 61 built the 3P item clips for gadgets with a set; the items behind these samples have no 3P set in the hero's `fpanim.json` (`empty:slot`, mostly Twitch's shock drone). A drone throw has no 3P clip (unit 64, not in the data). |
| 3   | Hair and skin shading (hair a dark mass, skin flat)                                    | every face on screen up close                                                         | not ported               | In the data: the shader code records `0xD8F8C3E5` of hair `0x3051C028` (shift / exponent params) and skin `0x841DC11F9` (detail albedo, detail normal) are read by unit 48's parser; the engine lighting functions they call are not in the data.           |
| 4   | Turning in place: the idle body rotates with the yaw, the feet follow the replay       | every standing turn                                                                   | data                     | Not in the data: the locomotion machine has no standing turn-step clips (unit 51; unit 49's candidates are slope additives). The replay's feet are the game's own positions and are followed within 2 cm.                                                   |
| 5   | Walk / run / sprint blend thresholds and playback rate                                 | every gait change                                                                     | not decoded              | In the data, not decoded: the speed remap nodes of machine `0x3962EA2216` (research/animation.md §5). Measured clip speeds stand in; feet stay on the replay's targets (foot error ≤ 2 cm in 97–98 % of samples).                                           |
| 6   | Lying deaths, prone on the back, directional deaths by hit zone                        | rare (prone deaths, leg / arm kills)                                                  | replay                   | Clips in the data (`Prone` / `Prone_Back` deaths, hit-zone deaths, unit 51); the replay has no belly / back flag and only head-or-other hit zones.                                                                                                          |
| 7   | Throws, vaults, gadget equips                                                          | each throw / vault                                                                    | data + replay            | `ThrowHigh` / `ThrowLow` exist without a release key; vaults have no replay trigger; throwables' equip state (`Equip_And_Cook`) not decoded (units 51, 64).                                                                                                 |
| 8   | Fingers follow the canonical drivers, not the clips' finger tracks                     | close-ups of hands                                                                    | our code                 | In the data: the clips carry finger tracks (unit 45). Not done.                                                                                                                                                                                             |
| 9   | No knife / gadget mesh in first-person throws; one-handed pistol sets on generic clips | each FP throw, FP pistol nav                                                          | data                     | Not in the data for the throw item's attach (units 61 / 71); the one-handed sets' own clips are referenced through no named state (unit 54).                                                                                                                |
| 10  | Single-frame stance oddities (wide split, raised foot while idle)                      | 3 / 47 close-up moments                                                               | replay foot targets      | The feet follow the game's recorded foot positions; the game's blend between them (sync groups) is not decoded.                                                                                                                                             |
| 11  | Eye refraction, film depth fade, class-15 (Blitz) bodies                               | close-ups of those operators                                                          | data / not ported        | Unit 48: refraction midplane map not used; class-15 materials have no shader code in the data.                                                                                                                                                              |
| 12  | Cost at Low: 13–30 draws per operator at the far LODs                                  | every frame at Low / Medium                                                           | our code                 | Not done: the far LODs keep one draw per sub-mesh × material (see Cost); merging them per operator (one skinned draw, an atlas or array texture) is engine work, no data needed.                                                                            |

## What is still not like the game

- Everything in rows 2–12 above.
- At Low the animated operators cost more than capsules did (see Cost). A user who wants the old capsules for
  speed has no setting for it; `charTiers` is an `engine.experiment` switch only.
