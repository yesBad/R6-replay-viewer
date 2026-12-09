/**
 * In-game style top navigation: brand block, condensed uppercase tabs with the 4 px accent bar on the
 * active tab (40 % on hover), and a status cluster (mock data, Oodle, extracted assets) on the right.
 */
import type { ScreenId } from '@r6/shared';
import { clsx } from 'clsx';
import { isActive, useJobs } from '../features/firstRun/jobs';
import { openSettings } from '../features/settings/store';
import { navigate } from '../screens';
import { Badge, playUiSound, Spinner, Tooltip } from '../ui';

export const NAV: readonly { id: ScreenId; label: string }[] = [
  { id: 'library', label: 'Replays' },
  { id: 'soundlab', label: 'Sound Lab' },
  { id: 'settings', label: 'Settings' },
];

function StatusCluster({ mock }: { mock: boolean }) {
  const { jobs, status } = useJobs();
  const running = (['index', 'ui', 'sound'] as const).filter((k) => isActive(jobs[k].state));
  const oodle = status?.oodle.found;
  return (
    <div className="ml-auto flex items-center gap-3" data-testid="nav-status">
      {mock && (
        <Tooltip content="Running on synthetic mock data (R6_MOCK)" side="bottom">
          <Badge tone="warn">Mock data</Badge>
        </Tooltip>
      )}
      {running.length > 0 && (
        <button
          type="button"
          onClick={() => openSettings('assets')}
          className="flex h-5 items-center gap-2 whitespace-nowrap font-mono text-[11px] uppercase leading-none tracking-wider text-muted hover:text-white"
          data-testid="nav-extracting"
        >
          <Spinner size={12} /> Extracting {running.join(' · ')}
        </button>
      )}
      {status && !mock && (
        <Tooltip
          content={
            oodle
              ? `Oodle: ${status.oodle.path ?? 'found'}`
              : 'Oodle DLL not found — needed to read game files'
          }
          side="bottom"
        >
          <button
            type="button"
            className="flex items-center"
            onClick={() => openSettings('assets')}
            data-testid="nav-oodle"
          >
            <Badge tone={oodle ? 'ok' : 'accent'}>Oodle {oodle ? 'OK' : 'missing'}</Badge>
          </button>
        </Tooltip>
      )}
    </div>
  );
}

export function TopNav({ screen, mock, minimal }: { screen: ScreenId; mock: boolean; minimal?: boolean }) {
  return (
    <nav
      className="relative z-10 flex h-16 shrink-0 items-stretch gap-10 border-b border-border bg-gradient-to-b from-bg/95 to-bg/70 px-8 backdrop-blur-sm"
      data-testid="app-nav"
    >
      {/* During setup the brand is inert: leaving goes through Skip / Finish (records completion). */}
      <button
        type="button"
        className="flex items-center gap-3 disabled:cursor-default"
        disabled={minimal}
        data-testid="nav-brand"
        onClick={() => {
          playUiSound('click');
          navigate('library');
        }}
        aria-label="Replays"
      >
        <span className="flex h-8 w-8 items-center justify-center bg-accent font-display text-lg font-bold leading-none text-white">
          R6
        </span>
        <span className="flex flex-col items-start leading-none">
          <span className="font-display text-xl font-bold uppercase tracking-[0.08em]">Replay Viewer</span>
          <span className="mt-0.5 font-mono text-[10px] uppercase tracking-[0.2em] text-slate">
            Match replay
          </span>
        </span>
      </button>
      {!minimal && (
        <div className="flex items-stretch gap-8" role="tablist" aria-label="Main">
          {NAV.map((n) => {
            const active = screen === n.id;
            return (
              <button
                key={n.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`nav-${n.id}`}
                onMouseEnter={() => !active && playUiSound('hover')}
                onClick={() => {
                  if (!active) playUiSound('click');
                  navigate(n.id);
                }}
                className={clsx(
                  'relative font-display text-lg font-semibold uppercase tracking-[0.06em] transition-colors duration-150 ease-ui',
                  "after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-1 after:bg-accent after:content-[''] after:transition-opacity after:duration-150",
                  active
                    ? 'text-white after:opacity-100'
                    : 'text-muted after:opacity-0 hover:text-white hover:after:opacity-40',
                )}
              >
                {n.label}
              </button>
            );
          })}
        </div>
      )}
      {minimal && (
        <div className="flex items-center">
          <span className="font-display text-lg font-semibold uppercase tracking-[0.06em] text-white">
            Setup
          </span>
        </div>
      )}
      <StatusCluster mock={mock} />
    </nav>
  );
}
