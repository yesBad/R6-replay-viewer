/**
 * Settings › Game files: the local install, DepotDownloader, the Steam login (QR only), download options,
 * active downloads and the downloaded builds. Downloads are a fallback: they only happen for a replay whose
 * build no local install or downloaded build serves.
 */
import type { DeepPartial, DepotJob, GameBuild, Settings } from '@r6/shared';
import { clsx } from 'clsx';
import { type ReactNode, useState } from 'react';
import { useInstall } from '../../shell/install';
import {
  Badge,
  Button,
  formatBytes,
  Modal,
  PathPicker,
  ProgressBar,
  Select,
  Spinner,
  Toggle,
  toast,
} from '../../ui';
import { SettingGroup, SettingRow } from '../settings/rows';
import { requestDepotLogin } from './LoginDialog';
import {
  buildCompleteness,
  buildScopes,
  formatEta,
  formatRate,
  installBuildParts,
  isDeletable,
  isJobActive,
  JOB_STATE,
  jobEta,
  jobProgress,
  jobSpeed,
  LOGIN_STATE,
  type Rate,
  scopeLabel,
  TOOL_STATE,
} from './model';
import {
  cancelDownload,
  deleteBuild,
  dismissJob,
  installTool,
  logout,
  refreshDepot,
  setToolPath,
  useDepot,
} from './store';

export interface BuildsSectionProps {
  settings: Settings;
  update(patch: DeepPartial<Settings>): Promise<Settings>;
}

/** Badge while the depot service has not answered (or cannot be reached). */
const UNKNOWN = { label: 'Unknown', tone: 'neutral' as const };

export const MAX_DOWNLOAD_OPTIONS = [1, 2, 4, 8, 16, 32] as const;
export const DEFAULT_MAX_DOWNLOADS = 8;

function Chip({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <span
      className="inline-flex h-5 items-center border border-border bg-black/30 px-1.5 font-mono text-[11px] uppercase leading-none text-muted"
      data-testid={testId}
    >
      {children}
    </span>
  );
}

// ─────────────── local install ───────────────

