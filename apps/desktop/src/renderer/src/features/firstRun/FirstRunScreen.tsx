/**
 * First-run setup: 01 detect the install → 02 find Oodle → 03 extract (index, then ui + sound, with
 * live `assets:progress`) → 04 ready → library. Every step can be skipped; assets are also extracted on
 * demand later. Completion is remembered in `settings.ui.firstRunCompleted`.
 */
import { clsx } from 'clsx';
import { type ReactNode, useEffect, useState } from 'react';
import { invoke } from '../../bridge';
import { useSettings } from '../../data';
import { navigate } from '../../screens';
import { installDetails, useInstall } from '../../shell/install';
import { markReady } from '../../test/r6test';
import { loadGameFonts } from '../../theme';
import { Badge, Button, Heading, Kbd, PathPicker, Spinner } from '../../ui';
import { AnimatePresence, motion } from '../../ui/motion';
import { autoQualityNote } from '../settings/autoQuality';
import { QUALITY_LABEL } from '../settings/hardwareTier';
import { CLEARED, pathOrUnset } from '../settings/model';
import { isActive, runSetupJobs, SETUP_JOBS, useJobs } from './jobs';
import { JobRow, OodlePicker } from './parts';

export type FirstRunStep = 'install' | 'oodle' | 'extract' | 'ready';
export const FIRST_RUN_STEPS: readonly { id: FirstRunStep; label: string }[] = [
  { id: 'install', label: 'Game install' },
  { id: 'oodle', label: 'Oodle' },
  { id: 'extract', label: 'Extract assets' },
  { id: 'ready', label: 'Ready' },
];

