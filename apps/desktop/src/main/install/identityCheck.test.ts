import { GAME_BUILDS, SIEGE_DEPOTS, STEAM_BUILDS } from '@r6/game-data';
import { describe, expect, it } from 'vitest';
import { checkBuildIdentity, formatBuildIdentity } from './identityCheck';

const C = SIEGE_DEPOTS.content;
const S = SIEGE_DEPOTS.support;
/** A Steam build of the catalog with a replay code and a support manifest. */
const paired = STEAM_BUILDS.find((b) => b.codes.length && b.manifests[S]);
const newestCode = GAME_BUILDS[0]?.code ?? 0;

describe('checkBuildIdentity (unit 124)', () => {
  it('a known manifest whose code the app took from the catalog is ok', () => {
    if (!paired) throw new Error('catalog without a paired build');
    const code = paired.codes[0] as number;
    const c = checkBuildIdentity({
      buildId: '12345',
      manifests: { ...paired.manifests },
      identity: { code, codeFrom: 'catalog', season: paired.season },
      replay: { code },
    });
    expect(c.status).toBe('ok');
    expect(c.lines[0]).toContain(`content manifest ${paired.manifests[C]} = `);
    expect(c.lines.some((l) => l.includes(`the app uses code ${code} (from the catalog)`))).toBe(true);
    expect(c.lines.at(-1)).toBe('Steam build id 12345');
  });

  it('a manifest the catalog lacks is a newer build than the app knows', () => {
    const c = checkBuildIdentity({ manifests: { [C]: '1111222233334444555' } });
    expect(c.status).toBe('newer');
    expect(c.lines[0]).toMatch(/not in the build catalog .*update the app/);
    expect(formatBuildIdentity(c)[0]).toBe('Build identity: NEWER THAN THE APP KNOWS');
  });

  it('a code guessed from a replay that the manifest contradicts is a mismatch', () => {
    if (!paired) throw new Error('catalog without a paired build');
    const other = GAME_BUILDS.find((b) => !paired.codes.includes(b.code))?.code as number;
    const c = checkBuildIdentity({
      manifests: { [C]: paired.manifests[C] as string },
      identity: { code: other, codeFrom: 'replay' },
    });
    expect(c.status).toBe('mismatch');
    expect(c.lines.some((l) => l.includes(`code ${other} (guessed from the newest replay)`))).toBe(true);
  });

  it('a code newer than the catalog is flagged, a replay of another build too', () => {
    const c = checkBuildIdentity({ identity: { code: newestCode + 1000, codeFrom: 'replay' } });
    expect(c.status).toBe('newer');
    expect(c.lines.some((l) => l.includes("newer than the catalog's newest code"))).toBe(true);
    const r = checkBuildIdentity({
      identity: { code: newestCode, codeFrom: 'replay' },
      replay: { code: 1, version: 'Y1S1' },
    });
    expect(r.status).toBe('mismatch');
    expect(r.lines.some((l) => l.startsWith('this replay is build 1 (Y1S1)'))).toBe(true);
  });

  it('a support manifest of another build is a mismatch', () => {
    if (!paired) throw new Error('catalog without a paired build');
    const c = checkBuildIdentity({ manifests: { [C]: paired.manifests[C] as string, [S]: '42' } });
    expect(c.status).toBe('mismatch');
    expect(c.lines.some((l) => l.startsWith('support depot manifest 42 differs'))).toBe(true);
  });

  it('without an appmanifest the status is unknown', () => {
    const c = checkBuildIdentity({});
    expect(c.status).toBe('unknown');
    expect(c.lines[0]).toMatch(/no Steam appmanifest/);
  });
});
