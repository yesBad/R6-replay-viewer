/**
 * Loading screen (unit 32): full-screen Siege X style overlay shown from the moment a round is opened
 * until its scene is ready (useLoading, session.ts). Map art backdrop, map / round / teams, a determinate
 * overall bar, the per-stage list (state, %, elapsed) and the current phase. Covers the viewport, HUD,
 * controls and minimap while the engine loads underneath; fades out when ready (instant under
 * settings.ui.reducedMotion). Failures stay on screen with the message and a way back.
 *
 * Unit 96: the time left ("about 12 s left", eta.ts) next to the overall %, and per running stage. Every
 * moving part is a transform / opacity animation (bar fills are scaled, not resized; a light sweep crosses
 * the bars; spinners rotate), which the compositor runs on its own thread: the screen keeps moving while
 * the main thread is blocked (synchronous shader program linking, a long frame of the map load).
 */
import type { MatchDetail, RoundData, RoundRef } from '@r6/shared';
import { clsx } from 'clsx';
import { type ReactNode, useEffect, useState } from 'react';
import { invoke } from '../../bridge';
import { chooseCurrentLayout, useSettings } from '../../data';
import { Button, DateChip, Kbd, Spinner } from '../../ui';
import { openBuildsPanel, requestDepotLogin } from '../builds';
import { depotInvoke } from '../builds/transport';
import { noteDiagnosticsRound } from '../diagnostics/client';
import { FallbackBadge } from '../diagnostics/FallbackBadge';
import { diagnosticsRequest } from '../diagnostics/request';
import { teamVar } from '../hud/team';
import { MapArt } from '../library/MapArt';
import { formatEta, formatEtaShort } from './eta';
import { type LoadInfo, loadInfo } from './info';
import { diagnosticsQuery, type OlderLayoutFailure, olderLayoutFailure, replayBuildHint } from './mapFailure';
import { dismissLoading, holdLoading, type StageView, useLoading } from './session';

export const FADE_MS = 350;
/** One pass of the light sweep across a running bar (compositor animation). */
export const SWEEP_MS = 1600;

const KEYFRAMES = [
  '@keyframes sx-loading-drift { from { transform: scale(1.02); } to { transform: scale(1.1) translate3d(-1%, -1%, 0); } }',
  '@keyframes sx-loading-sweep { from { transform: translate3d(-100%, 0, 0); } to { transform: translate3d(400%, 0, 0); } }',
].join('\n');

/**
 * A bar fill as a scaled full-width strip (a transform: its transition runs on the compositor), with a light
 * sweep crossing the track while `alive` (also a transform animation).
 */
function BarFill({
  value,
  className,
  alive,
  reduced,
  sweepClassName = 'bg-[linear-gradient(90deg,transparent,rgb(255_255_255/0.35),transparent)]',
}: {
  value: number;
  className: string;
  alive: boolean;
  reduced: boolean;
  sweepClassName?: string;
}) {
  const v = Math.max(0, Math.min(1, value));
  return (
    <>
      <div
        className={clsx(
          'absolute inset-0 origin-left',
          className,
          !reduced && 'transition-transform duration-300 ease-out',
        )}
        style={{ transform: `scaleX(${v})` }}
        data-testid="bar-fill"
      />
      {alive && !reduced && (
        <div
          aria-hidden
          className={clsx('pointer-events-none absolute inset-y-0 left-0 w-1/4', sweepClassName)}
          style={{ animation: `sx-loading-sweep ${SWEEP_MS}ms linear infinite`, willChange: 'transform' }}
          data-testid="bar-sweep"
        />
      )}
    </>
  );
}

export interface LoadingOverlayProps {
  /** Round key of the player's current request (`roundKey(ref)`). */
  roundKey: string;
  roundRef: RoundRef | { mock: number };
  /** The round once loaded (undefined while loading or for a stale previous round). */
  round?: RoundData;
  match?: MatchDetail | null;
  onBack(): void;
  onRetry?(): void;
}

