# Unit 131: looped sounds (drones first)

Branch `fix/131-looped-sounds`. The complaint: a drone that moves even slightly makes an awful noise, as if a
~0.1 s sound were being looped. The goal: a moving drone gets one continuous motor. It starts, sustains as a
seamless loop modulated by speed, and stops, with short fades and no retriggering. The same mechanism serves the
other continuous sounds.

| Switch      | Default | What                                                                                                                                                                                                       |
| ----------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `soundRtpc` | on      | Loop layers follow the game's parameter curves (Wwise RTPCs): drone velocity, RPM, stick and slope. Layers that a parameter held at 0 mutes never start, and a drone's motor is one loop per driving span. |

`engine.experiment({ soundRtpc: false })` restores the unit 28 / 29 behaviour: one loop per movement segment, all
layers at their static gains, and a 50 ms stop fade. The switch rebuilds the audio cues when it changes
(`loopRtpcFlags.epoch`). Code: `features/audio/loopRtpc.ts` (pure curve evaluation), `AudioEngine.updateRtpc`,
`cues/world.ts` (`buildDroneCues`), and in the forge `wwise/resolve.ts` (`chainRtpcs`).

## What was wrong

The drone engine is `Play_S_G_GDrone_Engine` (event 3077717406, bank `BNK_G_GDrone` 2386954882). In Wwise it is a
blend of 11 looping sounds. Their volume, pitch and filters follow game parameters through RTPC curves on the
sounds, their containers and their blend tracks:

| Media     | Length | Role (from the curves)                                                                        |
| --------- | ------ | --------------------------------------------------------------------------------------------- |
| 344232534 | 11.9 s | idle: full at velocity 0–10, gone at 30; fades out as the slope rises to 0.23                 |
| 786345970 | 6.4 s  | drive: fades in at velocity 10 → 30; fades out as the slope rises to 0.17                     |
| 210873726 | 10.0 s | drive body: volume −∞ → 0 dB over velocity 0 → 50, pitch −700 → +700 cents over 0 → 200       |
| 676587926 | 4.1 s  | strain pair, cross-faded on velocity 1.4 → 60; only while climbing (slope > 0.02)             |
| 489532204 | 8.6 s  | (the other half of the strain pair)                                                           |
| 618897435 | 0.42 s | RPM grain: rises with RPM to full at 0.9, pitch on the stick axis                             |
| 456501318 | 1.9 s  | RPM grain, −34 dB at RPM 0, full at 0.11                                                      |
| 629581175 | stereo | barbed-wire scrape (velocity cross-fade, muted unless the barbed-wire parameter is above 0.5) |
| 733529795 | stereo | (the other barbed-wire half)                                                                  |
| 296403208 | —      | first-person and barbed wire only                                                             |
| 233244608 | 3.45 s | first-person (cockpit) only                                                                   |

The viewer played every one of the 11 at its static gain whenever the drone moved. That included the two
barbed-wire scrapes, the first-person layers and the 0.42 s RPM grain at full level. It also restarted that blend
for every movement segment: a segment ended 0.25 s after the last move and a new one began after a 0.6 s pause,
so a drone nudged around started the 0.42 s grain and ten other layers over and over. Median loop length was
2.5–3.7 s, and the summed layer power was about 12 dB above the game's at cruising speed. In the game,
third-person playback has four of the eleven silent (the 1P flag and barbed wire are 0). At velocity 0 the
remaining motor layers are also near silent: the idle loop is the only one audible.

## What changed

- **Forge (sound map v3, `SOUNDMAP_BUILD_VERSION` 2 → 3).** Loop voices carry their RTPC curves
  (`SoundLayer.rtpc`, additive), collected along the container chain: each node's own curves plus, inside a
  blend (Layer container), the track's cross-fade curve on its parameter and the track's own RTPCs. Volume curves
  in dB scaling (2) become linear gain factors. Pitch is in cents, and LPF / HPF on the Wwise 0–100 scale; all
  interpolations except constant (9) are treated as linear. The four drone parameters are named in
  `GAME_PARAM_INPUTS` (`GP_S_G_GDrone_{Velocity, RPM, Yaxis, Slope}` → `drone.*`). Other parameters have no
  input and are held at 0. Without the curves the build is byte-identical to v2 (checked on the full map
  against a build with the RTPC pass stripped). 42 recipes and 661 layers carry curves: `drone.engine`,
  `defuser.beep`, `ambience.map` and some NPC shot layers.
- **Cues (`buildDroneCues`).** When the drone recipe is velocity-driven and `soundRtpc` is on, the motor runs
  over driving spans rather than movement segments. Moves closer than `droneMotorHang` (3 s) share a span, the
  span runs `droneMotorTail` (1.5 s) past the last move, and moves within `droneMotorGrace` (1 s) of the spawn
  (the throw) are ignored. Stops inside a span are left to the curves: the motor drops to the idle layer.
