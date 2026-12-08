/**
 * Steam QR sign-in: `requestDepotLogin()` opens the dialog and starts `depot:login`. DepotDownloader prints a
 * QR that Steam rotates about every 30 s; each `depot:qr` replaces the code shown. The dialog closes when
 * `depot:login` resolves (signed in → true; cancelled → false). A failed login stays open with the reason
 * and a retry. Login is QR only: there is no password field anywhere.
 *
 * The dialog can be requested from any screen (the library and loading screens ask for it when a replay
 * needs a download), so it renders in its own small React root unless a `<DepotLoginHost/>` is mounted.
 */
import type { DepotQrPrompt } from '@r6/shared';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { useSettingsStore } from '../../data';
import { Button, Modal, Spinner } from '../../ui';
import { MotionConfig } from '../../ui/motion';
import { errorText, QR_QUIET, qrExpiry, qrPath, qrScale, qrSize } from './model';
import { applyLogin, initDepot, useDepotStore } from './store';
import { depotInvoke } from './transport';

// ─────────────── flow ───────────────

let pending: Promise<boolean> | undefined;
let resolvePending: ((ok: boolean) => void) | undefined;
/** Bumped on every start / cancel, so a late `depot:login` answer of an abandoned attempt is ignored. */
let attempt = 0;

function setDialog(d: Partial<ReturnType<typeof useDepotStore.getState>['dialog']>): void {
  useDepotStore.setState((s) => ({ dialog: { ...s.dialog, ...d } }));
}

function finish(ok: boolean): void {
  attempt++;
  useDepotStore.setState({ dialog: { open: false, phase: 'starting' }, qr: undefined, loginActive: false });
  const r = resolvePending;
  pending = undefined;
  resolvePending = undefined;
  r?.(ok);
}

async function startAttempt(): Promise<void> {
  const my = ++attempt;
  applyLogin({ state: 'pending' });
  useDepotStore.setState({ dialog: { open: true, phase: 'starting' }, qr: undefined, loginActive: true });
  try {
    const login = await depotInvoke('depot:login');
    if (my !== attempt) return;
    useDepotStore.setState({ loginActive: false });
    applyLogin(login);
    if (login.state === 'remembered') finish(true);
    else if (login.state === 'error')
      setDialog({ phase: 'error', error: login.error ?? 'Steam did not accept the sign-in.' });
    else finish(false);
  } catch (e) {
    if (my !== attempt) return;
    useDepotStore.setState({ loginActive: false });
    const error = errorText(e);
    applyLogin({ state: 'error', error });
    setDialog({ phase: 'error', error });
  }
}

/**
 * Show the Steam QR sign-in dialog; resolves true when DepotDownloader remembered a login, false when the
 * user cancelled or closed it after an error. Concurrent calls share one dialog. Resolves true at once when
 * a login is already remembered.
 */
export function requestDepotLogin(): Promise<boolean> {
  initDepot();
  if (pending) return pending;
  if (useDepotStore.getState().login?.state === 'remembered') return Promise.resolve(true);
  ensureLoginHost();
  pending = new Promise<boolean>((res) => {
    resolvePending = res;
  });
  const p = pending;
  void startAttempt();
  return p;
}

/** Cancel the QR login in progress (`depot:cancelLogin`) and close the dialog. */
export function cancelDepotLogin(): void {
  const { dialog } = useDepotStore.getState();
  if (!dialog.open) return;
  if (dialog.phase !== 'error') {
    void depotInvoke('depot:cancelLogin').catch((e) => console.warn('[builds] cancelLogin', errorText(e)));
    if (useDepotStore.getState().login?.state === 'pending') applyLogin({ state: 'none' });
  }
  finish(false);
}

export function retryDepotLogin(): void {
  void startAttempt();
}

/** Test helper. */
export function resetLoginForTest(): void {
  attempt++;
  pending = undefined;
  resolvePending = undefined;
}

// ─────────────── host ───────────────

let hosts = 0;
let ownRoot = false;

/** Mount a dialog host in its own root when no `<DepotLoginHost/>` is rendered. */
function ensureLoginHost(): void {
  if (hosts > 0 || ownRoot || typeof document === 'undefined') return;
  ownRoot = true;
  const el = document.createElement('div');
  el.dataset.testid = 'depot-login-root';
  document.body.appendChild(el);
  createRoot(el).render(<OwnRootHost />);
}

function OwnRootHost() {
  const reduced = useSettingsStore((s) => s.settings.ui.reducedMotion);
  return (
    <MotionConfig reducedMotion={reduced ? 'always' : 'user'}>
      <LoginDialogView />
    </MotionConfig>
  );
}

