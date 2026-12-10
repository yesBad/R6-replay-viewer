/** Settings sections: game & replay folders, assets (Oodle + extraction jobs), storage (cache, about). */
import type { AppInfo, InstallInfo } from '@r6/shared';
import { useEffect, useState } from 'react';
import { invoke } from '../../bridge';
import { installDetails } from '../../shell/install';
import { Badge, Button, formatBytes, Modal, PathPicker, Spinner, Toggle, toast } from '../../ui';
import { refreshStatus, SETUP_JOBS, useJobs } from '../firstRun/jobs';
import { JobRow, OodlePicker } from '../firstRun/parts';
import { addDir, CLEAR_TARGETS, CLEARED, pathOrUnset } from './model';
import { SettingGroup, SettingRow } from './rows';
import type { SectionProps } from './sectionsPrefs';

export interface GameSectionProps extends SectionProps {
  install: InstallInfo | undefined;
  detecting: boolean;
  redetect(): void;
}

const SOURCE_LABEL: Record<NonNullable<InstallInfo['source']>, string> = {
  settings: 'Chosen in settings',
  steam: 'Steam library',
  ubisoft: 'Ubisoft Connect',
  env: 'R6_GAME_DIR',
  default: 'Default path',
};

async function rescan(): Promise<void> {
  try {
    await invoke('library:rescan');
  } catch (e) {
    console.warn('[settings] rescan', e);
  }
}

/** Native folder dialog; undefined when cancelled or unavailable. */
async function pickFolder(title: string): Promise<string | undefined> {
  try {
    const r = await invoke('app:showOpenDialog', { title, directory: true });
    return r?.[0] || undefined;
  } catch (e) {
    console.warn('[settings] dialog', e);
    return undefined;
  }
}

