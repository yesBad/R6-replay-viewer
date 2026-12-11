/**
 * Audio feature (unit 29): registers the `audio` engine system. The WebAudio engine (engine.ts) plays
 * `buildSoundCues(round, soundMap)` against `playbackClock` with a 200 ms lookahead (every frame + a
 * 25 ms timer), media from r6snd:// (vorbis → .ogg, pcm/plug → .wav) through an LRU buffer cache, a
 * PannerNode per spatial voice with the listener on the active camera (`ctx.listenerPose()` every
 * frame, replay frame Z up), distance attenuation, floor + BVH-ray occlusion, per-bus/global voice
 * caps with priority stealing, and seek / pause / scrub rules. Stats: `__r6test.call('audio')`.
 *
 * Unit 95: while paused the window at the playhead is decoded (warm); the loading screen's sound stage
 * waits for it through `audio/warm.ts` (and holds the AudioContext running). The playback store's
 * `scrubbing` flag drives the drag rules (`AudioEngine.setScrubbing`).
 */
import type { SoundMap } from '@r6/shared';
import { invoke } from '../../bridge';
import { type AudioGraphStats, markReady, registerTestHook } from '../../test/r6test';
import { recordFallback } from '../diagnostics/fallbacks';
import type { EngineContext } from '../engine/context';
import { profileMark } from '../engine/EngineProfile';
import { afterNextFrame, roundWork } from '../engine/EngineRoundCost';
import { registerSystem } from '../engine/registry';
import { playbackClock, usePlayback } from '../playback/store';
import { AudioEngine, type AudioFrame } from './engine';
import { decodedBudgetBytes, SOUND_MAP_WAIT_MS, TICK_MS, WARM_CAP_MS } from './policy';
import { type AudioWarmSignal, audioHold, resetAudioWarm, setAudioWarm } from './warm';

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
  // unit 148: the device the camera looks through (a drone's cockpit layers)
  const view = ctx.view;
  f.viewDevice = ctx.cameraMode === 'device' && view?.mode === 'device' ? view.viewing : undefined;
  f.floors = ctx.map?.manifest.floors;
  f.hold = audioHold();
  return f;
}

/** Device memory in GB (Chromium: 0.25 … 8), undefined when not exposed. */
function deviceMemoryGb(): number | undefined {
  const n =
    typeof navigator !== 'undefined' ? (navigator as { deviceMemory?: number }).deviceMemory : undefined;
  return typeof n === 'number' ? n : undefined;
}

/**
 * Publishes the warm signal for the loading screen (unit 95): the sound map first (gate for at most
 * SOUND_MAP_WAIT_MS of each round; a sound bank build never gates), then the engine's warm window (gate
 * for at most WARM_CAP_MS per round, counted from its first window). Playing = nothing to wait for (cues
 * are live).
 */
class WarmPublisher {
  map: 'pending' | 'none' | 'ok' = 'pending';
  /** The sound map outlasted SOUND_MAP_WAIT_MS this round: no warm gate until the next round. */
  private mapLate = false;
  private round: unknown = null;
  private since: number;
  /** When this round's first warm window was seen (the WARM_CAP_MS budget). */
  private capFrom: number | undefined;

  constructor(initAt: number) {
    this.since = initAt;
  }

