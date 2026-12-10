/**
 * Settings › Diagnostics (unit 124): what to send when something looks wrong. Copy diagnostics (for the round
 * last opened, or without one), save a debug report (the report plus the tail of the logs) to a `.txt`, open the
 * logs folder, run "Check game files", and the live list of fallbacks: everything that loaded as a stand-in.
 */
import type { LogInfo, SelfTestCheck, SelfTestReport, Settings } from '@r6/shared';
import { formatFallback } from '@r6/shared';
import { clsx } from 'clsx';
import { useEffect, useState } from 'react';
import { invoke, on } from '../../bridge';
import { Badge, type BadgeTone, Button, formatBytes, Spinner, toast } from '../../ui';
import { SettingGroup, SettingRow } from '../settings/rows';
import { lastDiagnosticsRound } from './client';
import { fallbacks as registry, useFallbacks } from './fallbacks';
import { diagnosticsRequest } from './request';

const STATE_TONE: Record<SelfTestCheck['state'], BadgeTone> = {
  pass: 'ok',
  fail: 'accent',
  skip: 'neutral',
  info: 'info',
};

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function DiagnosticsSection({ settings }: { settings: Settings }) {
  const list = useFallbacks();
  const [copy, setCopy] = useState<'idle' | 'busy' | 'copied' | 'failed'>('idle');
  const [report, setReport] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [logs, setLogs] = useState<LogInfo | undefined>();
  const [test, setTest] = useState<SelfTestReport | null>(null);
  const [running, setRunning] = useState<{ done: number; total: number; checks: SelfTestCheck[] } | null>(
    null,
  );
  const round = lastDiagnosticsRound();

  useEffect(() => {
    invoke('app:getLogInfo').then(setLogs, () => undefined);
    invoke('assets:lastSelfTest').then(setTest, () => undefined);
    return on('assets:selfTestProgress', (p) =>
      setRunning((r) =>
        r ? { done: p.done, total: p.total, checks: p.check ? [...r.checks, p.check] : r.checks } : r,
      ),
    );
  }, []);

  const copyDiagnostics = async () => {
    setCopy('busy');
    try {
      const r = await invoke('assets:diagnostics', diagnosticsRequest(settings, { copy: true }));
      setReport(r.text);
      if (r.copied !== true) {
        if (!navigator.clipboard) throw new Error('no clipboard');
        await navigator.clipboard.writeText(r.text);
      }
      setCopy('copied');
    } catch (e) {
      console.warn('[diagnostics] copy', errText(e));
      setCopy('failed');
    }
  };

  const saveReport = async () => {
    setSaving(true);
    try {
      const r = await invoke('app:saveDebugReport', diagnosticsRequest(settings));
      if (!r.canceled)
        toast(`Saved to ${r.path ?? 'the chosen file'} (${formatBytes(r.bytes)}).`, {
          title: 'Debug report saved',
          tone: 'ok',
        });
      invoke('app:getLogInfo').then(setLogs, () => undefined);
    } catch (e) {
      toast(errText(e), { title: 'Could not save the debug report', tone: 'error' });
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setRunning({ done: 0, total: 0, checks: [] });
    try {
      setTest(await invoke('assets:selfTest', round?.buildKey ? { buildKey: round.buildKey } : {}));
    } catch (e) {
      toast(errText(e), { title: 'Check game files failed', tone: 'error' });
    } finally {
      setRunning(null);
    }
  };

  const shown = running ? running.checks : (test?.checks ?? []);
  const fails = test?.checks.filter((c) => c.state === 'fail').length ?? 0;

  return (
    <>
      <SettingGroup title="Report">
        <SettingRow
          label="Copy diagnostics"
          description="A redacted report on this PC, the game install, the game files and everything that loaded as a stand-in, for a bug report. It never contains player or account names, and user folders are replaced with <user>."
          testId="row-diagnostics-copy"
        >
          <span className="truncate font-mono text-xs text-slate" data-testid="diagnostics-round">
            {round?.version
              ? `Last round: ${round.version}${round.code ? ` · build ${round.code}` : ''}`
              : 'No round opened yet'}
          </span>
          <Button
            size="sm"
            onClick={() => void copyDiagnostics()}
            disabled={copy === 'busy'}
            data-testid="diagnostics-copy"
          >
            {copy === 'busy' ? <Spinner size={12} /> : null}
            {copy === 'copied'
              ? 'Diagnostics copied'
              : copy === 'failed'
                ? 'Copy failed'
                : 'Copy diagnostics'}
          </Button>
        </SettingRow>
        <SettingRow
          label="Save debug report"
          description="The same report plus the end of the log files, saved as one .txt file you choose. Attach it to a bug report."
          testId="row-diagnostics-save"
        >
          <Button
            size="sm"
            onClick={() => void saveReport()}
            disabled={saving}
            data-testid="diagnostics-save"
          >
            {saving ? <Spinner size={12} /> : null} Save debug report…
          </Button>
        </SettingRow>
        <SettingRow
          label="Logs"
          description="The app writes warnings and errors to two rotating files of up to 2 MB each. Names and user folders are removed before anything is written."
          testId="row-diagnostics-logs"
        >
          <span
            className="truncate font-mono text-xs text-muted"
            title={logs?.dir}
            data-testid="diagnostics-logs-dir"
          >
            {logs
              ? `${logs.files.length} file${logs.files.length === 1 ? '' : 's'} · ${formatBytes(logs.files.reduce((a, f) => a + f.bytes, 0))}`
              : '—'}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() =>
              void invoke('app:openLogs').catch((e) => console.warn('[diagnostics] logs', errText(e)))
            }
            data-testid="diagnostics-open-logs"
          >
            Open logs folder
          </Button>
        </SettingRow>
        {report && (
          <pre
            className="mx-4 mt-3 max-h-64 overflow-auto whitespace-pre-wrap break-words border border-border bg-black/40 p-3 font-mono text-[11px] leading-4 text-white/80"
            data-testid="diagnostics-report"
          >
            {report}
          </pre>
        )}
      </SettingGroup>

      <SettingGroup
        title="Check game files"
        aside={
          test && !running ? (
            <Badge tone={fails ? 'accent' : 'ok'}>{fails ? `${fails} failed` : 'all passed'}</Badge>
          ) : undefined
        }
      >
        <SettingRow
          label="Check game files"
          description="Reads a few representative resources (the file index, one block of each main archive, a map, an operator, a weapon and optic, a sound bank, the animation sections) and says what fails and why. It runs in the background; the result goes into the report."
          testId="row-diagnostics-selftest"
        >
          {running && (
            <span className="font-mono text-xs text-muted" data-testid="selftest-progress">
              {running.total ? `${running.done} / ${running.total}` : 'Starting…'}
            </span>
          )}
          {running ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void invoke('assets:cancelSelfTest')}
              data-testid="selftest-cancel"
            >
              Cancel
            </Button>
          ) : (
            <Button size="sm" onClick={() => void runTest()} data-testid="selftest-run">
              Check game files
            </Button>
          )}
        </SettingRow>
        {shown.length > 0 && (
          <ul className="px-4 py-2" data-testid="selftest-checks">
            {shown.map((c) => (
              <li
                key={c.id}
                className="flex items-start gap-3 py-1 text-sm"
                data-testid="selftest-check"
                data-state={c.state}
              >
                <Badge tone={STATE_TONE[c.state]} className="mt-0.5 w-12 justify-center">
                  {c.state}
                </Badge>
                <span className="w-56 shrink-0 text-white">{c.label}</span>
                <span className="min-w-0 flex-1 break-words font-mono text-xs text-muted">
                  {c.detail}
                  {c.ms !== undefined ? <span className="text-slate"> · {c.ms} ms</span> : null}
                </span>
              </li>
            ))}
          </ul>
        )}
        {test?.cancelled && !running && <div className="px-4 text-sm text-slate">Cancelled.</div>}
      </SettingGroup>

      <SettingGroup
        title={`Fallbacks this session (${list.length})`}
        aside={
          list.length ? (
            <Button size="sm" variant="ghost" onClick={() => registry.clear()} data-testid="fallbacks-clear">
              Clear
            </Button>
          ) : undefined
        }
      >
        <div data-testid="fallbacks" data-count={list.length}>
          {list.length === 0 ? (
            <div className="px-4 py-3 text-sm text-slate">
              Nothing fell back: every model, clip, texture and sound loaded as the game draws it.
            </div>
          ) : (
            <ul className="px-4 py-2">
              {list.map((e) => (
                <li
                  key={`${e.area}|${e.item}|${e.fallback}`}
                  className={clsx('flex items-start gap-3 border-b border-white/[0.06] py-1.5 text-sm')}
                  data-testid="fallback"
                  title={formatFallback(e)}
                >
                  <Badge tone="warn" className="mt-0.5 shrink-0">
                    {e.area}
                  </Badge>
                  <span className="min-w-0 flex-1">
                    <span className="text-white">{e.item}</span>
                    <span className="text-muted"> → {e.fallback}</span>
                    {e.count > 1 && <span className="font-mono text-xs text-slate"> ×{e.count}</span>}
                    {e.reason && (
                      <span className="block break-words font-mono text-xs text-muted">{e.reason}</span>
                    )}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-slate">
                    {new Date(e.firstAt).toLocaleTimeString()}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </SettingGroup>
    </>
  );
}