function InstallRow() {
  const { info, detecting } = useInstall();
  const parts = installBuildParts(info);
  return (
    <SettingRow
      label="Local install"
      description="A Rainbow Six Siege X installation on this PC. Replays recorded on its build read their maps, operators and sounds from it, so nothing is downloaded for them."
      wide
      testId="row-depot-install"
    >
      {detecting ? (
        <Spinner />
      ) : info?.exists ? (
        <div className="flex w-full min-w-0 flex-col gap-2" data-testid="depot-install" data-found="true">
          <div className="flex min-w-0 items-center gap-3">
            <Badge tone="ok">Found</Badge>
            <span className="min-w-0 truncate font-mono text-xs text-white" title={info.gameDir}>
              {info.gameDir ?? 'Game folder'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {parts.length > 0 ? (
              parts.map((p) => <Chip key={p}>{p}</Chip>)
            ) : (
              <Chip testId="depot-install-unknown">Build not identified</Chip>
            )}
          </div>
          <p className="text-xs text-slate">
            {parts.length > 0
              ? 'No download is needed for replays of this build. Replays recorded on other builds can be served by a downloaded build.'
              : 'No download is needed for replays of the installed build. Replays recorded on other builds can be served by a downloaded build.'}
          </p>
        </div>
      ) : (
        <div className="flex w-full flex-col gap-2" data-testid="depot-install" data-found="false">
          <div className="flex items-center gap-3">
            <Badge tone="neutral">Not found</Badge>
            <span className="text-sm text-muted">No local game install.</span>
          </div>
          <p className="text-xs text-slate">
            Game files can be downloaded per replay: the core files plus the map that replay needs, for the
            exact game build it was recorded on.
          </p>
        </div>
      )}
    </SettingRow>
  );
}

// ─────────────── DepotDownloader ───────────────

function ToolRows({ settings }: { settings: Settings }) {
  const { tool: known, toolBusy, toolError } = useDepot();
  const tool = known ?? { state: 'missing' as const };
  const b = known ? TOOL_STATE[tool.state] : UNKNOWN;
  const downloading = tool.state === 'downloading';
  const override = settings.depot?.toolPath?.trim() || undefined;
  const error = toolError ?? (tool.state === 'error' ? tool.error : undefined);
  return (
    <>
      <SettingRow
        label="DepotDownloader"
        description="SteamRE's DepotDownloader (GPL-2.0) fetches game files from Steam. The viewer downloads a pinned release, checks its SHA-256 and only runs its command line."
        wide
        testId="row-depot-tool"
      >
        <div
          className="flex w-full flex-col gap-2"
          data-testid="depot-tool"
          data-state={known ? tool.state : 'unknown'}
        >
          <div className="flex min-w-0 items-center gap-3">
            <Badge tone={b.tone}>
              {downloading && <Spinner size={9} className="border" />}
              {b.label}
            </Badge>
            {tool.state === 'ready' && tool.version && (
              <span className="font-mono text-xs uppercase text-muted" data-testid="depot-tool-version">
                v{tool.version}
              </span>
            )}
            {downloading && tool.progress !== undefined && (
              <span className="font-num text-base text-muted" data-testid="depot-tool-progress">
                {Math.round(tool.progress * 100)}%
              </span>
            )}
            {tool.path && (
              <span className="min-w-0 flex-1 truncate font-mono text-xs text-slate" title={tool.path}>
                {tool.path}
              </span>
            )}
            <span className="ml-auto" />
            <Button
              size="sm"
              variant={tool.state === 'ready' ? 'ghost' : 'secondary'}
              disabled={toolBusy || downloading}
              onClick={() => void installTool()}
              data-testid="depot-tool-install"
            >
              {toolBusy || downloading ? <Spinner size={12} /> : null}
              {tool.state === 'ready' ? 'Reinstall' : tool.state === 'error' ? 'Retry install' : 'Install'}
            </Button>
          </div>
          {downloading && <ProgressBar value={tool.progress} indeterminate={tool.progress === undefined} />}
          {error && (
            <p className="text-xs text-accent" data-testid="depot-tool-error">
              {error}
            </p>
          )}
        </div>
      </SettingRow>
      <SettingRow
        label="Tool path"
        description="Use your own DepotDownloader.exe instead of the pinned release. Clear to go back to the pinned release. DepotDownloader remembers the Steam sign-in per exe location."
        wide
        testId="row-depot-tool-path"
      >
        <PathPicker
          value={override}
          directory={false}
          filters={[{ name: 'DepotDownloader', extensions: ['exe'] }]}
          title="Select DepotDownloader.exe"
          placeholder={
            tool.path && !override ? `Pinned: ${tool.path}` : 'Pinned release (downloaded when needed)'
          }
          allowClear
          disabled={toolBusy}
          onChange={(p) => void setToolPath(p ?? null)}
          testId="depot-tool-path"
        />
      </SettingRow>
    </>
  );
}

// ─────────────── Steam login ───────────────

function LoginRow() {
  const { login: known, dialog } = useDepot();
  const login = known ?? { state: 'none' as const };
  const b = known ? LOGIN_STATE[login.state] : UNKNOWN;
  const [busy, setBusy] = useState(false);
  const signedIn = login.state === 'remembered';
  return (
    <SettingRow
      label="Steam account"
      description="Steam does not serve Siege to anonymous accounts, so downloads need a Steam account with the free licence. Sign in by scanning a QR code with the Steam mobile app; the viewer never asks for or sees your password."
      wide
      testId="row-depot-login"
    >
      <div
        className="flex w-full flex-col gap-2"
        data-testid="depot-login-state"
        data-state={known ? login.state : 'unknown'}
      >
        <div className="flex min-w-0 items-center gap-3">
          <Badge tone={b.tone}>
            {login.state === 'pending' && <Spinner size={9} className="border" />}
            {b.label}
          </Badge>
          {signedIn && login.username && (
            <span className="min-w-0 truncate font-mono text-sm text-white" data-testid="depot-login-user">
              {login.username}
            </span>
          )}
          {signedIn && (
            <span className="text-xs text-slate">Remembered by DepotDownloader for later downloads.</span>
          )}
          <span className="ml-auto" />
          {signedIn ? (
            <Button
              size="sm"
              variant="ghost"
              sound="back"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void logout().finally(() => setBusy(false));
              }}
              data-testid="depot-logout"
            >
              Sign out
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={dialog.open}
              onClick={() => void requestDepotLogin()}
              data-testid="depot-login-start"
            >
              Sign in with Steam app
            </Button>
          )}
        </div>
        {login.state === 'error' && login.error && (
          <p className="text-xs text-accent" data-testid="depot-login-row-error">
            {login.error}
          </p>
        )}
      </div>
    </SettingRow>
  );
}

