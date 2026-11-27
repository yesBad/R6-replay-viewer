/**
 * Audio engine (SCAFFOLD; unit 29 owns): WebAudio graph master → buses; cues from
 * `buildSoundCues(round, soundMap)` scheduled with a 250 ms lookahead against playbackClock;
 * buffers fetched from r6snd:// (pcm/plug → .wav, vorbis → .ogg) with a small cache; PannerNode
 * (HRTF) per spatial voice positioned in the replay frame with the listener on ctx.listenerPose().
 * Seek/pause stop all voices and re-arm the cursor. Stats via `__r6test.call('audio')`.
 */
import {
  buildSoundCues,
  type MediaKind,
  type RoundData,
  type SoundBus,
  type SoundCue,
  type SoundLayer,
  type SoundMap,
  type Vec3,
} from '@r6/shared';
import { invoke } from '../../bridge';
import { type AudioGraphStats, markReady, registerTestHook } from '../../test/r6test';
import type { EngineContext } from '../engine/context';
import { registerSystem } from '../engine/registry';

const LOOKAHEAD = 0.25;
const MAX_VOICES = 48;

export function mediaUrl(id: number, kind: MediaKind): string {
  return kind === 'vorbis' ? `r6snd://media/${id}.ogg` : `r6snd://media/${id}.wav`;
}

interface Voice {
  src: AudioBufferSourceNode;
  gain: GainNode;
  panner?: PannerNode;
  followPlayer?: number;
  priority: number;
  started: number;
}

