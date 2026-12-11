/**
 * Unit 131: game-parameter (Wwise RTPC) shaping of loop voices. Docs: docs/units/131-looped-sounds.md.
 *
 * The game does not restart the drone motor per movement: `Play_S_G_GDrone_Engine` is one blend of looping
 * layers (idle, drive, strain, RPM grains, barbed-wire scrape, a first-person cockpit loop) whose volume,
 * pitch and filters follow the drone's game parameters (velocity, RPM, stick axis, slope). The sound map
 * carries those curves per layer (`SoundLayer.rtpc`); this module evaluates them:
 *  - `droneInputs`: the parameters from the drone's replay track at a time (speed over a short window);
 *  - `shapeLayer`: a layer's gain, pitch and filter values for given inputs;
 *  - `deadLayer`: a layer muted by a parameter the viewer holds at 0 (third person, no barbed wire), never
 *    started at all.
 * Pure: no WebAudio. `loopRtpcFlags.on` is the `engine.experiment({ soundRtpc })` switch.
 *
 * Unit 148 (docs/units/148-sound-gaps.md): a curve without an input sits at its parameter's game default
 * (`SoundRtpc.default`, from the Init bank) instead of 0; `view.firstPerson` is a per-voice input (1 while the
 * camera looks through the loop's drone: its cockpit layers play and the third-person ones never start); and
 * `variation` draws each play's Wwise randomizer offset (gain dB / pitch cents), seeded by the cue so a seek
 * replays the same values (`engine.experiment({ soundVariation })`).
 */
import {
  type DeviceTrack,
  type SoundLayer,
  type SoundRtpc,
  type SoundRtpcInput,
  sampleVec3,
  type Vec3,
} from '@r6/shared';

/**
 * `engine.experiment({ soundRtpc })` (default on). `epoch` changes on every set, so the audio engine rebuilds its
 * cues. Unit 148: `variation` is `engine.experiment({ soundVariation })` (default on; read at each voice start).
 */
export const loopRtpcFlags = { on: true, epoch: 0, variation: true };

export function setLoopRtpcFlags(o: Record<string, unknown>): void {
  if (o.reset) {
    if (!loopRtpcFlags.on) loopRtpcFlags.epoch++;
    loopRtpcFlags.on = true;
    loopRtpcFlags.variation = true;
  }
  if (typeof o.soundRtpc === 'boolean' && o.soundRtpc !== loopRtpcFlags.on) {
    loopRtpcFlags.on = o.soundRtpc;
    loopRtpcFlags.epoch++;
  }
  if (typeof o.soundVariation === 'boolean') loopRtpcFlags.variation = o.soundVariation;
}

export function loopRtpcFlagState(): Record<string, unknown> {
  return { soundRtpc: loopRtpcFlags.on, soundVariation: loopRtpcFlags.variation };
}

/**
 * How the drone's replay motion maps to its game parameters. The game sets them from the physics and the
 * stick; the replay has positions only, so: velocity from the horizontal speed (the curves span 0..200 with
 * their cross-fades at 10–60, which fits 10 units per m/s: drones cruise at 3–4.7 m/s), RPM from the speed
 * over a longer window, the stick axis forward (the replay has no input), slope from the climb angle.
 */
export const DRONE_RTPC = {
  /** Speed window (s) for velocity and slope. */
  window: 0.25,
  /** Longer window (s) for RPM (the motor spins up and down slower than the wheels move). */
  rpmWindow: 0.5,
  /** GP_S_G_GDrone_Velocity units per m/s of horizontal speed (0..200). */
  velocityPerMps: 10,
  velocityMax: 200,
  /** Horizontal speed (m/s) at RPM 1. */
  rpmFullMps: 4,
  /** Climb angle (rad) at slope 1. */
  slopeFull: Math.PI / 6,
  /** Below this horizontal speed (m/s) the slope is 0 (lifts and drops are not climbing). */
  slopeMinMps: 0.3,
};