function StepRail({ step, done }: { step: FirstRunStep; done: Record<FirstRunStep, boolean> }) {
  const idx = FIRST_RUN_STEPS.findIndex((s) => s.id === step);
  return (
    <ol className="flex flex-col gap-1" data-testid="firstrun-steps">
      {FIRST_RUN_STEPS.map((s, i) => {
        const active = s.id === step;
        return (
          <li
            key={s.id}
            data-testid={`firstrun-step-${s.id}`}
            data-active={active ? 'true' : undefined}
            className={clsx(
              'relative flex h-14 items-center gap-4 pl-5 pr-4 transition-colors duration-150 ease-ui',
              active ? 'bg-white/[0.07] text-white' : i < idx ? 'text-muted' : 'text-slate',
            )}
          >
            <span
              className={clsx('absolute inset-y-0 left-0 w-1', active ? 'bg-accent' : 'bg-transparent')}
            />
            <span
              className={clsx(
                'flex h-7 w-9 items-center justify-center font-mono text-xs font-medium',
                active ? 'bg-accent text-white' : done[s.id] ? 'bg-ok/20 text-ok' : 'bg-info text-muted',
              )}
            >
              {done[s.id] && !active ? '✓' : String(i + 1).padStart(2, '0')}
            </span>
            <span className="font-display text-xl font-semibold uppercase tracking-[0.05em]">{s.label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function StepBody({ title, lead, children }: { title: string; lead: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex flex-col gap-5">
      <div>
        <h2 className="font-display text-4xl font-bold uppercase leading-none tracking-[0.02em]">{title}</h2>
        <p className="mt-3 max-w-[640px] text-sm leading-relaxed text-muted">{lead}</p>
      </div>
      {children}
    </div>
  );
}

export function FirstRunScreen() {
  const { settings, loaded, update } = useSettings();
  const { jobs, status } = useJobs();
  const [step, setStep] = useState<FirstRunStep>('install');
  const { info: install, detecting, redetect } = useInstall();
  const details = installDetails(install);
  const [running, setRunning] = useState(false);

  const ready = loaded && !detecting;
  useEffect(() => {
    markReady('firstRun', ready);
    return () => markReady('firstRun', false);
  }, [ready]);

  const extracting = running || SETUP_JOBS.some((k) => isActive(jobs[k].state));
  const allDone = SETUP_JOBS.every((k) => jobs[k].state === 'done');
  const done: Record<FirstRunStep, boolean> = {
    install: !!install?.exists,
    oodle: !!status?.oodle.found,
    extract: allDone,
    ready: false,
  };

  // Fonts become available once the ui job is done: register them right away.
  const uiDone = jobs.ui.state === 'done';
  useEffect(() => {
    if (!uiDone) return;
    invoke('assets:getManifest').then(
      (m) => void loadGameFonts(m),
      () => undefined,
    );
  }, [uiDone]);

  const extract = async () => {
    setRunning(true);
    try {
      await runSetupJobs();
    } finally {
      setRunning(false);
    }
  };

  const finish = async () => {
    try {
      await update({ ui: { firstRunCompleted: true } });
    } finally {
      navigate('library');
    }
  };

  // unit 107: the graphics preset the hardware detection chose for this PC (one-time note)
  const gfx = autoQualityNote(settings);

  const idx = FIRST_RUN_STEPS.findIndex((s) => s.id === step);
  const next = () => setStep(FIRST_RUN_STEPS[Math.min(FIRST_RUN_STEPS.length - 1, idx + 1)].id);
  const back = () => setStep(FIRST_RUN_STEPS[Math.max(0, idx - 1)].id);

  return (
    <div
      className="flex h-full min-h-0 flex-col"
      data-testid="first-run"
      data-ready={ready ? 'true' : undefined}
      data-step={step}
    >
      <div className="flex min-h-0 flex-1 gap-12 px-14 pt-10">
        <div className="flex w-[340px] shrink-0 flex-col">
          <div className="mb-2 font-mono text-xs uppercase tracking-[0.2em] text-slate">First-time setup</div>
          <Heading level={1} className="mb-8">
            Welcome
          </Heading>
          <StepRail step={step} done={done} />
          <p className="mt-auto pb-6 text-xs leading-relaxed text-slate">
            Assets are extracted from your own installation into a local cache and never leave this PC. The
            game folder is only read.
          </p>
        </div>
        <div className="relative min-w-0 flex-1 overflow-y-auto border border-border bg-surface px-10 py-8">
          <div className="absolute inset-x-0 top-0 h-1 bg-accent" aria-hidden />
          <AnimatePresence mode="wait" initial={false}>
            <motion.div
              key={step}
              initial={{ opacity: 0, x: 16 }}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -16 }}
              transition={{ duration: 0.18, ease: [0.4, 0, 1, 1] }}
              data-testid={`firstrun-body-${step}`}
            >
              {step === 'install' && (
                <StepBody
                  title="Game installation"
                  lead="The viewer reuses the game's own maps, operators, fonts, videos and sounds so replays look and sound like the in-game Match Replay."
                >
                  <div
                    className="flex items-center gap-4 border border-border bg-black/30 px-5 py-4"
                    data-testid="install-result"
                  >
                    {detecting ? (
                      <>
                        <Spinner />{' '}
                        <span className="text-sm text-muted">Looking for Rainbow Six Siege X…</span>
                      </>
                    ) : install?.exists ? (
                      <>
                        <Badge tone="ok">Found</Badge>
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-mono text-sm" title={install.gameDir}>
                            {install.gameDir}
                          </div>
                          <div className="mt-1 font-mono text-[11px] uppercase text-slate">
                            {details.replayCount !== undefined
                              ? `${details.replayCount} match replay${details.replayCount === 1 ? '' : 's'}`
                              : install.replayDir
                                ? 'Match replays found'
                                : 'No MatchReplay folder yet'}
                            {install.defaultFov ? ` · game FOV ${Math.round(install.defaultFov)}°` : ''}
                          </div>
                        </div>
                        {(details.version || details.buildId !== undefined) && (
                          <div className="shrink-0 text-right" data-testid="install-version">
                            {details.version && (
                              <div className="font-display text-xl font-semibold uppercase leading-none">
                                {details.version}
                              </div>
                            )}
                            {details.buildId !== undefined && (
                              <div className="mt-1 font-mono text-[11px] uppercase text-slate">
                                Build {details.buildId}
                              </div>
                            )}
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <Badge tone="accent">Not found</Badge>
                        <span className="text-sm text-muted">
                          Choose the folder that contains datapc64.forge.
                        </span>
                      </>
                    )}
                  </div>
                  <PathPicker
                    value={pathOrUnset(settings.core.gameDir)}
                    placeholder="Choose the game folder manually…"
                    title="Select the Rainbow Six Siege folder"
                    allowClear
                    onChange={(p) => void update({ core: { gameDir: p ?? CLEARED } }).then(redetect)}
                    testId="firstrun-game-dir"
                  />
                  {install?.defaultFov !== undefined &&
                    Math.round(install.defaultFov) !== settings.camera.fovDeg && (
                      <div className="flex items-center gap-3">
                        <Button
                          size="sm"
                          onClick={() =>
                            void update({ camera: { fovDeg: Math.round(install.defaultFov ?? 60) } })
                          }
                        >
                          Use my game FOV ({Math.round(install.defaultFov)}°)
                        </Button>
                      </div>
                    )}
                </StepBody>
              )}
              {step === 'oodle' && (
                <StepBody
                  title="Oodle decompressor"
                  lead="Siege's forge archives are compressed with Oodle. The viewer loads an oo2core DLL that is already on this PC — many games ship one. It is never bundled with the viewer."
                >
                  <OodlePicker testId="firstrun-oodle" />
                </StepBody>
              )}
              {step === 'extract' && (
                <StepBody
                  title="Extract assets"
                  lead="Index the game files, then extract interface art, fonts and the sound index. Map scenes and character models are built later, the first time a round needs them."
                >
                  <div className="border-t border-white/[0.06]" data-testid="firstrun-jobs">
                    {SETUP_JOBS.map((k) => (
                      <JobRow key={k} kind={k} compact allowRun={!extracting} />
                    ))}
                  </div>
                  <div className="flex items-center gap-3">
                    <Button
                      variant="primary"
                      onClick={() => void extract()}
                      disabled={extracting || allDone}
                      data-testid="firstrun-extract"
                    >
                      {extracting ? <Spinner size={14} /> : null}
                      {allDone ? 'Extracted' : extracting ? 'Extracting…' : 'Start extraction'}
                    </Button>
                    {!status?.oodle.found && (
                      <span className="text-xs text-yellow">
                        No Oodle DLL yet — extraction will fail until one is set.
                      </span>
                    )}
                  </div>
                </StepBody>
              )}
              {step === 'ready' && (
                <StepBody
                  title="Ready"
                  lead="Open a match from your replays, pick a round and watch it in first person on the real 3D map, with the game's sounds."
                >
                  <ul className="flex flex-col gap-2 text-sm" data-testid="firstrun-summary">
                    <li className="flex items-center gap-3">
                      <Badge tone={done.install ? 'ok' : 'accent'}>{done.install ? 'OK' : 'Missing'}</Badge>{' '}
                      Game installation
                    </li>
                    <li className="flex items-center gap-3">
                      <Badge tone={done.oodle ? 'ok' : 'accent'}>{done.oodle ? 'OK' : 'Missing'}</Badge> Oodle
                      DLL
                    </li>
                    <li className="flex items-center gap-3">
                      <Badge tone={allDone ? 'ok' : 'warn'}>{allDone ? 'OK' : 'Later'}</Badge> Interface art,
                      fonts &amp; sound index
                    </li>
                    {gfx?.kind === 'chosen' && (
                      <li className="flex items-center gap-3" data-testid="firstrun-graphics">
                        <Badge tone="ok">{QUALITY_LABEL[gfx.quality]}</Badge>
                        <span>
                          Graphics chosen for this PC
                          {gfx.reasons.length ? ` (${gfx.reasons.join(', ')})` : ''}. Change any time in
                          Settings › Graphics.
                        </span>
                      </li>
                    )}
                  </ul>
                  <div className="flex items-center gap-4 text-xs text-slate">
                    <Kbd>Space</Kbd> play / pause <Kbd>C</Kbd> first person / overhead <Kbd>F</Kbd> free cam
                  </div>
                </StepBody>
              )}
            </motion.div>
          </AnimatePresence>
        </div>
      </div>
      <footer className="mt-6 flex h-16 shrink-0 items-center gap-3 border-t border-border bg-bg/80 px-14">
        <Button variant="ghost" sound="back" onClick={() => void finish()} data-testid="firstrun-skip">
          Skip setup
        </Button>
        <div className="ml-auto flex gap-3">
          {idx > 0 && (
            <Button sound="back" onClick={back} data-testid="firstrun-back">
              Back
            </Button>
          )}
          {step === 'ready' ? (
            <Button variant="primary" size="lg" onClick={() => void finish()} data-testid="firstrun-finish">
              Open replays
            </Button>
          ) : (
            <Button variant="primary" size="lg" onClick={next} data-testid="firstrun-next">
              {step === 'extract' && !allDone && !extracting ? 'Skip for now' : 'Continue'}
            </Button>
          )}
        </div>
      </footer>
    </div>
  );
}
