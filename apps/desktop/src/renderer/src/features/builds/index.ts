/**
 * Game files UI (unit 80): the Settings "Game files" section, the Steam QR login dialog and download
 * progress. Other features call these entry points.
 */
import { openSettings } from '../settings/store';

export { BuildsSection } from './BuildsSection';
export { cancelDepotLogin, DepotLoginHost, QrCode, requestDepotLogin } from './LoginDialog';
export { OodleDownload } from './OodleDownload';
export { fetchOodle, initDepot, refreshDepot, useDepot, useDepotStore } from './store';

/** Open Settings at the "Game files" section. */
export function openBuildsPanel(): void {
  openSettings('builds');
}