  publish(e: AudioEngine | null, round: unknown, playing: boolean, perf: number): void {
    if (round !== this.round) {
      this.round = round;
      this.since = perf;
      this.mapLate = false;
      this.capFrom = undefined;
    }
    const base = { round, t: 0, done: 0, total: 0 };
    let s: AudioWarmSignal;
    if (!e) s = { ...base, state: 'off', gate: false, note: 'No audio output' };
    else if (this.map === 'pending') {
      this.mapLate ||= perf - this.since >= SOUND_MAP_WAIT_MS;
      s = this.mapLate
        ? { ...base, state: 'off', gate: false, note: 'Sound map still loading' }
        : { ...base, state: 'map', gate: true };
    } else if (this.map === 'none') s = { ...base, state: 'off', gate: false, note: 'Sound unavailable' };
    else {
      const w = e.warmStatus();
      if (!w) s = { ...base, state: 'off', gate: false, note: 'No sounds in this round' };
      else {
        const gate = !this.mapLate;
        this.capFrom ??= perf;
        const t = Number.isFinite(w.t) ? w.t : 0;
        const counts = { round, t, done: w.done, total: w.total };
        if (w.complete) {
          const ms = Math.round((w.doneAt ?? perf) - w.startedAt);
          s = { ...counts, state: 'done', gate, ms };
        } else if (playing) s = { ...counts, state: 'done', gate };
        else if (perf - this.capFrom >= WARM_CAP_MS)
          s = { ...counts, state: 'done', gate, note: `Continuing (${w.done} / ${w.total} decoded)` };
        else s = { ...counts, state: 'warming', gate };
      }
    }
    setAudioWarm(s);
  }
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
  let warm: WarmPublisher | null = null;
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
        const pub = new WarmPublisher(performance.now());
        pub.publish(null, ctx.round, false, performance.now());
        const offRound = ctx.on('round', (r) => pub.publish(null, r, false, performance.now()));
        return () => {
          off();
          offRound();
          resetAudioWarm();
          markReady('audio', false);
        };
      }
      const e = new AudioEngine({
        budgetBytes: decodedBudgetBytes(deviceMemoryGb()),
        // unit 111: a new round's cues are built after the round change's frame
        roundSchedule: (build) =>
          afterNextFrame(() => {
            const t0 = performance.now();
            build();
            roundWork('audio:cues', performance.now() - t0);
          }),
      });
      eng = e;
      frame = null;
      let alive = true;
      const pub = new WarmPublisher(performance.now());
      warm = pub;
      const raycast: AudioFrame['raycast'] = (o, d, m) => ctx.raycast(o, d, m);
      let fetchSeq = 0;
      const fetchSoundMap = () => {
        const seq = ++fetchSeq;
        invoke('assets:getSoundMap')
          .then((m: SoundMap | null) => {
            if (!alive || seq !== fetchSeq) return;
            pub.map = m ? 'ok' : 'none';
            e.setSoundMap(m);
            markReady('audio');
          })
          .catch((err: unknown) => {
            console.warn('[audio] no sound map', err instanceof Error ? err.message : err);
            recordFallback('sound', 'sound map', 'no game sound', err); // unit 124
            if (!alive || seq !== fetchSeq) return;
            pub.map = 'none';
            markReady('audio');
          });
      };
      fetchSoundMap();
      e.setRound(ctx.round);
      const tick = () => {
        frame = frameFrom(ctx, frame);
        e.pump(frame);
        // the loading screen only needs the signal while paused (or held)
        if (!frame.playing || frame.hold) pub.publish(e, ctx.round, frame.playing, performance.now());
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
      // the timeline drag (playback store), unit 95: quiet while dragging, clean resume on release; play /
      // pause are acted on at once (not on the next 25 ms tick: the first cues after a play are due now)
      let scrubbing = usePlayback.getState().scrubbing;
      let playing = usePlayback.getState().playing;
      if (scrubbing) e.setScrubbing(true);
      const offScrub = usePlayback.subscribe((s) => {
        if (s.scrubbing !== scrubbing) {
          scrubbing = s.scrubbing;
          e.setScrubbing(scrubbing);
        }
        if (s.playing !== playing) {
          playing = s.playing;
          tick();
        }
      });
      const offs = [
        offScrub,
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
        warm = null;
        resetAudioWarm();
        markReady('audio', false);
      };
    },
    update(ctx) {
      if (!eng) return;
      frame = frameFrom(ctx, frame);
      eng.pump(frame);
      if (warm && (!frame.playing || frame.hold))
        warm.publish(eng, ctx.round, frame.playing, performance.now());
    },
  });
}
