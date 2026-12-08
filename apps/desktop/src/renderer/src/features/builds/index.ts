/**
 * Game files UI (unit 80 — STUB, filled in by unit 80): the Settings "Game files" section, the Steam QR login
 * dialog and download progress. Other features call these entry points.
 */

/** Open Settings at the "Game files" section. */
export function openBuildsPanel(): void {}

/** Show the Steam QR login dialog; resolves true when DepotDownloader remembered a login. */
export async function requestDepotLogin(): Promise<boolean> {
  return false;
}
