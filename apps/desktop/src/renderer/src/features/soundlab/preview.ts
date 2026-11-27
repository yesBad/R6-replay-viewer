/**
 * Sound Lab preview player (WebAudio): plays recipe layers from `r6snd://media/<id>.(ogg|wav)` with their
 * gain / pitch / delay / low-pass, and PLUG auto-fire bursts by slice (`start(when, offset, dur)` with
 * short edge fades, sound.md §6). Errors are counted and surfaced to the UI, never thrown at the user.
 */
import type { PlugInfo, PlugSlice, SoundLayer, SoundRecipe } from '@r6/shared';
import { layerUrl } from './model';

export interface PreviewStats {
  played: number;
  decoded: number;
  errors: number;
  /** Media the `r6snd://` handler answered 404 for (unknown or undecodable) — not errors. */
  unavailable: number;
  active: number;
  lastUrl?: string;
  lastError?: string;
  contextState?: string;
}

type Listener = () => void;

const FADE = 0.004;
/** Loops play this long in the lab. */
const LOOP_PREVIEW_SEC = 4;
/** `r6snd://` answers 503 while the media index is still building: retry with backoff. */
const RETRY_503_MS = [250, 500, 1000, 2000];

/** 404 from `r6snd://`: unknown or undecodable media. */
export class MediaUnavailable extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** fetch with the `r6snd://` status contract: 503 → retry, 404 → MediaUnavailable, other → Error. */
export async function fetchSound(url: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url);
    if (r.ok) return r;
    if (r.status === 503 && attempt < RETRY_503_MS.length) {
      await sleep(RETRY_503_MS[attempt]);
      continue;
    }
    if (r.status === 404) throw new MediaUnavailable(`${url}: unavailable`);
    throw new Error(`${url}: HTTP ${r.status}`);
  }
}

class PreviewPlayer {
  private ctx?: AudioContext;
  private master?: GainNode;
  private buffers = new Map<string, Promise<AudioBuffer>>();
  private plugs = new Map<number, Promise<PlugInfo | undefined>>();
  private voices = new Set<AudioBufferSourceNode>();
  private seq = new Map<string, number>();
  private listeners = new Set<Listener>();
  stats: PreviewStats = { played: 0, decoded: 0, errors: 0, unavailable: 0, active: 0 };
  volume = 0.8;