/** "0.4 s", "12.3 s", "1:02". */
export function formatElapsed(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '';
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} s`;
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
}

function useNow(active: boolean, ms = 200): number {
  const [now, setNow] = useState(() => performance.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(performance.now()), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return now;
}

function StageIcon({ state }: { state: StageView['state'] }) {
  if (state === 'running') return <Spinner size={12} className="border-[1.5px]" />;
  return (
    <span
      aria-hidden
      className={clsx(
        'inline-flex h-3 w-3 shrink-0 items-center justify-center',
        state === 'pending' && 'border border-white/30',
        state === 'done' && 'bg-white',
        state === 'failed' && 'bg-accent',
        state === 'skipped' && 'border border-white/30 bg-white/10',
      )}
    >
      {state === 'done' && (
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" aria-hidden>
          <path d="M2 6.2 4.8 9 10 3.4" fill="none" stroke="#0c0f16" strokeWidth="2" />
        </svg>
      )}
      {state === 'failed' && (
        <svg viewBox="0 0 12 12" className="h-2.5 w-2.5" aria-hidden>
          <path d="M3 3l6 6M9 3 3 9" fill="none" stroke="#fff" strokeWidth="2" />
        </svg>
      )}
    </span>
  );
}

function StageRow({ s, now, reduced }: { s: StageView; now: number; reduced: boolean }) {
  const running = s.state === 'running';
  const pct = s.progress !== undefined ? Math.floor(Math.min(1, Math.max(0, s.progress)) * 100) : undefined;
  const elapsed = s.startedAt !== undefined ? (s.endedAt ?? now) - s.startedAt : undefined;
  const text = s.error ?? (running ? s.detail : s.note) ?? (s.state === 'pending' ? 'Waiting' : '');
  return (
    <li
      className={clsx('relative px-4 py-2.5', s.state === 'pending' && 'opacity-50')}
      data-testid={`loading-stage-${s.id}`}
      data-state={s.state}
    >
      <div className="flex items-center gap-3">
        <StageIcon state={s.state} />
        <span className="font-display text-base font-semibold uppercase tracking-[0.06em] text-white">
          {s.label}
        </span>
        {s.background && (
          <span className="border border-border px-1 font-mono text-[10px] uppercase tracking-wider text-slate">
            Background
          </span>
        )}
        <span className="ml-auto flex items-baseline gap-3 font-mono text-xs tabular-nums">
          {running && s.etaSeconds !== undefined && (
            <span className="text-slate" data-testid={`loading-stage-eta-${s.id}`}>
              {formatEtaShort(s.etaSeconds)}
            </span>
          )}
          {running && pct !== undefined && <span className="text-white">{pct}%</span>}
          <span className="w-12 text-right text-slate" data-testid={`loading-stage-elapsed-${s.id}`}>
            {formatElapsed(elapsed)}
          </span>
        </span>
      </div>
      {text && (
        <div
          className={clsx(
            'mt-1 truncate pl-6 font-mono text-[11px] uppercase tracking-wider',
            s.error ? 'text-accent' : 'text-muted',
          )}
          title={text}
        >
          {text}
        </div>
      )}
      {running && (
        <div className="relative mt-1.5 ml-6 h-0.5 overflow-hidden bg-white/10">
          {s.progress !== undefined ? (
            <BarFill
              value={s.progress}
              className="bg-white"
              alive
              reduced={reduced}
              sweepClassName="bg-[linear-gradient(90deg,transparent,rgb(255_255_255/0.6),transparent)]"
            />
          ) : (
            <div className="h-full w-full origin-left animate-sx-indeterminate bg-white/70" />
          )}
        </div>
      )}
    </li>
  );
}

function Teams({ info }: { info: LoadInfo }) {
  const side = (t: 0 | 1) =>
    info.attackerTeam === undefined ? undefined : info.attackerTeam === t ? 'ATK' : 'DEF';
  const team = (t: 0 | 1) => (
    <div className={clsx('flex min-w-0 items-center gap-3', t === 1 && 'flex-row-reverse text-right')}>
      <span className="h-10 w-1.5 shrink-0" style={{ background: teamVar(t) }} aria-hidden />
      <div className="min-w-0">
        <div className="truncate font-display text-2xl font-bold uppercase leading-none tracking-[0.04em]">
          {info.teamNames[t]}
        </div>
        {side(t) && (
          <div className="mt-1 font-mono text-[11px] uppercase tracking-widest" style={{ color: teamVar(t) }}>
            {side(t) === 'ATK' ? 'Attack' : 'Defense'}
          </div>
        )}
      </div>
    </div>
  );
  return (
    <div className="flex items-center gap-6" data-testid="loading-teams">
      {team(0)}
      {info.scores && (
        <div
          className="flex items-center gap-3 font-num text-4xl font-bold leading-none"
          data-testid="loading-score"
        >
          <span style={{ color: teamVar(0) }}>{info.scores[0]}</span>
          <span className="text-2xl text-slate">:</span>
          <span style={{ color: teamVar(1) }}>{info.scores[1]}</span>
        </div>
      )}
      {team(1)}
    </div>
  );
}

function Failure({
  title,
  message,
  hint,
  children,
}: {
  title: string;
  message: string;
  /** A second line: what the replay needs and how to get it (unit 108). */
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="relative border border-accent/60 bg-bg/85 p-4" role="alert" data-testid="loading-failure">
      <span className="absolute inset-x-0 bottom-0 h-1 bg-accent" aria-hidden />
      <div className="font-display text-xl font-bold uppercase tracking-[0.06em] text-accent">{title}</div>
      <p className="mt-1 break-words font-mono text-xs text-muted">{message}</p>
      {hint && (
        <p className="mt-2 break-words font-mono text-xs text-white/80" data-testid="loading-failure-hint">
          {hint}
        </p>
      )}
      <div className="mt-3 flex flex-wrap gap-2">{children}</div>
    </div>
  );
}

/**
 * "Copy diagnostics" (unit 108): a redacted report on the game files behind the map, for a support request. Copying
 * holds the screen (no auto-continue) so the user can paste it before watching on.
 */
function CopyDiagnostics({ round, worldId }: { round?: RoundData; worldId?: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const { settings } = useSettings();
  const copy = async () => {
    holdLoading();
    try {
      // unit 124: with the renderer's side (fallbacks, GPU, switches)
      const r = await invoke(
        'assets:diagnostics',
        diagnosticsRequest(settings, { round: diagnosticsQuery(round, worldId), copy: true }),
      );
      // main copies it; otherwise (browser preview, a failed copy) the page's clipboard, or say it failed
      if (r.copied !== true) {
        if (!navigator.clipboard) throw new Error('no clipboard');
        await navigator.clipboard.writeText(r.text);
      }
      setState('copied');
    } catch {
      setState('failed');
    }
  };
  return (
    <Button size="sm" onClick={() => void copy()} data-testid="loading-copy-diagnostics">
      {state === 'copied' ? 'Diagnostics copied' : state === 'failed' ? 'Copy failed' : 'Copy diagnostics'}
    </Button>
  );
}

/**
 * Unit 140: the actions for a round on an older map layout. "Download …" queues the replay build's core and map
 * files (the same requests as `settings.depot.autoDownload`, after a Steam sign-in when none is remembered) and
 * holds the screen; "Show current layout" is the opt-in view of the same map's current World (data/currentLayout.ts).
 */
function OlderLayoutActions({ f, worldId }: { f: OlderLayoutFailure; worldId: string }) {
  const [state, setState] = useState<'idle' | 'busy' | 'queued' | 'failed'>(
    f.downloading ? 'queued' : 'idle',
  );
  const [error, setError] = useState<string>();
  const download = async () => {
    const d = f.download;
    if (!d) return;
    // held from the press on: the Steam QR sign-in can outlast the auto-continue countdown (a cancelled sign-in
    // leaves the screen held; Watch without map still continues)
    holdLoading();
    setState('busy');
    try {
      if (d.login && !(await requestDepotLogin())) {
        setState('idle');
        return;
      }
      for (const r of d.requests) await depotInvoke('depot:download', r);
      setState('queued');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setState('failed');
    }
  };
  return (
    <>
      {state === 'queued' ? (
        <Button variant="primary" size="sm" onClick={openBuildsPanel} data-testid="loading-older-downloads">
          Show downloads
        </Button>
      ) : f.download ? (
        <Button
          variant="primary"
          size="sm"
          disabled={state === 'busy'}
          onClick={() => void download()}
          title={error}
          data-testid="loading-older-download"
        >
          {state === 'failed' ? 'Download failed: retry' : f.download.label}
        </Button>
      ) : null}
      <Button
        size="sm"
        onClick={() => {
          chooseCurrentLayout(worldId);
          dismissLoading();
        }}
        data-testid="loading-older-current"
      >
        {f.currentLayout}
      </Button>
    </>
  );
}

function formatDate(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: '2-digit' });
}

export function LoadingOverlay({ roundKey, roundRef, round, match, onBack, onRetry }: LoadingOverlayProps) {
  const st = useLoading();
  const reduced = useSettings().settings.ui.reducedMotion;
  // until the session for this key exists (first frame after open / switch) the overlay is up
  const active = st.key !== roundKey || st.active;
  const [shown, setShown] = useState(active);
  useEffect(() => {
    if (active) {
      setShown(true);
      return;
    }
    if (reduced) {
      setShown(false);
      return;
    }
    const t = setTimeout(() => setShown(false), FADE_MS);
    return () => clearTimeout(t);
  }, [active, reduced]);
  const now = useNow(active);
  // unit 124: Settings › Diagnostics reports on the round last opened (its ids only, never its players)
  const worldForDiagnostics = loadInfo(roundRef, round, match).worldId;
  useEffect(() => {
    if (round) noteDiagnosticsRound(diagnosticsQuery(round, worldForDiagnostics));
  }, [round, worldForDiagnostics]);
  if (!active && !shown) return null;

  const current = st.key === roundKey;
  const stages = current ? st.stages : [];
  const overall = current ? st.overall : 0;
  const pct = Math.floor(overall * 100);
  const info = loadInfo(roundRef, round, match);
  const fatal = current ? st.fatal : undefined;
  const degraded = current && st.ready ? st.degraded : undefined;
  // unit 140: the map failed because the replay is on an older layout of it
  const older =
    degraded?.stage === 'build' && info.worldId
      ? olderLayoutFailure(info.worldId, round?.build, round?.header)
      : undefined;
  const state = fatal ? 'fatal' : degraded ? 'degraded' : active ? 'loading' : 'ready';
  const continueIn =
    degraded && st.continueAt !== undefined && Number.isFinite(st.continueAt)
      ? Math.max(0, Math.ceil((st.continueAt - now) / 1000))
      : undefined;
  const phase = current ? st.phaseText : 'Opening replay';
  const date = formatDate(info.date);
  const eta = current && active && !fatal && !degraded ? st.etaSeconds : undefined;
  const alive = active && !fatal && !degraded;

  return (
    <div
      className={clsx(
        'absolute inset-0 z-40 overflow-hidden bg-bg text-white',
        !reduced && 'transition-opacity ease-out',
        !active && 'pointer-events-none opacity-0',
      )}
      style={{ transitionDuration: reduced ? '0ms' : `${FADE_MS}ms` }}
      data-testid="loading-overlay"
      data-state={state}
      data-progress={pct}
      aria-busy={active && !fatal}
    >
      {/* backdrop: the map's aerial art (or its blueprint glyph), slowly drifting */}
      {info.worldId ? (
        <div
          className="absolute inset-0"
          style={reduced ? undefined : { animation: 'sx-loading-drift 40s ease-out both' }}
        >
          <MapArt
            worldId={info.worldId}
            mapKey={info.mapKey}
            mapName={info.mapName}
            vignette={false}
            className="h-full w-full bg-bg"
            glyphClassName="opacity-40"
          />
        </div>
      ) : (
        <div className="sx-hatch absolute inset-0" />
      )}
      <div
        className="pointer-events-none absolute inset-0"
        style={{
          background:
            'linear-gradient(0deg, #0c0f16 0%, rgb(12 15 22 / 0.92) 22%, rgb(12 15 22 / 0.35) 55%, rgb(12 15 22 / 0.55) 100%), linear-gradient(90deg, rgb(12 15 22 / 0.65) 0%, transparent 50%, rgb(12 15 22 / 0.6) 100%)',
        }}
      />
      <div className="sx-vignette pointer-events-none absolute inset-0 opacity-70" />
      <style>{KEYFRAMES}</style>

      {/* top bar */}
      <div className="absolute inset-x-0 top-0 flex items-start justify-between gap-4 px-10 pt-8">
        <div className="flex items-center gap-3">
          <span className="h-5 w-1 bg-accent" aria-hidden />
          <span className="font-mono text-xs uppercase tracking-[0.2em] text-muted">Match replay</span>
          {date && <DateChip>{date}</DateChip>}
          {info.mode && (
            <span className="font-mono text-xs uppercase tracking-[0.2em] text-slate">{info.mode}</span>
          )}
        </div>
        <Button variant="ghost" size="sm" sound="back" onClick={onBack} data-testid="loading-back">
          <Kbd>Esc</Kbd> Back
        </Button>
      </div>

      {/* map / round / teams */}
      <div className="absolute bottom-32 left-10 max-w-[56%]">
        <div className="font-mono text-sm uppercase tracking-[0.25em] text-muted" data-testid="loading-round">
          {info.roundNumber !== undefined
            ? `Round ${info.roundNumber}${info.roundCount ? ` of ${info.roundCount}` : ''}`
            : 'file' in roundRef
              ? (roundRef.file.split(/[\\/]/).pop() ?? 'Opening round')
              : 'Opening round'}
        </div>
        <h1
          className="sx-heading mt-2 truncate text-[96px] font-bold leading-[0.9] tracking-[0.01em] text-white"
          data-testid="loading-map"
        >
          {info.mapName ?? (info.worldId ? 'Unknown map' : fatal ? 'Not loaded' : 'Loading')}
        </h1>
        {(round || match) && (
          <div className="mt-6">
            <Teams info={info} />
          </div>
        )}
      </div>

      {/* stages */}
      <div className="absolute right-10 bottom-32 w-[380px] max-w-[40%]">
        {fatal ? (
          <Failure title="Could not load the round" message={fatal.message}>
            <Button variant="primary" size="sm" sound="back" onClick={onBack} data-testid="loading-fail-back">
              Back to library
            </Button>
            {onRetry && (
              <Button size="sm" onClick={onRetry} data-testid="loading-retry">
                Retry
              </Button>
            )}
          </Failure>
        ) : degraded ? (
          <Failure
            title={
              older
                ? older.title
                : degraded.stage === 'characters'
                  ? 'Operators incomplete'
                  : degraded.stage === 'equipment'
                    ? 'Equipment unavailable'
                    : 'Map unavailable'
            }
            message={older ? older.message : degraded.message}
            hint={older ? older.hint : degraded.stage === 'build' ? replayBuildHint(round?.build) : undefined}
          >
            {older && info.worldId && <OlderLayoutActions f={older} worldId={info.worldId} />}
            <Button
              variant={older?.download ? undefined : 'primary'}
              size="sm"
              onClick={dismissLoading}
              data-testid="loading-continue"
            >
              {degraded.stage === 'characters'
                ? 'Watch anyway'
                : degraded.stage === 'equipment'
                  ? 'Watch with stand-ins'
                  : 'Watch without map'}
              {continueIn !== undefined ? ` (${continueIn})` : ''}
            </Button>
            <CopyDiagnostics round={round} worldId={info.worldId} />
            <Button size="sm" sound="back" onClick={onBack} data-testid="loading-fail-back">
              Back to library
            </Button>
          </Failure>
        ) : null}
        <ul
          className={clsx(
            'mt-3 divide-y divide-border border border-border bg-surface backdrop-blur-[2px]',
            (fatal || degraded) && 'opacity-80',
          )}
          data-testid="loading-stages"
        >
          {stages.map((s) => (
            <StageRow key={s.id} s={s} now={now} reduced={reduced} />
          ))}
        </ul>
        {/* unit 124: stand-ins so far this session */}
        <FallbackBadge className="mt-2 block" testId="loading-fallbacks" />
      </div>

      {/* overall progress */}
      <div className="absolute inset-x-10 bottom-10">
        <div className="mb-3 flex items-end justify-between gap-6">
          <div
            className={clsx(
              'min-w-0 truncate font-mono text-sm uppercase tracking-[0.18em]',
              fatal ? 'text-accent' : 'text-muted',
            )}
            data-testid="loading-phase"
          >
            {phase}
            {active && !fatal && !degraded ? '…' : ''}
          </div>
          <div className="flex shrink-0 items-end gap-5">
            {eta !== undefined && (
              <div
                className="font-mono text-sm uppercase tracking-[0.18em] text-slate"
                data-testid="loading-eta"
                data-seconds={eta}
              >
                {formatEta(eta)}
              </div>
            )}
            <div
              className="font-num text-4xl font-bold leading-none tabular-nums"
              data-testid="loading-percent"
            >
              {pct}
              <span className="ml-0.5 text-xl text-slate">%</span>
            </div>
          </div>
        </div>
        <div
          className="relative h-1.5 w-full overflow-hidden bg-white/10"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          data-testid="loading-progress"
        >
          <BarFill
            value={overall}
            className={fatal ? 'bg-accent/50' : 'bg-accent'}
            alive={alive}
            reduced={reduced}
          />
        </div>
      </div>
    </div>
  );
}
