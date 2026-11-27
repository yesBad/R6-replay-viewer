/**
 * Synthetic audio for mock mode / tests: deterministic 16-bit PCM WAV tones and noise bursts that
 * Chromium's decodeAudioData can decode. Media ids ≥ 900000 are reserved for mocks.
 * Served by the mock `r6snd://` handler as `media/<id>.wav` and `plug/<id>.json`.
 */
import type { PlugInfo } from '../contracts/sound';
import { mulberry32 } from '../util';

export interface SynthSpec {
  /** Base frequency (Hz); 0 = noise. */
  freq: number;
  durationSec: number;
  decay?: number; // exponential decay rate (1/s)
  shape?: 'sine' | 'square' | 'noise' | 'chirp';
  gain?: number; // 0..1
  channels?: 1 | 2;
  rate?: number;
}

export const MOCK_MEDIA: Record<number, SynthSpec> = {
  900001: { freq: 0, durationSec: 0.35, decay: 18, shape: 'noise', gain: 0.9 }, // single shot
  900002: { freq: 0, durationSec: 0.25, decay: 25, shape: 'noise', gain: 0.6 }, // suppressed shot
  900003: { freq: 1200, durationSec: 0.12, decay: 20, shape: 'sine', gain: 0.5 }, // ui click
  900004: { freq: 880, durationSec: 0.18, decay: 10, shape: 'sine', gain: 0.6 }, // countdown beep
  900005: { freq: 440, durationSec: 0.6, decay: 4, shape: 'square', gain: 0.35 }, // kill confirm
  900006: { freq: 660, durationSec: 0.6, decay: 4, shape: 'square', gain: 0.4 }, // headshot
  900007: { freq: 0, durationSec: 0.09, decay: 45, shape: 'noise', gain: 0.35 }, // footstep
  900008: { freq: 0, durationSec: 1.6, decay: 2.5, shape: 'noise', gain: 1 }, // explosion
  900009: { freq: 220, durationSec: 1.0, shape: 'chirp', gain: 0.25 }, // drone loop
  900010: { freq: 300, durationSec: 0.8, decay: 3, shape: 'chirp', gain: 0.4 }, // reload
  900011: { freq: 1000, durationSec: 0.1, decay: 12, shape: 'square', gain: 0.3 }, // defuser beep
  900012: { freq: 150, durationSec: 2.0, shape: 'sine', gain: 0.15, channels: 2 }, // ambience
  900013: { freq: 520, durationSec: 0.9, decay: 3, shape: 'sine', gain: 0.5 }, // round start/end
};

/** Auto-fire PLUG mock: 12 shots at 80 ms cadence + 0.6 s tail. */
export const MOCK_PLUG_ID = 900100;
export const MOCK_PLUG_SHOTS = 12;
export const MOCK_PLUG_CADENCE = 0.08;
const MOCK_RATE = 48000;

function synthSamples(spec: SynthSpec, seed: number): Float32Array[] {
  const rate = spec.rate ?? MOCK_RATE;
  const channels = spec.channels ?? 1;
  const n = Math.max(1, Math.round(spec.durationSec * rate));
  const rnd = mulberry32(seed);
  const out: Float32Array[] = [];
  for (let c = 0; c < channels; c++) out.push(new Float32Array(n));
  const gain = spec.gain ?? 0.5;
  const shape = spec.shape ?? 'sine';
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    const env = (spec.decay ? Math.exp(-spec.decay * t) : 1) * Math.min(1, i / 48, (n - i) / 48);
    let v: number;
    if (shape === 'noise' || spec.freq === 0) v = rnd() * 2 - 1;
    else if (shape === 'square') v = Math.sin(2 * Math.PI * spec.freq * t) >= 0 ? 1 : -1;
    else if (shape === 'chirp')
      v = Math.sin(2 * Math.PI * spec.freq * t * (1 + 0.5 * Math.sin(2 * Math.PI * 3 * t)));
    else v = Math.sin(2 * Math.PI * spec.freq * t);
    for (let c = 0; c < channels; c++) out[c][i] = v * env * gain * (c === 1 ? 0.9 : 1);
  }
  return out;
}

/** Encode planar float channels as a 16-bit PCM WAV file. */
export function encodeWav(channels: Float32Array[], rate: number): Uint8Array {
  const nch = channels.length;
  const n = channels[0]?.length ?? 0;
  const dataBytes = n * nch * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const dv = new DataView(buf);
  const w = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i));
  };
  w(0, 'RIFF');
  dv.setUint32(4, 36 + dataBytes, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true);
  dv.setUint16(22, nch, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * nch * 2, true);
  dv.setUint16(32, nch * 2, true);
  dv.setUint16(34, 16, true);
  w(36, 'data');
  dv.setUint32(40, dataBytes, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < nch; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      dv.setInt16(o, Math.round(s * 32767), true);
      o += 2;
    }
  }
  return new Uint8Array(buf);
}

function plugSamples(): { samples: Float32Array; info: PlugInfo } {
  const rate = MOCK_RATE;
  const shot = synthSamples(MOCK_MEDIA[900001], 7)[0];
  const cadence = Math.round(MOCK_PLUG_CADENCE * rate);
  const tailLen = Math.round(0.6 * rate);
  const total = cadence * MOCK_PLUG_SHOTS + tailLen;
  const samples = new Float32Array(total);
  const slices: PlugInfo['slices'] = [];
  for (let s = 0; s < MOCK_PLUG_SHOTS; s++) {
    const at = s * cadence;
    for (let i = 0; i < cadence && i < shot.length; i++) samples[at + i] += shot[i];
    slices.push({ start: at, end: at + cadence, kind: 'shot' });
  }
  const tailAt = cadence * MOCK_PLUG_SHOTS;
  for (let i = 0; i < tailLen; i++)
    samples[tailAt + i] = shot[Math.min(shot.length - 1, i)] * Math.exp(-6 * (i / rate)) * 0.5;
  slices.push({ start: tailAt, end: total, kind: 'tail' });
  return { samples, info: { mediaId: MOCK_PLUG_ID, channels: 1, rate, samples: total, slices } };
}

/** WAV bytes for a mock media id (including the PLUG id), or undefined if unknown. */
export function mockMediaWav(id: number): Uint8Array | undefined {
  if (id === MOCK_PLUG_ID) return encodeWav([plugSamples().samples], MOCK_RATE);
  const spec = MOCK_MEDIA[id];
  if (!spec) return undefined;
  return encodeWav(synthSamples(spec, id), spec.rate ?? MOCK_RATE);
}

export function mockPlugInfo(id: number): PlugInfo | undefined {
  return id === MOCK_PLUG_ID ? plugSamples().info : undefined;
}

export function mockMediaDuration(id: number): number | undefined {
  if (id === MOCK_PLUG_ID) return MOCK_PLUG_CADENCE * MOCK_PLUG_SHOTS + 0.6;
  return MOCK_MEDIA[id]?.durationSec;
}