/** "Y11S3 · build 1234 · 27 replays" from the optional install:detect details. */
export function installSummary(info: InstallInfo | undefined): string | undefined {
  const d = installDetails(info);
  const parts = [
    d.version,
    d.buildId !== undefined ? `build ${d.buildId}` : undefined,
    d.replayCount !== undefined ? `${d.replayCount} replay${d.replayCount === 1 ? '' : 's'}` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : undefined;
}

export function GameSection({ settings, update, install, detecting, redetect }: GameSectionProps) {
  const dirs = settings.core.replayDirs;
  const archiveDir = pathOrUnset(settings.library.archiveDir);
  // Archiving is opt-in: nothing is copied until a folder is chosen, whatever archiveEnabled says.
  const archiving = settings.library.archiveEnabled && !!archiveDir;
  const summary = install?.exists ? installSummary(install) : undefined;

  const addReplayDir = async () => {
    const p = await pickFolder('Add a replay folder');
    if (!p) return;
    if (addDir(dirs, p).length === dirs.length) {
      toast('That folder is already in the list.', { title: 'Replay folders' });
      return;
    }
    try {
      // Main validates the folder, stores it in settings.core.replayDirs and rescans.
      await invoke('library:addReplayDir', p);
    } catch (e) {
      console.warn('[settings] library:addReplayDir', e);
      await update({ core: { replayDirs: addDir(dirs, p) } });
      await rescan();
    }
  };

  const setArchiving = async (on: boolean) => {
    if (!on) {
      await update({ library: { archiveEnabled: false } });
      return;
    }
    const dir = archiveDir ?? (await pickFolder('Choose where to archive matches'));
    if (dir) await update({ library: { archiveEnabled: true, archiveDir: dir } });
  };

  return (
    <>
      <SettingGroup title="Game installation">
        <SettingRow
          label="Install status"
          description="The viewer reads maps, operators, fonts, videos and sounds from your Rainbow Six Siege X installation (read-only)."
          testId="row-install"
        >
          {detecting ? (
            <Spinner />
          ) : install?.exists ? (
            <>
              <Badge tone="ok">Found</Badge>
              {summary && (
                <span className="font-mono text-xs uppercase text-muted" data-testid="install-details">
                  {summary}
                </span>
              )}
              {install.source && (
                <span className="font-mono text-xs uppercase text-slate">{SOURCE_LABEL[install.source]}</span>
              )}
            </>
          ) : (
            <Badge tone="accent">Not found</Badge>
          )}
          <Button size="sm" variant="ghost" onClick={redetect} data-testid="install-redetect">
            Detect again
          </Button>
        </SettingRow>
        <SettingRow
          label="Game folder"
          description="Override the detected install folder (the one containing datapc64.forge). Clear to auto-detect."
          wide
          testId="row-game-dir"
        >
          <PathPicker
            value={pathOrUnset(settings.core.gameDir)}
            placeholder={install?.gameDir ? `Auto: ${install.gameDir}` : 'Auto-detect'}
            title="Select the Rainbow Six Siege folder"
            allowClear
            openable
            onChange={(p) => {
              void update({ core: { gameDir: p ?? CLEARED } }).then(() => {
                redetect();
                void rescan();
              });
            }}
            testId="setting-game-dir"
          />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Replay folders">
        <SettingRow
          label="Game replays"
          description="The game writes Match Replay recordings here and keeps only the most recent 30 matches."
        >
          <span className="truncate font-mono text-xs text-muted" title={install?.replayDir}>
            {install?.replayDir ?? 'MatchReplay folder not found'}
          </span>
        </SettingRow>
        <SettingRow
          label="Extra folders"
          description="Additional folders containing Match-* replay folders (backups, other PCs)."
          wide
          testId="row-replay-dirs"
        >
          <div className="flex w-full flex-col gap-1" data-testid="replay-dirs">
            {dirs.length === 0 && <div className="text-sm text-slate">No extra folders.</div>}
            {dirs.map((d) => (
              <div
                key={d}
                className="flex h-9 items-center gap-3 border border-border bg-black/30 pl-3"
                data-testid="replay-dir"
              >
                <span className="min-w-0 flex-1 truncate font-mono text-xs" title={d}>
                  {d}
                </span>
                <button
                  type="button"
                  aria-label={`Remove ${d}`}
                  className="h-full w-9 border-l border-border text-muted hover:bg-white/10 hover:text-white"
                  onClick={() =>
                    void update({ core: { replayDirs: dirs.filter((x) => x !== d) } }).then(() => rescan())
                  }
                >
                  ×
                </button>
              </div>
            ))}
            <div className="mt-1">
              <Button size="sm" onClick={() => void addReplayDir()} data-testid="add-replay-dir">
                + Add replay folder
              </Button>
            </div>
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Archive">
        <SettingRow
          label="Archive new matches"
          description="Copy each new match out of the game's folder so it survives the game's 30-match limit. Turning this on asks for an archive folder; nothing is copied until one is chosen."
        >
          <Toggle checked={archiving} onChange={(v) => void setArchiving(v)} testId="setting-archive" />
        </SettingRow>
        <SettingRow
          label="Archive folder"
          description={
            archiveDir
              ? 'Where archived matches are copied. Clearing it stops archiving.'
              : 'No folder chosen: matches are not archived.'
          }
          wide
          testId="row-archive-dir"
        >
          <PathPicker
            value={archiveDir}
            placeholder="Not set"
            title="Select the archive folder"
            allowClear
            openable
            onChange={(p) =>
              void update({
                // Changing the folder never switches archiving on by itself: keep what the toggle shows.
                library: p
                  ? { archiveDir: p, archiveEnabled: archiving }
                  : { archiveDir: CLEARED, archiveEnabled: false },
              })
            }
            testId="setting-archive-dir"
          />
        </SettingRow>
        <SettingRow
          label="Watch for new matches"
          description="Refresh the library automatically when the game writes a replay."
        >
          <Toggle checked={settings.library.watch} onChange={(v) => void update({ library: { watch: v } })} />
        </SettingRow>
      </SettingGroup>
    </>
  );
}

export function AssetsSection({ settings, update }: SectionProps) {
  return (
    <>
      <SettingGroup title="Oodle decompressor">
        <SettingRow
          label="Oodle DLL"
          description="Siege's forge archives are Oodle-compressed. The viewer loads an oo2core DLL already on this PC (shipped with many games); it is never bundled."
          wide
          testId="row-oodle"
        >
          <OodlePicker testId="settings-oodle" />
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="Extraction">
        <SettingRow
          label="Extract automatically"
          description="Build map scenes and character models in the background the first time a round needs them."
        >
          <Toggle
            checked={settings.assets.autoExtract}
            onChange={(v) => void update({ assets: { autoExtract: v } })}
            testId="setting-auto-extract"
          />
        </SettingRow>
        <div data-testid="settings-jobs">
          {SETUP_JOBS.map((k) => (
            <JobRow key={k} kind={k} />
          ))}
        </div>
      </SettingGroup>
    </>
  );
}

export function StorageSection({ settings, update }: SectionProps) {
  const { status } = useJobs();
  const [confirm, setConfirm] = useState<(typeof CLEAR_TARGETS)[number] | undefined>();
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<AppInfo | undefined>();
  useEffect(() => {
    void refreshStatus();
    invoke('app:getInfo').then(setInfo, () => undefined);
  }, []);

  const clear = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      await invoke('assets:clearCache', confirm.value);
      toast(`${confirm.label} cleared. It will be rebuilt when needed.`, {
        title: 'Cache cleared',
        tone: 'ok',
      });
    } catch (e) {
      toast(e instanceof Error ? e.message : String(e), { title: 'Could not clear cache', tone: 'error' });
    } finally {
      setBusy(false);
      setConfirm(undefined);
      void refreshStatus();
    }
  };

  return (
    <>
      <SettingGroup title="Asset cache">
        <SettingRow
          label="Cache folder"
          description="Where extracted assets are stored. Changing it applies after a restart; clear to use the default."
          wide
          testId="row-cache-dir"
        >
          <PathPicker
            value={pathOrUnset(settings.assets.cacheDir)}
            placeholder={status?.cacheDir ? `Default: ${status.cacheDir}` : 'Default (app data)'}
            title="Select the asset cache folder"
            allowClear
            onChange={(p) => void update({ assets: { cacheDir: p ?? CLEARED } })}
            testId="setting-cache-dir"
          />
          {status?.cacheDir && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void invoke('app:openPath', status.cacheDir).catch(() => undefined)}
            >
              Open current
            </Button>
          )}
        </SettingRow>
        <SettingRow
          label="Cache size"
          description="Disk space used by extracted assets."
          testId="row-cache-size"
        >
          <span className="font-num text-2xl font-semibold" data-testid="cache-size">
            {formatBytes(status?.cacheBytes)}
          </span>
        </SettingRow>
        <SettingRow
          label="Clear cache"
          description="Delete extracted assets. They are rebuilt from the game files the next time they are needed."
          testId="row-cache-clear"
        >
          <div className="flex flex-wrap justify-end gap-2">
            {CLEAR_TARGETS.map((t) => (
              <Button
                key={t.value}
                size="sm"
                variant={t.value === 'all' ? 'primary' : 'secondary'}
                onClick={() => setConfirm(t)}
                data-testid={`clear-${t.value}`}
              >
                {t.label}
              </Button>
            ))}
          </div>
        </SettingRow>
      </SettingGroup>
      <SettingGroup title="About">
        <SettingRow
          label="Data folder"
          description={
            info?.dataMode === 'portable'
              ? 'Portable: settings, caches, downloaded builds and logs stay in this folder next to the app.'
              : (info?.dataFallback ?? 'Settings, caches, downloaded builds and logs.')
          }
          wide
          testId="row-data-dir"
        >
          <span className="font-mono text-xs text-muted" data-testid="data-dir">
            {info?.userData || '—'}
            {info?.dataMode === 'portable' ? ' · portable' : ''}
          </span>
          {info?.userData && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void invoke('app:openPath', info.userData).catch(() => undefined)}
            >
              Open
            </Button>
          )}
        </SettingRow>
        <SettingRow label="Version" description="Application and runtime versions.">
          <span className="font-mono text-xs text-muted">
            {info
              ? `v${info.version} · Electron ${info.electron || '—'} · Chrome ${info.chrome || '—'}`
              : '—'}
          </span>
        </SettingRow>
      </SettingGroup>
      <Modal
        open={!!confirm}
        title={`Clear ${confirm?.label ?? ''}?`}
        onClose={() => !busy && setConfirm(undefined)}
        testId="clear-confirm"
        actions={
          <>
            <Button variant="ghost" sound="back" onClick={() => setConfirm(undefined)} disabled={busy}>
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => void clear()}
              disabled={busy}
              data-testid="clear-confirm-ok"
            >
              {busy ? <Spinner size={12} /> : null} Clear
            </Button>
          </>
        }
      >
        Extracted files are deleted from the cache folder. Your replays, settings and the game installation
        are not touched.
      </Modal>
    </>
  );
}