// ─────────────── options ───────────────

function OptionRows({ settings, update }: BuildsSectionProps) {
  const depot = settings.depot;
  const max = depot?.maxDownloads ?? DEFAULT_MAX_DOWNLOADS;
  const options = MAX_DOWNLOAD_OPTIONS.includes(max as (typeof MAX_DOWNLOAD_OPTIONS)[number])
    ? MAX_DOWNLOAD_OPTIONS
    : [...MAX_DOWNLOAD_OPTIONS, max].sort((a, b) => a - b);
  return (
    <>
      <SettingRow
        label="Download automatically"
        description="Applies only when no local install or downloaded build has the files a replay needs. Opening such a replay then downloads its core files and map without asking. Off: the replay offers the download instead."
        testId="row-depot-auto"
      >
        <Toggle
          checked={!!depot?.autoDownload}
          onChange={(v) => void update({ depot: { autoDownload: v } })}
          testId="setting-depot-auto"
        />
      </SettingRow>
      <SettingRow
        label="Parallel downloads"
        description="How many chunks DepotDownloader fetches at once (-max-downloads). Lower it on slow or shared connections."
        testId="row-depot-max"
      >
        <Select
          value={max}
          options={options.map((n) => ({
            value: n,
            label: n === DEFAULT_MAX_DOWNLOADS ? `${n} · default` : String(n),
          }))}
          onChange={(v) => void update({ depot: { autoDownload: !!depot?.autoDownload, maxDownloads: v } })}
          testId="setting-depot-max"
          aria-label="Parallel downloads"
        />
      </SettingRow>
    </>
  );
}

// ─────────────── jobs ───────────────

