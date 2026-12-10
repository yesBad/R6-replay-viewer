/**
 * Unit 131: drone motor voices on real rounds (opt-in: R6_REAL=1 and a sound map built with unit 131's game
 * parameters, `R6_131_SOUNDMAP=<soundmap.json>` or `<R6_SHOTS_CACHE>/sound/soundmap.json`). Runs the audio
 * engine (fake WebAudio, silent stand-in media of the real lengths) through each round with `soundRtpc` off and
 * on and counts, for the drone engine recipe: loop voices started, sources started (one per layer), sources per
 * minute of drone movement, the sources of layers the game mutes in third person (first-person cockpit, barbed
 * wire), and the summed layer power (Σ gain², relative) while a drone moves. Rounds: `R6_131_ROUNDS` (comma-
 * separated .rec paths) or Chalet R01–R04. Writes %TEMP%\r6-e2e\131\drones.json; prints numbers only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildSoundCues, defaultSettings, type RoundData, type SoundMap } from '@r6/shared';
import { describe, expect, it } from 'vitest';
import { AudioEngine, type AudioFrame } from './engine';
import { type FakeAudioBuffer, FakeAudioContext, type FakeGain } from './fakeAudioContext';
import { deadLayer, loopRtpcFlags } from './loopRtpc';

const REC_DIR = 'Match-2026-11-25_20-06-26-22976';
const STEP_MS = 40;

function soundMapPath(): string | undefined {
  const e = process.env;
  const cands = [
    e.R6_131_SOUNDMAP,
    e.R6_SHOTS_CACHE && path.join(e.R6_SHOTS_CACHE, 'sound', 'soundmap.json'),
  ];
  return cands.find((p): p is string => !!p && fs.existsSync(p));
}

function rounds(): string[] {
  const e = process.env;
  if (e.R6_131_ROUNDS) return e.R6_131_ROUNDS.split(',').filter((p) => fs.existsSync(p));
  const dir = path.join(e.R6_REPLAY_DIR ?? '', REC_DIR);
  if (!e.R6_REPLAY_DIR || !fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => /-R0[1-4]\.rec$/i.test(f))
    .sort()
    .map((f) => path.join(dir, f));
}

/** Silent 8-bit WAV of `sec` seconds (the fake context reads the header for the buffer length). */
function silentWav(sec: number, channels: number): ArrayBuffer {
  const rate = 1000;
  const frames = Math.max(1, Math.round(sec * rate));
  const data = frames * channels;
  const b = new ArrayBuffer(44 + data);
  const dv = new DataView(b);
  const tag = (o: number, s: string) => {
    for (let i = 0; i < 4; i++) dv.setUint8(o + i, s.charCodeAt(i));
  };
  tag(0, 'RIFF');
  dv.setUint32(4, 36 + data, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * channels, true);
  dv.setUint16(32, channels, true);
  dv.setUint16(34, 8, true);
  tag(36, 'data');
  dv.setUint32(40, data, true);
  return b;
}

interface Run {
  /** Drone motor loop voices (loopStart cues) and their median length (s). */
  loopVoices: number;
  loopMedianS: number;
  sources: number;
  /** Sources started per minute of drone movement. */
  sourcesPerMovingMin: number;
  /** Sources of layers the game mutes in third person (first person, barbed wire). */
  mutedLayerSources: number;
  /** Sources of the 0.415 s RPM grain. */
  grainSources: number;
  /** Mean Σ gain² of the drone layers over the pumps where a drone layer sounds (relative power). */
  meanPower: number;
  /** Share of that power from the shortest layer (the RPM grain). */
  grainShare: number;
}

function movingSeconds(round: RoundData): number {
  let s = 0;
  for (const d of round.devices) {
    if (d.kind !== 'drone') continue;
    for (let i = 1; i < d.t.length; i++) {
      const dt = d.t[i] - d.t[i - 1];
      const v = Math.hypot(d.pos[i * 3] - d.pos[i * 3 - 3], d.pos[i * 3 + 1] - d.pos[i * 3 - 2]) / dt;
      if (dt > 0 && v > 0.15 && v < 20) s += dt;
    }
  }
  return s;
}