  subscribe = (l: Listener): (() => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  private emit() {
    this.stats = { ...this.stats, active: this.voices.size, contextState: this.ctx?.state };
    for (const l of this.listeners) l();
  }

  private context(): AudioContext {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
    return this.ctx;
  }

  setVolume(v: number) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master) this.master.gain.value = this.volume;
    this.emit();
  }

  private fail(url: string, e: unknown) {
    if (e instanceof MediaUnavailable) this.stats.unavailable++;
    else this.stats.errors++;
    this.stats.lastUrl = url;
    this.stats.lastError = e instanceof Error ? e.message : String(e);
    this.emit();
  }

  load(url: string): Promise<AudioBuffer> {
    let p = this.buffers.get(url);
    if (!p) {
      const ctx = this.context();
      p = fetchSound(url)
        .then((r) => r.arrayBuffer())
        .then((ab) => ctx.decodeAudioData(ab))
        .then((b) => {
          this.stats.decoded++;
          this.emit();
          return b;
        });
      p.catch(() => this.buffers.delete(url));
      this.buffers.set(url, p);
    }
    return p;
  }

  plugInfo(r: SoundRecipe): Promise<PlugInfo | undefined> {
    if (r.plug?.slices.length)
      return Promise.resolve({
        mediaId: r.plug.mediaId,
        rate: r.plug.rate,
        channels: r.variants[0]?.[0]?.channels ?? 1,
        samples: r.plug.slices.at(-1)?.end ?? 0,
        slices: r.plug.slices,
      });
    const id = r.plug?.mediaId ?? r.variants[0]?.[0]?.mediaId;
    if (id === undefined) return Promise.resolve(undefined);
    let p = this.plugs.get(id);
    if (!p) {
      p = fetchSound(`r6snd://plug/${id}.json`)
        .then((res) => res.json() as Promise<PlugInfo>)
        .catch(() => undefined);
      this.plugs.set(id, p);
      // a miss (not ready / unavailable) is not cached: the next preview asks again
      void p.then((info) => {
        if (!info) this.plugs.delete(id);
      });
    }
    return p;
  }

  private voice(
    buf: AudioBuffer,
    layer: Pick<SoundLayer, 'gainDb' | 'pitchCents' | 'lpfHz' | 'loop'>,
    when: number,
    offset = 0,
    duration?: number,
  ) {
    const ctx = this.context();
    const master = this.master as GainNode;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 2 ** ((layer.pitchCents ?? 0) / 1200);
    const g = ctx.createGain();
    const peak = 10 ** ((layer.gainDb ?? 0) / 20);
    let node: AudioNode = src;
    if (layer.lpfHz && layer.lpfHz < 20000) {
      const f = ctx.createBiquadFilter();
      f.type = 'lowpass';
      f.frequency.value = layer.lpfHz;
      node.connect(f);
      node = f;
    }
    node.connect(g);
    g.connect(master);
    if (duration !== undefined) {
      // slice: short fades at both edges against clicks
      g.gain.setValueAtTime(0, when);
      g.gain.linearRampToValueAtTime(peak, when + FADE);
      g.gain.setValueAtTime(peak, Math.max(when + FADE, when + duration - FADE));
      g.gain.linearRampToValueAtTime(0, when + duration);
      src.start(when, offset, duration);
    } else {
      g.gain.value = peak;
      src.loop = !!layer.loop;
      src.start(when, offset);
      if (layer.loop) src.stop(when + LOOP_PREVIEW_SEC);
    }
    this.voices.add(src);
    this.stats.played++;
    src.onended = () => {
      this.voices.delete(src);
      this.emit();
    };
    this.emit();
  }

  /** Play one layer as authored (gain, pitch, delay, lpf, loop). */
  async playLayer(layer: SoundLayer, extraDelayMs = 0): Promise<boolean> {
    const url = layerUrl(layer);
    this.stats.lastUrl = url;
    try {
      const buf = await this.load(url);
      const ctx = this.context();
      this.voice(buf, layer, ctx.currentTime + 0.01 + (layer.delayMs + extraDelayMs) / 1000);
      return true;
    } catch (e) {
      this.fail(url, e);
      return false;
    }
  }

  /** Pick a variant like the engine (random / sequence / first) and play its layers together. */
  async playRecipe(r: SoundRecipe, variantIndex?: number): Promise<boolean> {
    if (r.plug) return this.playPlug(r, 'shot');
    if (!r.variants.length) return false;
    let i = variantIndex ?? 0;
    if (variantIndex === undefined) {
      if (r.pick === 'random') i = Math.floor(Math.random() * r.variants.length);
      else if (r.pick === 'sequence') {
        i = (this.seq.get(r.id) ?? -1) + 1;
        this.seq.set(r.id, i);
      }
    }
    const v = r.variants[i % r.variants.length];
    const ok = await Promise.all(v.map((l) => this.playLayer(l)));
    return ok.every(Boolean);
  }

  /** PLUG preview: one shot, a burst of `shots` at the slice cadence (+ tail), or the tail alone. */
  async playPlug(r: SoundRecipe, mode: 'shot' | 'burst' | 'tail', shots = 8): Promise<boolean> {
    const layer = r.variants[0]?.[0];
    if (!layer) return false;
    const url = layerUrl(layer);
    try {
      const [buf, info] = await Promise.all([this.load(url), this.plugInfo(r)]);
      if (!info?.slices.length) {
        this.voice(buf, layer, this.context().currentTime + 0.01);
        return true;
      }
      const rate = info.rate || buf.sampleRate;
      const shotSlices = info.slices.filter((s) => s.kind === 'shot');
      const tail = info.slices.find((s) => s.kind === 'tail');
      const ctx = this.context();
      const t0 = ctx.currentTime + 0.02;
      const play = (s: PlugSlice, when: number) =>
        this.voice(
          buf,
          { ...layer, loop: false },
          when,
          s.start / rate,
          Math.max(0.005, (s.end - s.start) / rate),
        );
      if (mode === 'tail') {
        if (tail) play(tail, t0);
        return true;
      }
      const n = mode === 'shot' ? 1 : Math.max(1, shots);
      const cadence = plugCadence(info) ?? 0.1;
      for (let k = 0; k < n; k++)
        play(shotSlices[k % Math.max(1, shotSlices.length)] ?? info.slices[0], t0 + k * cadence);
      if (tail && mode === 'burst') play(tail, t0 + n * cadence);
      return true;
    } catch (e) {
      this.fail(url, e);
      return false;
    }
  }

  stopAll() {
    for (const v of this.voices) {
      try {
        v.stop();
      } catch {
        /* already stopped */
      }
    }
    this.voices.clear();
    this.emit();
  }
}

export function plugCadence(info: Pick<PlugInfo, 'slices' | 'rate'>): number | undefined {
  const shots = info.slices.filter((s) => s.kind === 'shot');
  if (shots.length < 2 || !info.rate) return undefined;
  const gaps = shots.slice(1).map((s, i) => s.start - shots[i].start);
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)] / info.rate;
}

export const preview = new PreviewPlayer();