export function JobRow({ job, rate }: { job: DepotJob; rate: Rate | undefined }) {
  const st = JOB_STATE[job.state];
  const active = isJobActive(job.state);
  const progress = jobProgress(job);
  const speed = job.state === 'downloading' ? jobSpeed(job, rate) : undefined;
  const eta = jobEta(job, speed);
  const title = [job.season, job.buildKey].filter(Boolean).join(' · ');
  return (
    <div
      className="flex flex-col gap-2 border-b border-white/[0.06] px-4 py-4"
      data-testid={`depot-job-${job.jobId}`}
      data-ui="depot-job"
      data-state={job.state}
    >
      <div className="flex items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-3">
            <span className="font-display text-lg font-semibold uppercase leading-tight tracking-[0.04em]">
              {scopeLabel(job.scope, job.worldId)}
            </span>
            <span className="truncate font-mono text-xs uppercase text-slate">{title}</span>
          </div>
          <div className="truncate text-xs text-slate" data-testid="depot-job-text">
            {job.state === 'error' ? (
              <span className="text-accent">{job.error ?? job.message ?? st.text}</span>
            ) : (
              [st.text, job.message].filter(Boolean).join(' · ')
            )}
          </div>
        </div>
        {progress !== undefined && job.state !== 'done' && (
          <span className="font-num text-xl font-semibold" data-testid="depot-job-pct">
            {Math.floor(progress * 100)}%
          </span>
        )}
        <Badge tone={st.tone}>
          {active && <Spinner size={9} className="border" />}
          {st.label}
        </Badge>
        {active ? (
          <Button
            size="sm"
            variant="ghost"
            sound="back"
            onClick={() => void cancelDownload(job.jobId)}
            data-testid="depot-job-cancel"
          >
            Cancel
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            sound="back"
            onClick={() => dismissJob(job.jobId)}
            data-testid="depot-job-dismiss"
          >
            Dismiss
          </Button>
        )}
      </div>
      {active && job.state !== 'queued' && (
        <ProgressBar
          value={progress}
          indeterminate={progress === undefined}
          tone={job.state === 'verifying' ? 'ok' : 'accent'}
        />
      )}
      {(job.bytesTotal > 0 || job.filesTotal > 0) && (
        <div
          className={clsx(
            'flex flex-wrap gap-x-6 gap-y-1 font-mono text-[11px] uppercase tracking-wider',
            active ? 'text-muted' : 'text-slate',
          )}
          data-testid="depot-job-stats"
        >
          {job.bytesTotal > 0 && (
            <span>
              {formatBytes(job.bytesDone)} / {formatBytes(job.bytesTotal)}
            </span>
          )}
          {job.filesTotal > 0 && (
            <span>
              {job.filesDone} / {job.filesTotal} files
            </span>
          )}
          {job.state === 'downloading' && <span data-testid="depot-job-speed">{formatRate(speed)}</span>}
          {job.state === 'downloading' && <span data-testid="depot-job-eta">ETA {formatEta(eta)}</span>}
        </div>
      )}
    </div>
  );
}

function JobsGroup() {
  const { jobs, rates, dismissed } = useDepot();
  const shown = jobs.filter((j) => !dismissed.includes(j.jobId));
  if (!shown.length) return null;
  const active = shown.filter((j) => isJobActive(j.state)).length;
  return (
    <SettingGroup
      title="Downloads"
      aside={
        <span className="font-mono text-[11px] uppercase tracking-wider text-slate">
          {active ? `${active} active` : 'Finished'}
        </span>
      }
    >
      <div data-testid="depot-jobs">
        {shown.map((j) => (
          <JobRow key={j.jobId} job={j} rate={rates[j.jobId]} />
        ))}
      </div>
    </SettingGroup>
  );
}

// ─────────────── builds ───────────────

function BuildRow({ build, onDelete }: { build: GameBuild; onDelete(b: GameBuild): void }) {
  const c = buildCompleteness(build);
  const scopes = buildScopes(build);
  return (
    <div
      className="group relative flex items-center gap-4 border-b border-white/[0.06] px-4 py-3 hover:bg-white/[0.045]"
      data-testid={`depot-build-${build.key}`}
      data-ui="depot-build"
    >
      <span
        aria-hidden
        className="absolute inset-y-0 left-0 w-1 bg-accent opacity-0 transition-opacity duration-150 ease-ui group-hover:opacity-100"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline gap-3">
          <span className="font-display text-lg font-semibold uppercase leading-tight tracking-[0.04em]">
            {build.season ?? 'Unknown season'}
          </span>
          <span className="font-mono text-xs text-muted">{build.key}</span>
          {build.label && !build.label.includes(build.key) && (
            <span className="truncate text-xs text-slate">{build.label}</span>
          )}
        </div>
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {(build.codes ?? []).map((code) => (
            <Chip key={code}>code {code}</Chip>
          ))}
          {scopes.map((s) => (
            <Chip key={s}>{s}</Chip>
          ))}
          <Badge tone={c.tone}>{c.label}</Badge>
        </div>
      </div>
      <span className="w-24 text-right font-num text-lg font-semibold" data-testid="depot-build-size">
        {formatBytes(build.bytesOnDisk)}
      </span>
      {isDeletable(build) ? (
        <Button
          size="sm"
          variant="secondary"
          onClick={() => onDelete(build)}
          data-testid={`depot-build-delete-${build.key}`}
        >
          Delete
        </Button>
      ) : (
        <span className="w-[66px] text-right font-mono text-[11px] uppercase text-slate">{build.source}</span>
      )}
    </div>
  );
}

