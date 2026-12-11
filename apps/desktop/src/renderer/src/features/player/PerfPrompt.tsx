/**
 * The one-time "Enable Target 60 fps?" banner (unit 102; when: ./perfPromptRule.ts). Enable turns Settings ›
 * Graphics › Target 60 fps on; Don't ask again stores the answer (`render.targetFpsPrompt`); Not now hides it for
 * this session.
 *
 * While it may still show, it samples `engine.perf()` every 500 ms (and keeps the engine measuring frames);
 * once answered it does nothing.
 * Test hook: `__r6test.call('perfPrompt', { tuning?, reset? })` → { eligible, shown, state, tuning }.
 */
import { useEffect, useRef, useState } from 'react';
import { updateSettings, useSettings } from '../../data';
import { registerTestHook } from '../../test/r6test';
import { Button } from '../../ui';
import { getEngine } from '../engine';
import { watchPerf } from '../engine/AdaptiveQuality';
import { onSeek, usePlayback } from '../playback/store';
import { noFocus } from './noFocus';
import {
  initialPromptState,
  PROMPT_TUNING,
  type PromptState,
  type PromptTuning,
  promptActive,
  stepPrompt,
} from './perfPromptRule';

/** The live tuning (e2e shortens it through the test hook). */
const promptTuning: PromptTuning = { ...PROMPT_TUNING };
/** "Not now": for the rest of this session. */
let putOff = false;
let lastState: PromptState = initialPromptState();

export function PerfPrompt({ loading }: { loading: boolean }) {
  const { settings } = useSettings();
  const r = settings.render;
  const [later, setLater] = useState(putOff);
  const [shown, setShown] = useState<number | null>(null);
  const eligible = !r.dynamicResolution && !r.targetFpsPrompt && !later;
  const loadingRef = useRef(loading);
  const quietSince = useRef(0);
  loadingRef.current = loading;

  // the loading screen coming or going disturbs the measurement
  // biome-ignore lint/correctness/useExhaustiveDependencies: `loading` is the trigger
  useEffect(() => {
    quietSince.current = performance.now();
  }, [loading]);

  useEffect(() => {
    if (!eligible || shown !== null) return;
    const unwatch = watchPerf();
    let st = initialPromptState();
    let last = performance.now();
    const disturb = () => {
      quietSince.current = performance.now();
    };
    disturb();
    const offSeek = onSeek(disturb);
    const offPb = usePlayback.subscribe((s, p) => {
      if (
        s.scrubbing !== p.scrubbing ||
        s.round !== p.round ||
        s.cameraMode !== p.cameraMode ||
        s.followed !== p.followed ||
        s.playing !== p.playing
      )
        disturb();
    });
    window.addEventListener('focus', disturb);
    document.addEventListener('visibilitychange', disturb);
    const id = setInterval(() => {
      const t = promptTuning;
      const now = performance.now();
      const dt = now - last;
      last = now;
      const pb = usePlayback.getState();
      const p = getEngine()?.perf() ?? null;
      const active = promptActive(
        {
          perf: !!p,
          playing: pb.playing,
          scrubbing: pb.scrubbing,
          ended: pb.ended,
          loading: loadingRef.current,
          visible: document.visibilityState === 'visible',
          focused: document.hasFocus(),
          sinceQuiet: now - quietSince.current,
        },
        t,
      );
      st = stepPrompt(
        st,
        {
          dt,
          eligible: true,
          active,
          fps: p?.fps ?? 0,
          frames: p?.frames ?? 0,
          cpuMs: p?.cpuP50 ?? 0,
          gpuMs: p?.gpuP50 ?? null,
          displayHz: p?.displayHz ?? null,
        },
        t,
      );
      lastState = st;
      if (st.show) setShown(Math.max(1, Math.round(st.fps)));
    }, promptTuning.periodMs);
    return () => {
      clearInterval(id);
      offSeek();
      offPb();
      window.removeEventListener('focus', disturb);
      document.removeEventListener('visibilitychange', disturb);
      unwatch();
    };
  }, [eligible, shown]);

  useEffect(
    () =>
      registerTestHook('perfPrompt', ((o?: { tuning?: Partial<PromptTuning>; reset?: boolean }) => {
        if (o?.reset) {
          Object.assign(promptTuning, PROMPT_TUNING);
          putOff = false;
          setLater(false);
          setShown(null);
        }
        if (o?.tuning) Object.assign(promptTuning, o.tuning);
        return { eligible, shown, state: lastState, tuning: { ...promptTuning } };
      }) as unknown as () => unknown),
    [eligible, shown],
  );

  if (!eligible || shown === null) return null;
  const enable = () =>
    void updateSettings({ render: { dynamicResolution: true, targetFpsPrompt: 'enabled' } });
  const notNow = () => {
    putOff = true;
    setLater(true);
  };
  const never = () => void updateSettings({ render: { targetFpsPrompt: 'never' } });
  return (
    <div
      role="dialog"
      aria-label="Target 60 fps"
      className="pointer-events-auto absolute right-4 top-[38%] z-20 w-[min(380px,calc(100%-32px))] border border-border border-l-4 border-l-accent bg-bg/90 p-4 shadow-lg backdrop-blur-[2px]"
      data-testid="perf-prompt"
      data-fps={shown}
    >
      <p className="font-display text-lg font-bold uppercase leading-tight tracking-wider text-white">
        Playback is running at {shown} fps. Enable Target 60 fps?
      </p>
      <p className="mt-1.5 font-body text-sm text-muted">
        It lowers the 3D resolution and effects while this computer can't keep up, and restores them when it
        can. You can change it later in Settings › Graphics.
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button variant="primary" size="sm" onClick={enable} data-testid="perf-prompt-enable" {...noFocus}>
          Enable
        </Button>
        <Button size="sm" onClick={notNow} data-testid="perf-prompt-later" {...noFocus}>
          Not now
        </Button>
        <Button variant="ghost" size="sm" onClick={never} data-testid="perf-prompt-never" {...noFocus}>
          Don't ask again
        </Button>
      </div>
    </div>
  );
}
