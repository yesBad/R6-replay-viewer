/**
 * Unit 124: is the install the build the app thinks it is? Compares what Steam says (appmanifest_359550.acf
 * `buildid` and `InstalledDepots` manifests) with the build catalog (`@r6/game-data`) and with what the app
 * inferred (`installIdentity`: the code from the catalog, or a guess from the newest replay). A content manifest
 * the catalog does not know, or a code newer than its newest, means a game build newer than this app: decoders
 * may fail silently (unit 123), so the report says so first.
 */
import {
  CATALOG_CHECKED,
  classifyCode,
  currentBuild,
  SIEGE_DEPOTS,
  type SteamBuildInfo,
  steamBuildForManifest,
} from '@r6/game-data';
import type { InstallIdentity } from './identity';

export interface BuildIdentityInput {
  /** appmanifest `buildid`. */
  buildId?: string;
  /** appmanifest `InstalledDepots`: depot → manifest. */
  manifests?: Record<string, string>;
  /** What the app inferred (`installIdentity`). */
  identity?: InstallIdentity;
  /** The replay being diagnosed, when there is one. */
  replay?: { code?: number; version?: string };
}

export type BuildIdentityStatus = 'ok' | 'mismatch' | 'newer' | 'unknown';

export interface BuildIdentityCheck {
  status: BuildIdentityStatus;
  /** One finding per line, most important first. */
  lines: string[];
}

const RANK: Record<BuildIdentityStatus, number> = { unknown: 0, ok: 1, mismatch: 2, newer: 3 };

function steamLabel(b: SteamBuildInfo): string {
  return [b.season, b.patch, `public ${b.from.slice(0, 10)}`].filter(Boolean).join(' ');
}

export function checkBuildIdentity(i: BuildIdentityInput): BuildIdentityCheck {
  let status: BuildIdentityStatus = 'unknown';
  const lines: string[] = [];
  const raise = (s: BuildIdentityStatus) => {
    if (RANK[s] > RANK[status]) status = s;
  };
  const content = i.manifests?.[SIEGE_DEPOTS.content];
  const newest = currentBuild();
  const id = i.identity;
  let steam: SteamBuildInfo | undefined;

  if (!content) {
    lines.push(
      i.buildId
        ? `Steam build id ${i.buildId}, but no content depot manifest in the appmanifest`
        : 'no Steam appmanifest (not a Steam install, or not found): the build is inferred from replays only',
    );
  } else {
    steam = steamBuildForManifest(SIEGE_DEPOTS.content, content);
    if (!steam) {
      raise('newer');
      lines.push(
        `content manifest ${content} is not in the build catalog (checked ${CATALOG_CHECKED}; newest known ` +
          `${newest.manifests[SIEGE_DEPOTS.content]}, ${steamLabel(newest)}): likely a game build newer than ` +
          'this app knows; update the app',
      );
    } else {
      raise('ok');
      const codes = steam.codes.length ? `codes ${steam.codes.join(', ')}` : 'no replay code known yet';
      lines.push(`content manifest ${content} = ${steamLabel(steam)} (${codes})`);
      if (steam !== newest)
        lines.push(
          `an older Steam build than the newest known (${newest.manifests[SIEGE_DEPOTS.content]}, ${steamLabel(newest)})`,
        );
      const support = i.manifests?.[SIEGE_DEPOTS.support];
      const want = steam.manifests[SIEGE_DEPOTS.support];
      if (support && want && support !== want) {
        raise('mismatch');
        lines.push(
          `support depot manifest ${support} differs from this build's ${want} (a partly updated install?)`,
        );
      }
    }
  }

  if (id?.code) {
    const how = id.codeFrom === 'catalog' ? 'from the catalog' : 'guessed from the newest replay';
    const c = classifyCode(id.code);
    if (steam?.codes.length && !steam.codes.includes(id.code)) {
      raise('mismatch');
      lines.push(
        `the app uses code ${id.code} (${how}), but the install's manifest is build ${steam.codes.join(', ')}`,
      );
    } else if (c.status === 'newer') {
      raise('newer');
      lines.push(
        `code ${id.code} (${how}) is newer than the catalog's newest code ${c.newestKnown.code}: update the app`,
      );
    } else lines.push(`the app uses code ${id.code} (${how})${id.season ? `, season ${id.season}` : ''}`);
  } else if (content)
    lines.push(
      `the app could not tell the install's replay code${id?.season ? ` (season ${id.season})` : ''}`,
    );

  const r = i.replay;
  if (r?.code) {
    const installCodes = steam?.codes.length ? steam.codes : id?.code ? [id.code] : [];
    if (installCodes.length && !installCodes.includes(r.code)) {
      raise('mismatch');
      lines.push(
        `this replay is build ${r.code}${r.version ? ` (${r.version})` : ''}; the install is ${installCodes.join(', ')}`,
      );
    }
    if (classifyCode(r.code).status === 'newer') {
      raise('newer');
      lines.push(`this replay's code ${r.code} is newer than every build the catalog knows`);
    }
  }
  if (i.buildId && content) lines.push(`Steam build id ${i.buildId}`);
  return { status, lines };
}

/** `Build identity: <status>` plus its findings, for the report. */
export function formatBuildIdentity(c: BuildIdentityCheck): string[] {
  const head: Record<BuildIdentityStatus, string> = {
    ok: 'ok',
    mismatch: 'MISMATCH',
    newer: 'NEWER THAN THE APP KNOWS',
    unknown: 'unknown',
  };
  return [`Build identity: ${head[c.status]}`, ...c.lines.map((l) => `  - ${l}`)];
}