function BuildsGroup() {
  const { builds: known } = useDepot();
  const builds = known ?? [];
  const [confirm, setConfirm] = useState<GameBuild | undefined>();
  const [busy, setBusy] = useState(false);
  const total = builds.reduce((n, b) => n + (b.bytesOnDisk ?? 0), 0);

  const doDelete = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      await deleteBuild(confirm.key);
      toast(`${confirm.season ?? 'Build'} ${confirm.key} deleted.`, { title: 'Build deleted', tone: 'ok' });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), { title: 'Could not delete build', tone: 'error' });
    } finally {
      setBusy(false);
      setConfirm(undefined);
    }
  };

  return (
    <SettingGroup
      title="Downloaded builds"
      aside={
        builds.length > 0 ? (
          <span className="font-mono text-[11px] uppercase tracking-wider text-slate">
            {builds.length} · {formatBytes(total)}
          </span>
        ) : undefined
      }
    >
      <div data-testid="depot-builds">
        {builds.length === 0 ? (
          <div className="px-4 py-3 text-sm text-slate" data-testid="depot-builds-empty">
            No downloaded builds. A build is downloaded when you open a replay that no local files serve.
          </div>
        ) : (
          builds.map((b) => <BuildRow key={b.key} build={b} onDelete={setConfirm} />)
        )}
      </div>
      <Modal
        open={!!confirm}
        title={`Delete build ${confirm?.key ?? ''}?`}
        onClose={() => !busy && setConfirm(undefined)}
        testId="depot-delete-confirm"
        actions={
          <>
            <Button variant="ghost" sound="back" onClick={() => setConfirm(undefined)} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => void doDelete()}
              disabled={busy}
              data-testid="depot-delete-confirm-ok"
            >
              {busy ? <Spinner size={12} /> : null} Delete
            </Button>
          </>
        }
      >
        The downloaded game files of this build ({formatBytes(confirm?.bytesOnDisk)}) are deleted. Replays
        recorded on it need a new download to show their map. Assets already extracted from it stay in the
        cache.
      </Modal>
    </SettingGroup>
  );
}

// ─────────────── section ───────────────

function Unavailable({ message }: { message: string }) {
  return (
    <div
      className="relative mb-6 flex items-start gap-4 border border-border bg-surface px-5 py-4"
      data-testid="depot-unavailable"
    >
      <span className="absolute inset-y-0 left-0 w-1 bg-accent" aria-hidden />
      <div className="min-w-0 flex-1">
        <div className="font-display text-lg font-semibold uppercase tracking-[0.04em]">
          Game downloads unavailable
        </div>
        <div className="mt-1 break-words font-mono text-xs text-muted">{message}</div>
      </div>
      <Button size="sm" variant="ghost" onClick={() => void refreshDepot()} data-testid="depot-refresh">
        Retry
      </Button>
    </div>
  );
}

export function BuildsSection({ settings, update }: BuildsSectionProps) {
  const { loaded, unavailable, blocked } = useDepot();
  return (
    <div data-testid="depot-section" data-loaded={loaded ? 'true' : undefined}>
      {unavailable ? (
        <Unavailable message={unavailable} />
      ) : (
        blocked && <Unavailable message={`Live updates are blocked: ${blocked}`} />
      )}
      <SettingGroup title="Local files">
        <InstallRow />
      </SettingGroup>
      <JobsGroup />
      <SettingGroup title="Steam downloads">
        <ToolRows settings={settings} />
        <LoginRow />
        <OptionRows settings={settings} update={update} />
      </SettingGroup>
      <BuildsGroup />
    </div>
  );
}
