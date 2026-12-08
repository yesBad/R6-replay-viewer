import { describe, expect, it } from 'vitest';
import {
  installedDepotsOf,
  parseAppManifest,
  parseVdf,
  steamLibrariesFromVdf,
  vdfGet,
  vdfString,
} from './vdf';

const LIBRARY_FOLDERS = `"libraryfolders"
{
\t"0"
\t{
\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"
\t\t"label"\t\t""
\t\t"contentid"\t\t"8507937082014093902"
\t\t"apps"
\t\t{
\t\t\t"218620"\t\t"37777815775"
\t\t\t"359550"\t\t"79973695525"
\t\t}
\t}
\t"1"
\t{
\t\t"path"\t\t"D:\\\\SteamLibrary"
\t\t"label"\t\t""
\t\t"apps"
\t\t{
\t\t\t"570"\t\t"77583215163"
\t\t}
\t}
}
`;

const LEGACY = `"LibraryFolders"
{
\t"TimeNextStatsReport"\t\t"1595283590"
\t"ContentStatsID"\t\t"-4536565632578932893"
\t"1"\t\t"E:\\\\Games\\\\Steam"
}`;

const MANIFEST = `"AppState"
{
\t"appid"\t\t"359550"
\t"Universe"\t\t"1"
\t"name"\t\t"Tom Clancy's Rainbow Six Siege"
\t"StateFlags"\t\t"4"
\t"installdir"\t\t"Tom Clancy's Rainbow Six Siege"
\t"buildid"\t\t"26619377"
\t"InstalledDepots"
\t{
\t\t"359551"
\t\t{
\t\t\t"manifest"\t\t"531256703915714247"
\t\t}
\t}
}`;

describe('vdf', () => {
  it('parses nested objects, escapes and empty values', () => {
    const v = parseVdf(LIBRARY_FOLDERS);
    expect(vdfString(v, 'libraryfolders', '0', 'path')).toBe('C:\\Program Files (x86)\\Steam');
    expect(vdfString(v, 'libraryfolders', '0', 'label')).toBe('');
    expect(vdfString(v, 'LIBRARYFOLDERS', '1', 'PATH')).toBe('D:\\SteamLibrary');
    expect(vdfGet(v, 'libraryfolders', '2')).toBeUndefined();
  });

  it('handles comments, bare tokens, conditionals, BOM and escaped quotes', () => {
    const v = parseVdf(
      '\uFEFF// header comment\n"root" {\n  key value // trailing\n  "q" "say \\"hi\\"" [$WIN32]\n  "nl" "a\\nb"\n  "empty" {}\n}',
    );
    expect(vdfString(v, 'root', 'key')).toBe('value');
    expect(vdfString(v, 'root', 'q')).toBe('say "hi"');
    expect(vdfString(v, 'root', 'nl')).toBe('a\nb');
    expect(vdfGet(v, 'root', 'empty')).toEqual({});
  });

  it('survives truncated input', () => {
    expect(() => parseVdf('"a" { "b" "c" "d"')).not.toThrow();
    expect(vdfString(parseVdf('"a" { "b" "c" "d"'), 'a', 'b')).toBe('c');
  });

  it('lists Steam libraries (current format) with their apps', () => {
    const libs = steamLibrariesFromVdf(LIBRARY_FOLDERS);
    expect(libs).toEqual([
      { path: 'C:\\Program Files (x86)\\Steam', apps: ['218620', '359550'] },
      { path: 'D:\\SteamLibrary', apps: ['570'] },
    ]);
  });

  it('lists Steam libraries (legacy format)', () => {
    expect(steamLibrariesFromVdf(LEGACY)).toEqual([{ path: 'E:\\Games\\Steam', apps: [] }]);
    expect(steamLibrariesFromVdf('garbage')).toEqual([]);
  });

  it('reads the Siege app manifest', () => {
    expect(parseAppManifest(MANIFEST)).toEqual({
      appId: '359550',
      installDir: "Tom Clancy's Rainbow Six Siege",
      buildId: '26619377',
      name: "Tom Clancy's Rainbow Six Siege",
      stateFlags: 4,
      installedDepots: { '359551': '531256703915714247' },
    });
    expect(parseAppManifest('"Other" {}')).toEqual({});
  });

  it('reads InstalledDepots (depot → manifest) and LastUpdated', () => {
    const acf = `"AppState"
{
	"appid"		"359550"
	"LastUpdated"		"1764111153"
	"InstalledDepots"
	{
		"359551"
		{
			"manifest"		"4626296325385318099"
			"size"		"52963963405"
		}
		"377237" { "manifest" "3411406870158493012" "size" "5700000" }
		"228989" { "manifest" "" }
		"bogus" { "manifest" "1" }
	}
}`;
    const m = parseAppManifest(acf);
    expect(m.installedDepots).toEqual({
      '359551': '4626296325385318099',
      '377237': '3411406870158493012',
    });
    expect(m.lastUpdated).toBe(1764111153);
    expect(installedDepotsOf(undefined)).toBeUndefined();
  });
});
