/**
 * Audio feature (unit 29): registers the `audio` engine system. The WebAudio engine (engine.ts) plays
 * `buildSoundCues(round, soundMap)` against `playbackClock` with a 200 ms lookahead (every frame + a
 * 25 ms timer), media from r6snd:// (vorbis → .ogg, pcm/plug → .wav) through an LRU buffer cache, a
 * PannerNode per spatial voice with the listener on the active camera (`ctx.listenerPose()` every
 * frame, replay frame Z up), distance attenuation, floor + BVH-ray occlusion, per-bus/global voice
 * caps with priority stealing, and seek / pause / scrub rules. Stats: `__r6test.call('audio')`.
 */
import type { SoundMap } from '@r6/shared';
import { invoke } from '../../bridge';
import { type AudioGraphStats, markReady, registerTestHook } from '../../test/r6test';
import type { EngineContext } from '../engine/context';
import { profileMark } from '../engine/EngineProfile';
import { registerSystem } from '../engine/registry';
import { playbackClock, usePlayback } from '../playback/store';
import { AudioEngine, type AudioFrame } from './engine';
import { TICK_MS } from './policy';

export { mediaUrl } from './media';

function frameFrom(ctx: EngineContext, frame: AudioFrame | null): AudioFrame {
  const pb = usePlayback.getState();
  const f: AudioFrame = frame ?? {
    time: 0,
    playing: false,
    speed: 1,
    audio: ctx.settings.audio,
    snapshot: null,
    cameraMode: ctx.cameraMode,
    followed: 0,
  };
  f.time = playbackClock.getTime();
  f.playing = pb.playing && !!ctx.round;
  f.speed = pb.speed;
  f.audio = ctx.settings.audio;
  f.snapshot = ctx.snapshot;
  f.cameraMode = ctx.cameraMode;
  f.followed = ctx.followed;
  f.floors = ctx.map?.manifest.floors;
  return f;
}

function unavailableStats(): AudioGraphStats {
  return {
    contextState: 'unavailable',
    voicesActive: 0,
    voicesStarted: 0,
    buffersLoaded: 0,
    cuesScheduled: 0,
    masterGain: 0,
  };
}

export function register(): void {
  let eng: AudioEngine | null = null;
  let frame: AudioFrame | null = null;
  /** Unit 99: the 25 ms scheduler timer stops while the engine is kept without a viewport. */
  let timerCtl: { stop(): void; start(): void } | null = null;
  registerSystem({
    id: 'audio',
    order: 200,
    suspend() {
      timerCtl?.stop();
    },
    resume() {
      timerCtl?.start();
    },
    init(ctx) {
      if (typeof AudioContext === 'undefined') {
        // no WebAudio (tests / headless): keep the hook so callers see a defined state
        const off = registerTestHook('audio', unavailableStats);
        markReady('audio');
        return () => {
          off();
          markReady('audio', false);
        };
      }
      const e = new AudioEngine();
      eng = e;
      frame = null;
      let alive = true;
      const raycast: AudioFrame['raycast'] = (o, d, m) => ctx.raycast(o, d, m);
      let fetchSeq = 0;
      const fetchSoundMap = () => {
        const seq = ++fetchSeq;
        invoke('assets:getSoundMap')
          .then((m: SoundMap | null) => {
            if (!alive || seq !== fetchSeq) return;
            e.setSoundMap(m);
            markReady('audio');
          })
          .catch((err: unknown) => {
            console.warn('[audio] no sound map', err instanceof Error ? err.message : err);
            if (alive && seq === fetchSeq) markReady('audio');
          });
      };
      fetchSoundMap();
      e.setRound(ctx.round);
      const tick = () => {
        frame = frameFrom(ctx, frame);
        e.pump(frame);
      };
      let timer: ReturnType<typeof setInterval> | undefined = setInterval(tick, TICK_MS);
      timerCtl = {
        stop() {
          if (timer !== undefined) clearInterval(timer);
          timer = undefined;
          // nothing plays without a round (the null round came first): stop what still sounds and let the
          // context sleep now (playing resumes it)
          e.pump(frameFrom(ctx, frame));
          if (e.ctx.state === 'running') e.ctx.suspend().catch(() => undefined);
        },
        start() {
          timer ??= setInterval(tick, TICK_MS);
          // each open fetches the sound map again, as a new engine did (setup finished, index rebuilt)
          fetchSoundMap();
        },
      };
      const unlock = () => e.unlock();
      window.addEventListener('pointerdown', unlock, { capture: true, passive: true });
      window.addEventListener('keydown', unlock, { capture: true, passive: true });
      const offs = [
        ctx.on('round', (r) => e.setRound(r)),
        ctx.on('seek', ({ t }) => e.seek(t)),
        // after the camera controller ran: the listener is this frame's camera
        ctx.on('frame', () => {
          profileMark('audio');
          frame = frameFrom(ctx, frame);
          frame.listener = ctx.listenerPose();
          frame.raycast = ctx.settings.audio.occlusion ? raycast : undefined;
          e.updateSpatial(frame);
          profileMark('frame-event');
        }),
        registerTestHook('audio', () => e.stats()),
      ];
      return () => {
        alive = false;
        clearInterval(timer);
        timerCtl = null;
        window.removeEventListener('pointerdown', unlock, { capture: true });
        window.removeEventListener('keydown', unlock, { capture: true });
        for (const o of offs) o();
        e.dispose();
        eng = null;
        frame = null;
        markReady('audio', false);
      };
    },
    update(ctx) {
      if (!eng) return;
      frame = frameFrom(ctx, frame);
      eng.pump(frame);
    },
  });
}
