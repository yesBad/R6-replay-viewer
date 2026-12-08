/**
 * DepotDownloader output → `DepotLine` (unit 72).
 *
 * The patterns match the console wording of DepotDownloader 3.4.0 (ContentDownloader.cs, Steam3Session.cs and
 * Program.cs on https://github.com/SteamRE/DepotDownloader, read for wording only; no code is copied). Several
 * messages are written with `Console.Write` and land on one line (`Connecting to Steam3... Done!`,
 * `Retrying Steam3 connection (TryAnotherCM)...Lost connection to Steam. Reconnecting`), so the error checks
 * search the whole line instead of anchoring at its start.
 */

import type { DepotLine } from '../contracts';

type DepotError = Extract<DepotLine, { kind: 'error' }>;
type ErrorCode = DepotError['code'];

/** First line of every QR block. */
export const QR_START = 'Use the Steam Mobile App to sign in with this QR code:';
/** Printed before each rotated QR block (which then repeats `QR_START`). */
export const QR_CHANGED = 'The QR code has changed:';

/** Overall percentage and the file just finished: `{0,6:#00.00}% {1}` (the decimal mark follows the culture). */
const PROGRESS = /^\s*(\d{1,3}(?:[.,]\d+)?)%\s+(.+?)\s*$/;
const PROCESSING_DEPOT = /^Processing depot (\d+)\b/;
const DOWNLOADING_DEPOT = /^Downloading depot (\d+)(?: manifest)?\s*$/;
const MANIFEST = /^Manifest (\d+)(?: \((.+)\))?\s*$/;
const ALREADY_HAVE_MANIFEST = /^Already have manifest (\d+) for depot (\d+)/;
const DEPOT_DONE = /^Depot (\d+) - Downloaded (\d+) bytes(?: \((\d+) bytes uncompressed\))?/;
const TOTAL = /^Total downloaded: (\d+) bytes(?: \((\d+) bytes uncompressed\))?(?: from (\d+) depots?)?/;
const LOGIN_OK = /Success! Next time you can login with -username (\S+) -remember-password/;
/** `Got depot key for 359551 result: OK` — anything but OK means the account may not decrypt the depot. */
const DEPOT_KEY = /^Got depot key for (\d+) result: (\w+)/;
/** `Got manifest request code for depot … result: 0` — 0 means Steam refused to hand out the manifest. */
const REQUEST_CODE = /^Got manifest request code for depot .* result: (\d+)\s*$/;

/**
 * Error wording → code. Order matters: the first match wins. Retries that DepotDownloader recovers from on its
 * own (`Connection to Steam failed. Trying again`, `Lost connection to Steam. Reconnecting`,
 * `Connection timeout … Retrying.`, chunk errors it retries on another server) are not errors and stay `text`.
 */
