/**
 * "Download Oodle from Steam": shown in the Oodle picker when no oo2core DLL is on this PC. Main downloads
 * that one file from a free-to-play Steam game (Destiny 2's depot) with the remembered Steam login, keeps it in
 * the app's data folder and registers it with the asset service. Without a login it opens the QR dialog first.
 */
import { Badge, Button, Spinner } from '../../ui';
import { requestDepotLogin } from './LoginDialog';
import { fetchOodle, initDepot, useDepotStore } from './store';

export function OodleDownload({
  testId = 'oodle-download',
  onDone,
}: {
  testId?: string;
  /** Called after a successful download (e.g. to refresh the asset status). */
  onDone?: () => void;
}) {
  initDepot();
  const oodle = useDepotStore((s) => s.oodle);
  const busy = oodle?.state === 'downloading';

  const start = async () => {
    let st = await fetchOodle();
    if (st.state === 'error' && st.needsLogin && (await requestDepotLogin())) st = await fetchOodle();
    if (st.state === 'done') onDone?.();
  };

  return (
    <div className="flex flex-col gap-2 border border-border px-3 py-3" data-testid={testId}>
      <div className="flex items-center gap-3">
        <span className="min-w-0 flex-1 text-sm text-muted">
          No DLL on this PC? The app can download <span className="font-mono">oo2core_9_win64.dll</span> (0.6
          MB) from Destiny 2's Steam depot. It is free to play: Steam adds it to your library, nothing is
          installed. Needs a Steam sign-in (QR code).
        </span>
        {oodle?.state === 'done' && <Badge tone="ok">Downloaded</Badge>}
        <Button
          size="sm"
          variant="primary"
          disabled={busy}
          onClick={() => void start()}
          data-testid={`${testId}-start`}
        >
          {busy ? <Spinner size={12} /> : null} {busy ? 'Downloading…' : 'Download from Steam'}
        </Button>
      </div>
      {oodle?.state === 'done' && oodle.path && (
        <div className="truncate font-mono text-[11px] text-slate" title={oodle.path}>
          {oodle.path}
          {oodle.source ? ` · ${oodle.source}` : ''}
        </div>
      )}
      {oodle?.state === 'error' && oodle.error && (
        <div className="text-xs text-accent" data-testid={`${testId}-error`}>
          {oodle.error}
        </div>
      )}
    </div>
  );
}