class AudioEngine {
  ctx: AudioContext;
  master: GainNode;
  buses = new Map<SoundBus, GainNode>();
  buffers = new Map<string, Promise<AudioBuffer | null>>();
  loaded = 0;
  cues: SoundCue[] = [];
  cursor = 0;
  voices = new Set<Voice>();
  started = 0;
  scheduled = 0;
  lastCueT: number | undefined;
  map: SoundMap | null = null;
  round: RoundData | null = null;
  wasPlaying = false;

  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
    for (const b of ['weapons', 'foley', 'gadgets', 'ui', 'ambience', 'voice', 'music'] as SoundBus[]) {
      const g = this.ctx.createGain();
      g.connect(this.master);
      this.buses.set(b, g);
    }
  }

  setCues(round: RoundData | null, map: SoundMap | null) {
    this.round = round;
    this.map = map;
    this.cues = round && map ? buildSoundCues(round, map) : [];
    this.cursor = 0;
  }

  buffer(layer: SoundLayer): Promise<AudioBuffer | null> {
    const url = mediaUrl(layer.mediaId, layer.kind);
    let p = this.buffers.get(url);
    if (!p) {
      p = fetch(url)
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(`${url} ${r.status}`))))
        .then((ab) => this.ctx.decodeAudioData(ab))
        .then((b) => {
          this.loaded++;
          return b;
        })
        .catch((e) => {
          console.warn('[audio]', e instanceof Error ? e.message : e);
          return null;
        });
      this.buffers.set(url, p);
    }
    return p;
  }

  seekTo(t: number) {
    this.stopAll();
    let lo = 0;
    let hi = this.cues.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.cues[mid].t < t) lo = mid + 1;
      else hi = mid;
    }
    this.cursor = lo;
  }

  stopAll() {
    for (const v of this.voices) {
      try {
        v.src.stop();
      } catch {
        /* already stopped */
      }
    }
    this.voices.clear();
  }

  playCue(cue: SoundCue, when: number, pos?: Vec3) {
    const recipe = this.map?.recipes[cue.recipe];
    if (!recipe?.variants.length) return;
    if (this.voices.size >= MAX_VOICES) {
      let worst: Voice | undefined;
      for (const v of this.voices) if (!worst || v.priority < worst.priority) worst = v;
      if (worst && worst.priority <= recipe.priority) {
        try {
          worst.src.stop();
        } catch {
          /* noop */
        }
        this.voices.delete(worst);
      } else return;
    }
    const variant =
      recipe.variants[recipe.pick === 'random' ? Math.floor(Math.random() * recipe.variants.length) : 0];
    for (const layer of variant) {
      void this.buffer(layer).then((buf) => {
        if (!buf) return;
        const src = this.ctx.createBufferSource();
        src.buffer = buf;
        src.loop = layer.loop;
        src.detune.value = layer.pitchCents;
        const gain = this.ctx.createGain();
        gain.gain.value = 10 ** (((layer.gainDb ?? 0) + (cue.gainDb ?? 0)) / 20);
        src.connect(gain);
        let panner: PannerNode | undefined;
        const bus = this.buses.get(recipe.bus) ?? this.master;
        if (recipe.spatial && pos) {
          panner = this.ctx.createPanner();
          panner.panningModel = 'HRTF';
          panner.distanceModel = 'inverse';
          panner.refDistance = 2;
          panner.maxDistance = recipe.attenuation?.maxDistance ?? 80;
          panner.rolloffFactor = 1;
          panner.positionX.value = pos[0];
          panner.positionY.value = pos[1];
          panner.positionZ.value = pos[2];
          gain.connect(panner).connect(bus);
        } else gain.connect(bus);
        let offset = 0;
        let dur: number | undefined;
        const plug = recipe.plug;
        if (plug && cue.slice !== undefined) {
          const s = plug.slices.filter((x) => x.kind === 'shot')[
            cue.slice % Math.max(1, plug.slices.length - 1)
          ];
          if (s) {
            offset = s.start / plug.rate;
            dur = (s.end - s.start) / plug.rate;
          }
        }
        const at = Math.max(this.ctx.currentTime, when + layer.delayMs / 1000);
        src.start(at, offset, dur);
        const v: Voice = {
          src,
          gain,
          panner,
          followPlayer: cue.followPlayer,
          priority: recipe.priority,
          started: at,
        };
        this.voices.add(v);
        this.started++;
        src.onended = () => this.voices.delete(v);
      });
    }
  }

  update(ec: EngineContext) {
    const s = ec.settings.audio;
    this.master.gain.value = s.master;
    for (const [b, g] of this.buses) g.gain.value = s.buses[b] ?? 1;
    // listener in replay frame
    const lp = ec.listenerPose();
    const l = this.ctx.listener;
    if (l.positionX) {
      l.positionX.value = lp.position[0];
      l.positionY.value = lp.position[1];
      l.positionZ.value = lp.position[2];
      l.forwardX.value = lp.forward[0];
      l.forwardY.value = lp.forward[1];
      l.forwardZ.value = lp.forward[2];
      l.upX.value = lp.up[0];
      l.upY.value = lp.up[1];
      l.upZ.value = lp.up[2];
    }
    // moving voices follow players
    const snap = ec.snapshot;
    if (snap) {
      for (const v of this.voices) {
        if (v.panner && v.followPlayer !== undefined) {
          const p = snap.players[v.followPlayer];
          if (p) {
            v.panner.positionX.value = p.pos[0];
            v.panner.positionY.value = p.pos[1];
            v.panner.positionZ.value = p.pos[2] + 1.4;
          }
        }
      }
    }
    if (!ec.playing) {
      if (this.wasPlaying) this.stopAll();
      this.wasPlaying = false;
      return;
    }
    if (!this.wasPlaying) {
      this.seekTo(ec.time);
      this.wasPlaying = true;
      if (this.ctx.state === 'suspended') void this.ctx.resume();
    }
    const horizon = ec.time + LOOKAHEAD * ec.speed;
    while (this.cursor < this.cues.length && this.cues[this.cursor].t <= horizon) {
      const cue = this.cues[this.cursor++];
      if (cue.t < ec.time - 0.05) continue;
      const when = this.ctx.currentTime + (cue.t - ec.time) / ec.speed;
      let pos = cue.pos;
      const pi = cue.followPlayer ?? cue.playerIndex;
      if (!pos && pi !== undefined && snap?.players[pi]) {
        const p = snap.players[pi].pos;
        pos = [p[0], p[1], p[2] + 1.4];
      }
      this.playCue(cue, when, pos);
      this.scheduled++;
      this.lastCueT = cue.t;
    }
  }

  stats(): AudioGraphStats {
    return {
      contextState: this.ctx.state,
      voicesActive: this.voices.size,
      voicesStarted: this.started,
      buffersLoaded: this.loaded,
      cuesScheduled: this.scheduled,
      lastCueT: this.lastCueT,
      masterGain: this.master.gain.value,
    };
  }

  dispose() {
    this.stopAll();
    void this.ctx.close();
  }
}

export function register(): void {
  let eng: AudioEngine | null = null;
  registerSystem({
    id: 'audio',
    order: 200,
    init(ctx) {
      const e = new AudioEngine();
      eng = e;
      let soundMap: SoundMap | null = null;
      const refresh = () => e.setCues(ctx.round, soundMap);
      invoke('assets:getSoundMap')
        .then((m) => {
          soundMap = m;
          refresh();
          markReady('audio');
        })
        .catch((err) => {
          console.warn('[audio] no sound map', err);
          markReady('audio');
        });
      const offs = [
        ctx.on('round', refresh),
        ctx.on('seek', ({ t }) => e.seekTo(t)),
        registerTestHook('audio', () => e.stats()),
      ];
      return () => {
        for (const o of offs) o();
        e.dispose();
        eng = null;
        markReady('audio', false);
      };
    },
    update(ctx) {
      eng?.update(ctx);
    },
  });
}
