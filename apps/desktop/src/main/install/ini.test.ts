import { describe, expect, it } from 'vitest';
import { iniGet, parseIni, readDefaultFov } from './ini';

// Shape of Siege X's GameSettings.ini (values are not user data).
const GAME_SETTINGS = `[GENERAL]
Version=2

[DISPLAY]
;FPSLimit => Limit the game's fps. Minimum of 30fps. Anything below will disable the fps limit.
GPUAdapter=0
Brightness=52.000000

[DISPLAY_SETTINGS]
;ResolutionXXX    => 0 for autodetection
;DefaultFOV       => Default vertical field of view (degrees)
Monitor=0
ResolutionWidth=1920
ResolutionHeight=1080
DefaultFOV=90.000000
EnableAMDMultiDraw=1

[QUALITY]
OverallQualityLevelName=Custom
`;

describe('ini', () => {
  it('parses sections, keys and comments', () => {
    const ini = parseIni(GAME_SETTINGS);
    expect(Object.keys(ini)).toEqual(['', 'GENERAL', 'DISPLAY', 'DISPLAY_SETTINGS', 'QUALITY']);
    expect(ini.DISPLAY_SETTINGS.ResolutionWidth).toBe('1920');
    expect(ini.DISPLAY.Brightness).toBe('52.000000');
    expect(Object.keys(ini.DISPLAY)).not.toContain(';FPSLimit => Limit the game');
  });

  it('looks keys up case-insensitively, in a section or anywhere', () => {
    const ini = parseIni(GAME_SETTINGS);
    expect(iniGet(ini, 'display_settings', 'defaultfov')).toBe('90.000000');
    expect(iniGet(ini, undefined, 'OverallQualityLevelName')).toBe('Custom');
    expect(iniGet(ini, 'QUALITY', 'DefaultFOV')).toBeUndefined();
  });

  it('handles CRLF, BOM, values with "=" and keys before any section', () => {
    const ini = parseIni('﻿top=1\r\n[A]\r\nk = a=b \r\n# hash comment\r\n');
    expect(ini[''].top).toBe('1');
    expect(ini.A.k).toBe('a=b');
  });

  it('reads DefaultFOV (vertical degrees) from GameSettings.ini', () => {
    expect(readDefaultFov(GAME_SETTINGS)).toBe(90);
    expect(readDefaultFov('[DISPLAY_SETTINGS]\nDefaultFOV=73.555\n')).toBe(73.56);
    // Falls back to any section.
    expect(readDefaultFov('[OTHER]\nDefaultFOV=84\n')).toBe(84);
  });

  it('rejects missing or implausible FOV values', () => {
    expect(readDefaultFov('[DISPLAY_SETTINGS]\n')).toBeUndefined();
    expect(readDefaultFov('[DISPLAY_SETTINGS]\nDefaultFOV=\n')).toBeUndefined();
    expect(readDefaultFov('[DISPLAY_SETTINGS]\nDefaultFOV=abc\n')).toBeUndefined();
    expect(readDefaultFov('[DISPLAY_SETTINGS]\nDefaultFOV=5\n')).toBeUndefined();
    expect(readDefaultFov('[DISPLAY_SETTINGS]\nDefaultFOV=400\n')).toBeUndefined();
  });
});