- **Engine.**
  - Loop layers whose curves mute them at 0 (first person, barbed wire) are never started, prefetched or warmed
    (`liveLayers`).
  - Every ~30 ms the engine evaluates each shaped voice's inputs from the followed drone's replay track
    (`droneInputs`). It drives each layer's gain, detune, low-pass and high-pass toward the curve values with
    `setTargetAtTime` (τ 80 ms), so speed changes glide.
  - Loops fade in over 100 ms (`FADE_LOOP_START_S`; a loop restored mid-file after a seek no longer starts on a
    click) and out over 150 ms at their stop (`FADE_LOOP_END_S`; was 50 ms).
- **Inputs from the replay (`DRONE_RTPC`).**
  - Velocity is the horizontal speed over 0.25 s at 10 units per m/s, clamped to 0..200. The curves' cross-fades
    sit at 10–60, and drones cruise at 3–4.7 m/s.
  - RPM is the speed over 0.5 s divided by 4 m/s. The stick axis is taken equal to RPM (forward).
  - Slope is the climb angle over 0.25 s, with 30° = 1, and is 0 below 0.3 m/s.

## Measurements

`drones.real.test.ts` (`R6_REAL=1`, `R6_131_SOUNDMAP=<soundmap.json>`, optional `R6_131_ROUNDS`). It runs the audio
engine over real rounds with a fake audio context and silent media, with the switch off and on. It counts loop
voices, buffer sources, and the sources of layers the curves mute, and writes `%TEMP%\r6-e2e\131\drones.json`.
Rounds: Chalet R01–R04 (`Match-2026-11-25_20-06-26-22976`). "Power" is the summed Σ gain² of the motor's layers
while a drone moves (relative; 1 = one layer at 0 dB).

| Round | Moving | Loop voices off → on | Sources off → on | Sources per moving minute | Muted-layer sources | Median loop | Power off → on |
| ----- | ------ | -------------------- | ---------------- | ------------------------- | ------------------- | ----------- | -------------- |
| R01   | 110 s  | 22 → 12              | 242 → 84         | 132 → 46                  | 88 → 0              | 3.4 → 14 s  | 9.3 → 0.60     |
| R02   | 108 s  | 17 → 11              | 187 → 77         | 104 → 43                  | 68 → 0              | 3.7 → 11 s  | 8.0 → 0.58     |
| R03   | 71 s   | 17 → 7               | 187 → 49         | 157 → 41                  | 68 → 0              | 3.5 → 9.8 s | 10.0 → 0.66    |
| R04   | 196 s  | 52 → 30              | 572 → 210        | 175 → 64                  | 208 → 0             | 2.5 → 7.1 s | 11.8 → 0.66    |

The motor is 11–12 dB quieter, and the 0.42 s grain's share of it rises from 0.5% to 4%. The grain is still
there, but only near full RPM and under the drive layers, as in the game. Remaining starts are one per driving
span (7 live layers each); the voice no longer restarts while the drone keeps moving.

Unit tests: `loopRtpc.test.ts` covers curves, dead and driven layers, the inputs from a track and the switch.
`engine.test.ts` drives a loop idle → drive → idle with no restart, checks that the muted layer is never
started, that the switch off gives static gains, and that the switch rebuilds cues. `cues.test.ts` covers the
motor spans. `resolve.test.ts` and `forgeProvider.test.ts` cover the curve extraction and parameter names.

## What is still not like the game

- **Assumed inputs.** The velocity unit (10 per m/s) is fitted to the curve breakpoints, not read from the game.
  The stick axis is taken as forward: reversing is not detected from the orientation. The barbed-wire and 1P
  parameters are held at 0, so a drone in barbed wire does not scrape. The device view has no cockpit sound:
  the 1P layers stay muted even when the camera is on the drone.
- **Parameter defaults.** Parameters without an input are evaluated at 0, but the game starts them at their
  default value (STMG `RTPCRamping`, not read yet). This is neutral for the drone and the defuser. Two ambience
  parameters (4061653853, 3825566326) are −9 dB at 0; ambience is off by default.
- **Curve shapes.** Interpolations other than constant are linear (Wwise has log, exp and S-curves). The Play
  action's transition time and the parameters' own ramp (slew) rates are not modelled; the 80 ms smoothing
  stands in for them.
- **One-shot variation.** Recipes have no random gain or pitch range (Wwise `ranged` props, e.g. −6..0 dB on the
  drone hop). Footsteps and shots repeat identically, which is a likely part of "sound poor overall"
  (follow-up).
- **Loop seams** rely on the decoders' exact sample counts (unit 15 measured ≤ 20 µs); the layers have no
  loop-point crossfade.
- Other continuous sounds (the defuser loop, ambience) go through the same path, but their curves are on
  parameters the viewer does not drive yet.