export type RtpcInputs = Partial<Record<SoundRtpcInput, number>>;

const pa: Vec3 = [0, 0, 0];
const pb: Vec3 = [0, 0, 0];

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** Game-parameter values of a drone at time `t` from its replay track (all 0 outside the track). */
export function droneInputs(track: DeviceTrack, t: number, out: RtpcInputs = {}): RtpcInputs {
  const m = DRONE_RTPC;
  out['drone.velocity'] = 0;
  out['drone.rpm'] = 0;
  out['drone.yaxis'] = 0;
  out['drone.slope'] = 0;
  const n = track.t.length;
  if (n < 2 || t <= track.t[0] || t > track.t[n - 1] + m.window || !Number.isFinite(t)) return out;
  if (!sampleVec3(track.t, track.pos, t, pb) || !sampleVec3(track.t, track.pos, t - m.window, pa)) return out;
  const vh = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) / m.window;
  const vz = (pb[2] - pa[2]) / m.window;
  sampleVec3(track.t, track.pos, t - m.rpmWindow, pa);
  const vr = Math.hypot(pb[0] - pa[0], pb[1] - pa[1]) / m.rpmWindow;
  const rpm = clamp(vr / m.rpmFullMps, 0, 1);
  out['drone.velocity'] = clamp(vh * m.velocityPerMps, 0, m.velocityMax);
  out['drone.rpm'] = rpm;
  out['drone.yaxis'] = rpm;
  out['drone.slope'] = vh >= m.slopeMinMps ? clamp(Math.atan2(vz, vh) / m.slopeFull, 0, 1) : 0;
  return out;
}

/** A curve at x: linear between points (or held, `step`), held beyond the ends. */
export function evalCurve(points: readonly (readonly [number, number])[], x: number, step = false): number {
  const n = points.length;
  if (!n) return 0;
  if (!(x > points[0][0])) return points[0][1];
  if (x >= points[n - 1][0]) return points[n - 1][1];
  let i = 0;
  while (i < n - 2 && x >= points[i + 1][0]) i++;
  const [x0, y0] = points[i];
  const [x1, y1] = points[i + 1];
  if (step || !(x1 > x0)) return y0;
  return y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
}

export interface LayerShape {
  /** Linear gain factor on top of the layer's static gain. */
  gain: number;
  /** Cents added to the layer's static pitch. */
  cents: number;
  /** Wwise LPF / HPF (0..100) added to the layer's own. */
  lpf: number;
  hpf: number;
}

/** A curve's parameter value: its input when given, else the parameter's game default (unit 148), else 0. */
export function rtpcValue(c: SoundRtpc, inputs: Readonly<RtpcInputs> | undefined): number {
  const v = c.input ? inputs?.[c.input] : undefined;
  return v ?? c.default ?? 0;
}

/** A layer's shape for the given inputs (a parameter without an input is held at its default). */
export function shapeLayer(
  curves: readonly SoundRtpc[],
  inputs: Readonly<RtpcInputs>,
  out?: LayerShape,
): LayerShape {
  const s = out ?? { gain: 1, cents: 0, lpf: 0, hpf: 0 };
  s.gain = 1;
  s.cents = 0;
  s.lpf = 0;
  s.hpf = 0;
  for (const c of curves) {
    const x = rtpcValue(c, inputs);
    const y = evalCurve(c.points, x, c.step);
    if (c.param === 'volume' || c.param === 'blend') s.gain *= Math.max(0, y);
    else if (c.param === 'pitch') s.cents += y;
    else if (c.param === 'lpf') s.lpf += y;
    else s.hpf += y;
  }
  return s;
}

/** Inputs fixed for a voice's life (a change restarts the loop): the first-person view (unit 148). */
function staticInput(input: SoundRtpcInput | undefined): boolean {
  return input === undefined || input === 'view.firstPerson';
}

