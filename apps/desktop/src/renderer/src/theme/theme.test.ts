import type { AssetManifest } from '@r6/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyTeamColors,
  fontFamilyAliases,
  hubVideoCandidates,
  KNOWN_HUB_VIDEOS,
  loadGameFonts,
  parseHex,
  readableInk,
  resetGameFontsForTest,
  sameColor,
  TEAM_SWATCHES,
  TOKENS,
} from './index';

describe('colour helpers', () => {
  it('parses hex colours', () => {
    expect(parseHex('#2499FF')).toEqual([0x24, 0x99, 0xff]);
    expect(parseHex('fff')).toEqual([255, 255, 255]);
    expect(parseHex('red')).toBeUndefined();
  });
  it('picks a readable ink', () => {
    expect(readableInk('#F2F4F7')).toBe(TOKENS.bg);
    expect(readableInk('#FFC113')).toBe(TOKENS.bg);
    expect(readableInk('#0A3550')).toBe('#ffffff');
    expect(readableInk('#9D5CF6')).toBe('#ffffff');
  });
  it('compares colours case-insensitively', () => {
    expect(sameColor('#2499ff', '#2499FF')).toBe(true);
    expect(sameColor('#2499ff', undefined)).toBe(false);
  });
  it('offers the in-game swatch set with the verified Siege hex values', () => {
    expect(TEAM_SWATCHES.map((s) => s.id)).toEqual([
      'blue',
      'orange',
      'red',
      'purple',
      'green',
      'yellow',
      'lightBlue',
      'pink',
      'white',
    ]);
    expect(TEAM_SWATCHES[0].color).toBe('#2499FF');
    expect(TEAM_SWATCHES[1].color).toBe('#F58223');
  });
  it('applies team colours and inks as CSS variables', () => {
    applyTeamColors(['#9D5CF6', '#F2F4F7']);
    const s = document.documentElement.style;
    expect(s.getPropertyValue('--team-a')).toBe('#9D5CF6');
    expect(s.getPropertyValue('--team-b-ink')).toBe(TOKENS.bg);
    expect(s.getPropertyValue('--team-a-ink')).toBe('#ffffff');
  });
});

describe('hub videos', () => {
  it('probes only known clip names (newest first), remembered one first', () => {
    const list = hubVideoCandidates();
    expect(list).toEqual([...KNOWN_HUB_VIDEOS]);
    expect(list[0]).toBe('videos/ui/y11s3_hub_core_playgo.webm');
    const pref = hubVideoCandidates('videos/ui/y10s4_hub_core_playgo.webm');
    expect(pref[0]).toBe('videos/ui/y10s4_hub_core_playgo.webm');
    expect(pref.filter((p) => p === pref[0])).toHaveLength(1);
    // never anything outside videos/*.webm
    expect(hubVideoCandidates('../datapc64.forge')[0]).toBe(list[0]);
  });

  it('prefers the install listing, newest season and core clips first', () => {
    const listed = [
      'videos/ui/y10s2_hub_dualfront.webm',
      'videos\\ui\\y12s1_hub_core_playgo.webm',
      'videos/ui/y11s3_hub_bundle_kali_laolin.webm',
      'videos/ui/y11s3_hub_core_playgo.webm',
      'videos/bootflow/y10s4_bootflow_logo.webm',
      'datapc64.forge',
    ];
    expect(hubVideoCandidates('videos/ui/y10s2_hub_dualfront.webm', listed)).toEqual([
      'videos/ui/y12s1_hub_core_playgo.webm',
      'videos/ui/y11s3_hub_core_playgo.webm',
      'videos/ui/y11s3_hub_bundle_kali_laolin.webm',
      'videos/ui/y10s2_hub_dualfront.webm',
    ]);
    expect(hubVideoCandidates(undefined, [])).toEqual([...KNOWN_HUB_VIDEOS]);
  });
});

describe('game fonts', () => {
  afterEach(() => {
    resetGameFontsForTest();
    vi.unstubAllGlobals();
  });

  it('derives the CSS family names from extracted font names', () => {
    expect(fontFamilyAliases('ScoutCond')).toEqual(['ScoutCond']);
    expect(fontFamilyAliases('Scout Cond')).toEqual(['Scout Cond', 'ScoutCond']);
    expect(fontFamilyAliases('ScoutCond-Bold')).toEqual(['ScoutCond-Bold', 'ScoutCond']);
    expect(fontFamilyAliases('ScoutCondMonoNum')).toEqual(['ScoutCondMonoNum']);
  });

  it('fetches each file once, registers every alias via FontFace and tolerates failures', async () => {
    const added: string[] = [];
    class FakeFontFace {
      constructor(
        public family: string,
        public source: ArrayBuffer,
        public desc: FontFaceDescriptors,
      ) {}
      load() {
        return Promise.resolve(this);
      }
    }
    const fetched: string[] = [];
    const fetchStub = vi.fn(async (url: string) => {
      fetched.push(url);
      return url.includes('broken')
        ? new Response(null, { status: 404 })
        : new Response(new Uint8Array([0, 1, 0, 0]));
    });
    vi.stubGlobal('FontFace', FakeFontFace);
    vi.stubGlobal('fetch', fetchStub);
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { add: (f: FakeFontFace) => added.push(`${f.family}:${f.desc.weight}`) },
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const manifest: AssetManifest = {
      version: 1,
      builtAt: '',
      fonts: [
        {
          family: 'ScoutCond',
          weight: 700,
          style: 'normal',
          file: 'ui/fonts/a.otf',
          url: 'r6asset://cache/ui/fonts/a.otf',
        },
        {
          family: 'Scout Cond Mono Num',
          weight: 400,
          style: 'italic',
          file: 'ui/fonts/b.otf',
          url: 'r6asset://cache/ui/fonts/b.otf',
        },
        { family: 'Broken', weight: 400, style: 'normal', file: 'x', url: 'r6asset://cache/broken.otf' },
      ],
      operators: {},
      icons: {},
      mapArt: {},
    };
    expect(await loadGameFonts(manifest)).toBe(3);
    expect(added.sort()).toEqual(['Scout Cond Mono Num:400', 'ScoutCond:700', 'ScoutCondMonoNum:400']);
    // b.otf registers under two aliases from a single fetch.
    expect(fetched.filter((u) => u.endsWith('b.otf'))).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    fetched.length = 0;
    expect(await loadGameFonts(manifest)).toBe(0); // already registered; only the failed file is retried
    expect(fetched).toEqual(['r6asset://cache/broken.otf']);
    expect(await loadGameFonts(null)).toBe(0);
    warn.mockRestore();
  });
});