const ERRORS: ReadonlyArray<readonly [RegExp, ErrorCode]> = [
  [/is not available from this account/, 'notAvailable'],
  [/^Depot \d+ not listed for app \d+/, 'notAvailable'],
  [/^Encountered 40[13] for (?:depot manifest|chunk)\b/, 'accessDenied'],
  [/^No valid depot key for \d+/, 'accessDenied'],
  [/^Insufficient privileges to get access token/, 'accessDenied'],
  [/^Error: Password was invalid for branch/, 'accessDenied'],
  [/^Encountered 404 for depot manifest/, 'manifest'],
  [/Unable to download manifest \d+ for depot \d+/, 'manifest'],
  [/^No manifest request code was returned/, 'manifest'],
  [/^Encountered (?:unexpected )?error downloading (?:depot )?manifest/, 'manifest'],
  [/^Depot \d+ missing public subsection or manifest section/, 'manifest'],
  [/^Unable to locate manifest ID/, 'manifest'],
  [/^Branch .* was not found/, 'manifest'],
  [/^Couldn't find any depots to download/, 'manifest'],
  [/Failed to authenticate with Steam/, 'login'],
  [/Unable to login to Steam3/, 'login'],
  [/Unable to get steam3 credentials/, 'login'],
  [/InitializeSteam failed/, 'login'],
  [/Access token was rejected/, 'login'],
  [/has stored credentials\. Did you forget to specify -remember-password/, 'login'],
  [/This account is protected by Steam Guard/, 'login'],
  [/Please enter (?:your 2 factor auth code|the authentication code)/, 'login'],
  [/^Enter account password for/, 'login'],
  [/Unable to get license list/, 'login'],
  [/Could not connect to Steam after \d+ tries/, 'network'],
  [/^Failed to find any server with chunk/, 'network'],
  [/^Unable to connect to Steam/, 'network'],
  [/^Error: /, 'other'],
  [/^Warning: Unable to load filelist/, 'other'],
  [/^Argument #\d+ .* was not used\./, 'other'],
  [/^Download failed to due to an unhandled exception/, 'other'],
  [/^Download failed due to an unhandled exception/, 'other'],
  [/^App \d+ was not completely downloaded/, 'other'],
  [/^Failed to (?:allocate|resize) file/, 'other'],
];

function num(s: string | undefined): number | undefined {
  return s === undefined ? undefined : Number(s);
}

/** Classify one line of DepotDownloader output (stdout or stderr, without its line terminator). */
export function parseDepotLine(raw: string): DepotLine {
  const line = raw.replace(/[\r\n]+$/, '');
  const t = line.trim();

  if (t === QR_START) return { kind: 'qrStart', changed: false };
  if (t === QR_CHANGED) return { kind: 'qrStart', changed: true };

  const ok = LOGIN_OK.exec(t);
  if (ok) return { kind: 'loginOk', username: ok[1] };

  let m = PROGRESS.exec(line);
  if (m?.[1] && m[2]) {
    const percent = Number(m[1].replace(',', '.'));
    if (percent <= 100) return { kind: 'progress', percent, file: m[2] };
  }
  m = PROCESSING_DEPOT.exec(t) ?? DOWNLOADING_DEPOT.exec(t);
  if (m?.[1]) return { kind: 'depot', depotId: m[1] };
  m = MANIFEST.exec(t);
  if (m?.[1])
    return m[2] ? { kind: 'manifest', manifestId: m[1], date: m[2] } : { kind: 'manifest', manifestId: m[1] };
  m = ALREADY_HAVE_MANIFEST.exec(t);
  if (m?.[1]) return { kind: 'manifest', manifestId: m[1] };
  m = DEPOT_DONE.exec(t);
  if (m?.[1] && m[2]) {
    const u = num(m[3]);
    return u === undefined
      ? { kind: 'depotDone', depotId: m[1], bytes: Number(m[2]) }
      : { kind: 'depotDone', depotId: m[1], bytes: Number(m[2]), uncompressed: u };
  }
  m = TOTAL.exec(t);
  if (m?.[1]) {
    const out: Extract<DepotLine, { kind: 'total' }> = { kind: 'total', bytes: Number(m[1]) };
    const u = num(m[2]);
    const d = num(m[3]);
    if (u !== undefined) out.uncompressed = u;
    if (d !== undefined) out.depots = d;
    return out;
  }
  m = DEPOT_KEY.exec(t);
  if (m?.[2] && m[2] !== 'OK') return { kind: 'error', code: 'accessDenied', message: t };
  m = REQUEST_CODE.exec(t);
  if (m?.[1] === '0') return { kind: 'error', code: 'manifest', message: t };

  for (const [re, code] of ERRORS) {
    if (re.test(t)) return { kind: 'error', code, message: t };
  }
  return { kind: 'text', text: line };
}

/** Replace every occurrence of `username` in `text` with `<user>` (for anything the app writes to a log). */
export function redactUsername(text: string, username: string | undefined): string {
  if (!username) return text;
  // Case-insensitive: Steam may print the account name in a different case than the one configured.
  const re = new RegExp(username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  return text.replace(re, '<user>');
}