const THIRD_PERSON: RtpcInputs = { 'view.firstPerson': 0 };
const FIRST_PERSON: RtpcInputs = { 'view.firstPerson': 1 };

/** The static inputs of a voice: first person (1) or not (0). */
export function viewInputs(firstPerson: boolean): Readonly<RtpcInputs> {
  return firstPerson ? FIRST_PERSON : THIRD_PERSON;
}

/**
 * Silent whatever the driven inputs do: a parameter held at its default, or the voice's view (third person
 * unless `firstPerson`), mutes it (−80 dB or less).
 */
export function deadLayer(curves: readonly SoundRtpc[] | undefined, firstPerson = false): boolean {
  if (!curves?.length) return false;
  const inputs = viewInputs(firstPerson);
  let g = 1;
  for (const c of curves)
    if (staticInput(c.input) && (c.param === 'volume' || c.param === 'blend'))
      g *= Math.max(0, evalCurve(c.points, rtpcValue(c, inputs), c.step));
  return g <= 1e-4;
}

/**
 * The layers a loop plays (with `soundRtpc`: without the dead ones, for the voice's view); one-shots play them
 * all.
 */
export function liveLayers(
  layers: readonly SoundLayer[],
  loop: boolean,
  firstPerson = false,
): readonly SoundLayer[] {
  return loop && loopRtpcFlags.on && layers.some((l) => l.rtpc)
    ? layers.filter((l) => !deadLayer(l.rtpc, firstPerson))
    : layers;
}

/** The layer has curves that move with an input the viewer drives while it plays. */
export function drivenLayer(curves: readonly SoundRtpc[] | undefined): boolean {
  return !!curves?.some((c) => !staticInput(c.input));
}

/** The layers have a curve on the first-person view: the loop restarts when the camera enters or leaves its device. */
export function viewLayers(layers: readonly SoundLayer[]): boolean {
  for (const l of layers) if (l.rtpc?.some((c) => c.input === 'view.firstPerson')) return true;
  return false;
}

/** 32-bit mix of two integers (deterministic, well spread). */
function mix32(a: number, b: number): number {
  let h = Math.imul(a ^ 0x2c1b3c6d, 0x297a2d39) ^ Math.imul(b + 0x7f4a7c15, 0x9e3779b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  return h >>> 0;
}

/**
 * Unit 148: one play's randomizer offset in [lo, hi] (Wwise draws a uniform value per play and node; the
 * sound map sums the chain's ranges), seeded by the cue and the layer (and a salt per property), so the same
 * cue always draws the same offset. 0 without a range or with `soundVariation` off.
 */
export function variation(
  range: readonly [number, number] | undefined,
  cue: number,
  layer: number,
  salt: number,
): number {
  if (!range || !loopRtpcFlags.variation) return 0;
  const [lo, hi] = range;
  if (!(hi > lo)) return Number.isFinite(lo) ? lo : 0;
  const u = mix32(mix32(cue, layer), salt) / 4294967296;
  return lo + (hi - lo) * u;
}

/** Salts of `variation` per property. */
export const VARIATION_GAIN = 0x67;
export const VARIATION_PITCH = 0x70;

/** Wwise LPF (0..100) → cutoff Hz (as the sound map's `lpfToHz`); ≤ 0 = open. */
export function lpfHz(v: number): number {
  return v <= 0 ? 20000 : Math.max(20, 20000 * 2 ** (-Math.min(100, v) / 10));
}

/** Wwise LPF value of a cutoff (inverse of `lpfHz`). */
export function lpfValue(hz: number | undefined): number {
  return hz && hz > 0 && hz < 20000 ? -10 * Math.log2(hz / 20000) : 0;
}

/** Wwise HPF (0..100) → cutoff Hz (mirror of the LPF mapping); ≤ 0 = open (0 Hz). */
export function hpfHz(v: number): number {
  return v <= 0 ? 0 : Math.min(20000, 20 * 2 ** (Math.min(100, v) / 10));
}
