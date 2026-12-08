/**
 * DepotDownloader command lines (unit 72). Flags as DepotDownloader 3.4.0 documents them (`--help`). There is no
 * password parameter on purpose: login is a QR code (`qr`) or a remembered token (`username` +
 * `rememberPassword`).
 */

type Id = string | number | bigint;

export interface DepotArgsOptions {
  /** Steam app id (359550 for Siege). */
  app: Id;
  /** One depot or several. Always pass it for Siege: without it DepotDownloader walks the redistributable depots. */
  depot?: Id | Id[];
  /** Manifest per depot, in the same order (one id for every depot). Omitted = the live manifest. */
  manifest?: Id | Id[];
  /** Remembered login. Mutually exclusive with `qr`. */
  username?: string;
  /** Log in with a QR code scanned by the Steam mobile app. */
  qr?: boolean;
  /** Store / use the login token (needs `username` or `qr`). */
  rememberPassword?: boolean;
  dir?: string;
  /** Text file with one path per line (or `regex:<pattern>`). */
  filelist?: string;
  /** Write `manifest_<depot>_<manifest>.txt` listings instead of downloading content. */
  manifestOnly?: boolean;
  /** Checksum files already on disk. */
  validate?: boolean;
  maxDownloads?: number;
  /** 32-bit logon id; distinct per concurrent instance on one account. */
  loginId?: number;
}

const list = (v: Id | Id[] | undefined): string[] =>
  v === undefined ? [] : (Array.isArray(v) ? v : [v]).map((x) => String(x));

/** Build an argument vector for DepotDownloader; throws on combinations DepotDownloader itself rejects. */
export function buildDepotArgs(o: DepotArgsOptions): string[] {
  const depots = list(o.depot);
  const manifests = list(o.manifest);
  for (const id of [String(o.app), ...depots, ...manifests]) {
    if (!/^\d+$/.test(id)) throw new Error(`DepotDownloader ids are decimal numbers, got "${id}"`);
  }
  if (manifests.length > 0 && manifests.length !== depots.length) {
    throw new Error('DepotDownloader needs one -manifest id for every -depot');
  }
  if (o.qr && o.username) throw new Error('DepotDownloader -qr can not be used with -username');
  if (o.rememberPassword && !o.qr && !o.username) {
    throw new Error('DepotDownloader -remember-password needs -username or -qr');
  }
  if (
    o.username !== undefined &&
    (o.username === '' || /\s/.test(o.username) || o.username.startsWith('-'))
  ) {
    throw new Error('DepotDownloader username is empty or not a single word');
  }
  if (o.maxDownloads !== undefined && !(Number.isInteger(o.maxDownloads) && o.maxDownloads > 0)) {
    throw new Error(`DepotDownloader -max-downloads must be a positive integer, got ${o.maxDownloads}`);
  }
  if (
    o.loginId !== undefined &&
    !(Number.isInteger(o.loginId) && o.loginId >= 0 && o.loginId <= 0xffffffff)
  ) {
    throw new Error(`DepotDownloader -loginid must be a 32-bit unsigned integer, got ${o.loginId}`);
  }

  const a = ['-app', String(o.app)];
  if (depots.length > 0) a.push('-depot', ...depots);
  if (manifests.length > 0) a.push('-manifest', ...manifests);
  if (o.username) a.push('-username', o.username);
  if (o.qr) a.push('-qr');
  if (o.rememberPassword) a.push('-remember-password');
  if (o.dir) a.push('-dir', o.dir);
  if (o.filelist) a.push('-filelist', o.filelist);
  if (o.manifestOnly) a.push('-manifest-only');
  if (o.validate) a.push('-validate');
  if (o.maxDownloads !== undefined) a.push('-max-downloads', String(o.maxDownloads));
  if (o.loginId !== undefined) a.push('-loginid', String(o.loginId));
  return a;
}