async function runRound(round: RoundData, map: SoundMap, rtpc: boolean): Promise<Run> {
  const recipeId = map.categories['drone.engine']?.[0];
  const recipe = recipeId ? map.recipes[recipeId] : undefined;
  const layers = recipe?.variants[0] ?? [];
  const droneMedia = new Set(layers.map((l) => l.mediaId));
  const muted = new Set(layers.filter((l) => deadLayer(l.rtpc)).map((l) => l.mediaId));
  const grain = layers.reduce((a, l) => ((l.durationSec ?? 99) < (a?.durationSec ?? 99) ? l : a), layers[0]);
  const lengths = new Map<number, { sec: number; ch: number }>();
  for (const r of Object.values(map.recipes))
    for (const v of r.variants) for (const l of v) lengths.set(l.mediaId, { sec: l.durationSec ?? 1, ch: 1 });

  let perf = 10_000;
  const ctx = new FakeAudioContext(() => perf);
  const idOf = new WeakMap<ArrayBuffer, number>();
  const bufId = new WeakMap<object, number>();
  const decode = ctx.decodeAudioData.bind(ctx);
  ctx.decodeAudioData = async (ab: ArrayBuffer): Promise<FakeAudioBuffer> => {
    const b = await decode(ab);
    const id = idOf.get(ab);
    if (id !== undefined) bufId.set(b, id);
    return b;
  };
  loopRtpcFlags.on = rtpc;
  loopRtpcFlags.epoch++;
  const spans: number[] = [];
  const eng = new AudioEngine({
    buildCues: (r, m, o) => {
      const cues = buildSoundCues(r, m, o);
      const open = new Map<string, number>();
      for (const c of cues) {
        if (c.recipe !== recipeId) continue;
        if (c.kind === 'loopStart') open.set(c.loopKey ?? '', c.t);
        else if (c.kind === 'loopStop') spans.push(c.t - (open.get(c.loopKey ?? '') ?? c.t));
      }
      return cues;
    },
    createContext: () => ctx as unknown as AudioContext,
    now: () => perf,
    fetchBytes: async (url) => {
      const id = Number(/(\d+)\.(?:wav|ogg)$/.exec(url)?.[1]);
      const len = lengths.get(id) ?? { sec: 1, ch: 1 };
      const ab = silentWav(len.sec, len.ch);
      idOf.set(ab, id);
      return ab;
    },
    fetchJson: async () => ({ mediaId: 0, channels: 1, rate: 48000, samples: 0, slices: [] }),
  });
  eng.setSoundMap(map);
  eng.setRound(round);
  const audio = { ...defaultSettings().audio };
  const frame: AudioFrame = {
    time: 0,
    playing: true,
    speed: 1,
    audio,
    snapshot: null,
    cameraMode: 'free',
    followed: 0,
  };
  let powerSum = 0;
  let grainSum = 0;
  let powerN = 0;
  for (let t = 0; t < round.duration; t += STEP_MS / 1000) {
    perf += STEP_MS;
    ctx.advance(STEP_MS / 1000);
    frame.time = t;
    eng.pump(frame);
    for (let k = 0; k < 6; k++) await Promise.resolve();
    let p = 0;
    let g = 0;
    for (const s of ctx.sources) {
      const id = s.buffer ? bufId.get(s.buffer) : undefined;
      if (s.ended || id === undefined || !droneMedia.has(id) || (s.startArgs?.when ?? 0) > ctx.currentTime)
        continue;
      const gainNode = [...s.outputs][0] as FakeGain | undefined;
      const v = gainNode?.gain.value ?? 0;
      p += v * v;
      if (id === grain?.mediaId) g += v * v;
    }
    if (p > 0) {
      powerSum += p;
      grainSum += g;
      powerN++;
    }
  }
  const drone = ctx.sources.filter((s) => s.buffer && droneMedia.has(bufId.get(s.buffer) ?? -1));
  eng.dispose();
  spans.sort((a, b) => a - b);
  const moving = movingSeconds(round);
  return {
    loopVoices: spans.length,
    loopMedianS: Math.round((spans[spans.length >> 1] ?? 0) * 100) / 100,
    sources: drone.length,
    sourcesPerMovingMin: Math.round((drone.length / Math.max(1, moving)) * 600) / 10,
    mutedLayerSources: drone.filter((s) => muted.has(bufId.get(s.buffer as object) ?? -1)).length,
    grainSources: drone.filter((s) => bufId.get(s.buffer as object) === grain?.mediaId).length,
    meanPower: powerN ? Math.round((powerSum / powerN) * 1000) / 1000 : 0,
    grainShare: powerSum ? Math.round((grainSum / powerSum) * 1000) / 1000 : 0,
  };
}

const mapFile = soundMapPath();
const files = rounds();
const run = process.env.R6_REAL === '1' && !!mapFile && files.length > 0;

describe.skipIf(!run)('drone motor voices on real rounds (R6_REAL=1, unit 131)', () => {
  it('starts the motor once per driving span, without the muted layers', async () => {
    const { parseRound } = await import('@r6/rec-parser');
    const map = JSON.parse(fs.readFileSync(mapFile as string, 'utf8')) as SoundMap;
    const recipeId = map.categories['drone.engine']?.[0];
    const shaped = !!recipeId && map.recipes[recipeId]?.variants[0]?.some((l) => l.rtpc?.length);
    const out: Record<string, unknown>[] = [];
    try {
      for (const file of files) {
        const round = await parseRound(file);
        const off = await runRound(round, map, false);
        const on = await runRound(round, map, true);
        out.push({
          round: path.basename(file).replace(/^.*-(R\d+)\.rec$/i, '$1'),
          movingS: movingSeconds(round),
          off,
          on,
        });
        console.log(
          `[131] ${path.basename(file).slice(-7, -4)} off ${JSON.stringify(off)}\n[131]     on  ${JSON.stringify(on)}`,
        );
        if (shaped) {
          expect(on.mutedLayerSources).toBe(0);
          expect(on.loopVoices).toBeLessThanOrEqual(off.loopVoices);
          expect(on.sources).toBeLessThan(off.sources);
        }
      }
    } finally {
      loopRtpcFlags.on = true;
      loopRtpcFlags.epoch++;
    }
    const dir = path.join(process.env.TEMP || process.env.TMPDIR || '/tmp', 'r6-e2e', '131');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'drones.json'), JSON.stringify({ shaped, rounds: out }, null, 2));
  }, 600_000);
});
