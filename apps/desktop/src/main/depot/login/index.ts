/**
 * Steam login by QR code (unit 75). The app never asks for or sees a password.
 *
 * Runs DepotDownloader with `-qr -remember-password` and a cheap `-manifest-only` of the support depot (377237)
 * into a temp folder. Each QR code (and every ~30 s rotation) is relayed through `onQr`; the user scans it with
 * the Steam mobile app. On `Success! Next time you can login with -username <name> …` the username is known and
 * DepotDownloader has remembered the token; the run is then given `settleMs` to finish on its own (it may stall
 * after a QR login, see BRIEF-PHASE5) before it is stopped.
 */
import type { DepotQrPrompt } from '@r6/shared';
import type { DepotRunResult, DepotToolApi } from '../contracts';

export const SIEGE_APP = '359550';
export const SUPPORT_DEPOT = '377237';

export interface QrLoginOptions {
  tool: string;
  runDepot: DepotToolApi['runDepot'];
  /** Empty temp folder for the `-manifest-only` output. */
  tempDir: string;
  loginId: number;
  /** User cancel (`depot:cancelLogin`). */
  signal: AbortSignal;
  onQr(prompt: DepotQrPrompt): void;
  /** How long a run may continue after the login succeeded before it is stopped (default 20 s). */
  settleMs?: number;
  log?(msg: string): void;
}

export interface QrLoginResult {
  username?: string;
  cancelled: boolean;
  error?: string;
}

export function qrLoginArgs(tempDir: string, loginId: number): string[] {
  return [
    '-app',
    SIEGE_APP,
    '-depot',
    SUPPORT_DEPOT,
    '-qr',
    '-remember-password',
    '-manifest-only',
    '-dir',
    tempDir,
    '-loginid',
    String(loginId),
  ];
}

export async function runQrLogin(o: QrLoginOptions): Promise<QrLoginResult> {
  const stop = new AbortController();
  const onUserAbort = () => stop.abort(o.signal.reason);
  if (o.signal.aborted) return { cancelled: true };
  o.signal.addEventListener('abort', onUserAbort, { once: true });
  let username: string | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const loggedIn = (name: string | undefined) => {
    if (name) username = name;
    if (settle) return;
    o.log?.('QR login succeeded; waiting for DepotDownloader to finish');
    settle = setTimeout(() => stop.abort(new Error('login settled')), o.settleMs ?? 20_000);
  };
  let result: DepotRunResult;
  try {
    result = await o.runDepot(o.tool, qrLoginArgs(o.tempDir, o.loginId), {
      signal: stop.signal,
      onQr: (p) => {
        if (!stop.signal.aborted) o.onQr(p);
      },
      onLine: (line) => {
        if (line.kind === 'loginOk') loggedIn(line.username);
      },
    });
  } catch (e) {
    if (username) return { username, cancelled: false };
    if (o.signal.aborted) return { cancelled: true };
    return { cancelled: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    if (settle) clearTimeout(settle);
    o.signal.removeEventListener('abort', onUserAbort);
  }
  username ??= result.username;
  if (username) return { username, cancelled: false };
  if (o.signal.aborted) return { cancelled: true };
  if (settle)
    return { cancelled: false, error: 'Steam login succeeded but DepotDownloader did not name the account' };
  const why = result.error?.message ?? `DepotDownloader exited with code ${result.exitCode ?? 'unknown'}`;
  return { cancelled: false, error: `Steam login did not complete: ${why}` };
}