/** Renders the login dialog here (tests, or a screen that wants it in its own tree). */
export function DepotLoginHost() {
  useEffect(() => {
    hosts++;
    return () => {
      hosts--;
    };
  }, []);
  return ownRoot ? null : <LoginDialogView />;
}

// ─────────────── view ───────────────

/** A QR code drawn from its modules: whole-pixel modules, crisp edges, black on white with a 4-module quiet zone. */
export function QrCode({ modules, size = 264 }: { modules: readonly (readonly boolean[])[]; size?: number }) {
  const n = qrSize(modules);
  const total = n + 2 * QR_QUIET;
  const px = total * qrScale(n, size);
  return (
    <svg
      width={px}
      height={px}
      viewBox={`0 0 ${total} ${total}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="Steam sign-in QR code"
      data-testid="depot-qr"
      data-modules={n}
      className="block"
    >
      <rect width={total} height={total} fill="#FFFFFF" />
      <path d={qrPath(modules)} fill="#000000" />
    </svg>
  );
}

function useNow(active: boolean, ms = 250): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return now;
}

function Countdown({ qr }: { qr: { prompt: DepotQrPrompt; receivedAt: number } }) {
  // The clock ticks every 250 ms: never count from before the prompt arrived.
  const now = Math.max(useNow(true), qr.receivedAt);
  const left = Math.max(0, Math.ceil((qrExpiry(qr.prompt.expiresAt, qr.receivedAt) - now) / 1000));
  return (
    <span className="font-mono text-xs uppercase tracking-wider text-slate" data-testid="depot-qr-countdown">
      {left > 0 ? (
        <>
          New code in <span className="font-num text-sm text-white">{left}</span> s
        </>
      ) : (
        'Waiting for a new code…'
      )}
    </span>
  );
}

const STEPS = [
  'Open the Steam app on your phone',
  'Tap Steam Guard',
  'Tap the QR scanner and scan this code',
];

export function LoginDialogView() {
  const dialog = useDepotStore((s) => s.dialog);
  const qr = useDepotStore((s) => s.qr);
  const blocked = useDepotStore((s) => s.blocked);
  const showQr = dialog.phase === 'scan' && !!qr;
  return (
    <Modal
      open={dialog.open}
      title="Sign in with Steam"
      onClose={cancelDepotLogin}
      testId="depot-login"
      className="w-[640px]"
      actions={
        dialog.phase === 'error' ? (
          <>
            <Button variant="ghost" sound="back" onClick={cancelDepotLogin} data-testid="depot-login-close">
              Close
            </Button>
            <Button variant="primary" onClick={retryDepotLogin} data-testid="depot-login-retry">
              Try again
            </Button>
          </>
        ) : (
          <Button variant="ghost" sound="back" onClick={cancelDepotLogin} data-testid="depot-login-cancel">
            Cancel
          </Button>
        )
      }
    >
      <div className="flex gap-6" data-testid="depot-login-body" data-phase={dialog.phase}>
        <div className="flex h-[264px] w-[264px] shrink-0 items-center justify-center border border-border bg-black/30">
          {showQr && qr ? (
            <QrCode key={qr.prompt.promptId} modules={qr.prompt.modules} />
          ) : dialog.phase === 'error' ? (
            <span className="px-6 text-center font-display text-xl font-bold uppercase text-accent">
              Sign-in failed
            </span>
          ) : (
            <div className="flex flex-col items-center gap-3 text-xs uppercase tracking-wider text-slate">
              <Spinner size={20} />
              Asking Steam for a code…
            </div>
          )}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-4">
          <div className="font-mono text-[11px] uppercase tracking-[0.18em] text-slate">
            Steam app → Steam Guard → scan
          </div>
          <ol className="flex flex-col gap-2">
            {STEPS.map((s, i) => (
              <li key={s} className="flex gap-3 text-sm text-white">
                <span className="flex h-5 w-5 shrink-0 items-center justify-center bg-accent font-num text-xs font-semibold">
                  {i + 1}
                </span>
                {s}
              </li>
            ))}
          </ol>
          {dialog.phase === 'error' ? (
            <p className="text-sm text-accent" data-testid="depot-login-error">
              {dialog.error}
            </p>
          ) : blocked ? (
            <p className="text-sm text-accent" data-testid="depot-login-blocked">
              The QR code cannot reach this window: {blocked}
            </p>
          ) : (
            <p className="text-xs leading-relaxed text-muted">
              Steam does not let anonymous accounts download Siege, so DepotDownloader signs in with your
              Steam account. The viewer never asks for or sees your password; Steam keeps a sign-in token for
              later downloads.
            </p>
          )}
          {showQr && qr && <Countdown qr={qr} />}
        </div>
      </div>
    </Modal>
  );
}
