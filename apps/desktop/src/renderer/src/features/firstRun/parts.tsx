/** Pieces shared by the first-run flow and Settings › Assets: job progress rows and the Oodle picker. */
import type { OodleCandidate } from '@r6/shared';
import { clsx } from 'clsx';
import { useCallback, useEffect, useState } from 'react';
import { invoke } from '../../bridge';
import { Badge, type BadgeTone, Button, formatBytes, PathPicker, ProgressBar, Spinner } from '../../ui';
import { OodleDownload } from '../builds/OodleDownload';
import {
  applyStatus,
  cancelJob,
  isActive,
  JOB_LABEL,
  type JobView,
  type SetupJobKind,
  startJob,
  useJobs,
} from './jobs';

const STATE_BADGE: Record<JobView['state'], { label: string; tone: BadgeTone }> = {
  idle: { label: 'Not started', tone: 'neutral' },
  queued: { label: 'Queued', tone: 'info' },
  running: { label: 'Running', tone: 'warn' },
  done: { label: 'Done', tone: 'ok' },
  error: { label: 'Error', tone: 'accent' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

export function JobRow({
  kind,
  compact,
  allowRun = true,
}: {
  kind: SetupJobKind;
  compact?: boolean;
  allowRun?: boolean;
}) {
  const { jobs } = useJobs();
  const j = jobs[kind];
  const active = isActive(j.state);
  const b = STATE_BADGE[j.state];
  const counts = j.total ? `${j.done ?? 0} / ${j.total}` : undefined;
  return (
    <div
      className={clsx('flex flex-col gap-2 border-b border-white/[0.06]', compact ? 'py-3' : 'px-4 py-4')}
      data-testid={`job-${kind}`}
      data-state={j.state}
    >
      <div className="flex items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="font-display text-lg font-semibold uppercase leading-tight tracking-[0.04em]">
            {JOB_LABEL[kind].title}
          </div>
          <div className="truncate text-xs text-slate">
            {j.state === 'error' ? (
              <span className="text-accent">{j.error}</span>
            ) : active ? (
              [j.phase, j.message].filter(Boolean).join(' · ') || 'Working…'
            ) : (
              JOB_LABEL[kind].detail
            )}
          </div>
        </div>
        {counts && active && <span className="font-num text-base text-muted">{counts}</span>}
        <Badge tone={b.tone}>
          {active && <Spinner size={9} className="border" />}
          {b.label}
        </Badge>
        {allowRun &&
          (active ? (
            <Button size="sm" variant="ghost" sound="back" onClick={() => void cancelJob(kind)}>
              Cancel
            </Button>
          ) : (
            <Button
              size="sm"
              data-testid={`job-${kind}-run`}
              onClick={() => void startJob(kind, j.state === 'done')}
            >
              {j.state === 'done' ? 'Rebuild' : j.state === 'error' ? 'Retry' : 'Run'}
            </Button>
          ))}
      </div>
      <ProgressBar
        value={j.state === 'done' ? 1 : j.progress}
        indeterminate={active && j.progress === undefined}
        tone={j.state === 'done' ? 'ok' : 'accent'}
      />
    </div>
  );
}

/** Oodle DLL status + discovered candidates + manual pick. */
export function OodlePicker({ testId = 'oodle' }: { testId?: string }) {
  const { status } = useJobs();
  const [candidates, setCandidates] = useState<OodleCandidate[] | undefined>();
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | undefined>();

  const search = useCallback(async () => {
    setSearching(true);
    setError(undefined);
    try {
      setCandidates(await invoke('assets:findOodle'));
    } catch (e) {
      setCandidates([]);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSearching(false);
    }
  }, []);
  useEffect(() => {
    void search();
  }, [search]);

  /** `null` forgets the chosen DLL and goes back to automatic discovery. */
  const use = async (path: string | null) => {
    try {
      applyStatus(await invoke('assets:setOodlePath', path));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const current = status?.oodle;
  return (
    <div className="flex w-full flex-col gap-3" data-testid={testId}>
      <div className="flex items-center gap-3">
        <Badge tone={current?.found ? 'ok' : 'accent'}>{current?.found ? 'Found' : 'Not found'}</Badge>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted" title={current?.path}>
          {current?.path ?? 'No oo2core DLL configured'}
        </span>
        {current?.source && (
          <span className="font-mono text-[11px] uppercase text-slate">{current.source}</span>
        )}
        {(current?.source === 'manual' || current?.source === 'settings') && (
          <Button size="sm" variant="ghost" onClick={() => void use(null)} data-testid={`${testId}-auto`}>
            Use automatic
          </Button>
        )}
      </div>
      <div className="flex flex-col border border-border" data-testid={`${testId}-candidates`}>
        <div className="flex h-9 items-center justify-between border-b border-border bg-white/[0.03] px-3">
          <span className="font-mono text-[11px] uppercase tracking-[0.16em] text-slate">
            Found on this PC
          </span>
          <Button size="sm" variant="ghost" onClick={() => void search()} disabled={searching}>
            {searching ? <Spinner size={12} /> : null} Search again
          </Button>
        </div>
        {candidates === undefined || searching ? (
          <div className="flex items-center gap-2 px-3 py-3 text-sm text-muted">
            <Spinner size={12} /> Searching Steam libraries…
          </div>
        ) : candidates.length === 0 ? (
          <div className="px-3 py-3 text-sm text-slate">
            No oo2core DLL found automatically. Many games ship one (e.g.{' '}
            <span className="font-mono">oo2core_8_win64.dll</span>) — browse to it below.
          </div>
        ) : (
          candidates.map((c) => {
            const selected = !!current?.path && current.path.toLowerCase() === c.path.toLowerCase();
            return (
              <div
                key={c.path}
                className={clsx(
                  'flex items-center gap-3 border-b border-white/[0.06] px-3 py-2 last:border-b-0',
                  selected && 'bg-white/[0.06]',
                )}
                data-testid={`${testId}-candidate`}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={c.path}>
                  {c.path}
                </span>
                {c.version !== undefined && <Badge tone="info">v{c.version}</Badge>}
                {c.size !== undefined && (
                  <span className="font-mono text-[11px] text-slate">{formatBytes(c.size)}</span>
                )}
                {c.ok === false && <Badge tone="accent">Unusable</Badge>}
                <Button
                  size="sm"
                  variant={selected ? 'secondary' : 'primary'}
                  active={selected}
                  disabled={selected || c.ok === false}
                  onClick={() => void use(c.path)}
                >
                  {selected ? 'In use' : 'Use'}
                </Button>
              </div>
            );
          })
        )}
      </div>
      <PathPicker
        value={undefined}
        placeholder="Choose an oo2core_*.dll manually…"
        directory={false}
        filters={[{ name: 'Oodle DLL', extensions: ['dll'] }]}
        title="Select an Oodle oo2core DLL"
        onChange={(p) => p && void use(p)}
        testId={`${testId}-browse`}
      />
      {!current?.found && (
        <OodleDownload
          testId={`${testId}-download`}
          onDone={() => {
            void search();
            void invoke('assets:getStatus').then(applyStatus);
          }}
        />
      )}
      {error && <div className="text-xs text-accent">{error}</div>}
    </div>
  );
}
