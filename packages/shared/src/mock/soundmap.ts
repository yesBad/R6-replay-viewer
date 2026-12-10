/**
 * Mock SoundMap: one recipe per SoundCategory backed by the synthetic media in audio.ts, plus weapon
 * sounds for every weapon used by createMockRound (auto weapons use the mock PLUG).
 */
import type {
  MediaKind,
  SoundBus,
  SoundCategory,
  SoundLayer,
  SoundMap,
  SoundRecipe,
  WeaponSound,
} from '../contracts/sound';
import { MOCK_MEDIA, MOCK_PLUG_CADENCE, MOCK_PLUG_ID, mockPlugInfo } from './audio';

function layer(mediaId: number, opts: Partial<SoundLayer> = {}, kind: MediaKind = 'pcm'): SoundLayer {
  return {
    mediaId,
    kind,
    gainDb: 0,
    pitchCents: 0,
    delayMs: 0,
    loop: false,
    channels: MOCK_MEDIA[mediaId]?.channels ?? 1,
    durationSec: MOCK_MEDIA[mediaId]?.durationSec,
    ...opts,
  };
}

function recipe(
  id: string,
  media: number | number[],
  bus: SoundBus,
  priority: number,
  spatial: boolean,
  opts: Partial<SoundRecipe> & { layer?: Partial<SoundLayer> } = {},
): SoundRecipe {
  const ids = Array.isArray(media) ? media : [media];
  const { layer: lo, ...rest } = opts;
  return {
    id,
    variants: ids.map((m, i) => [layer(m, { pitchCents: i * 40, ...lo })]),
    pick: ids.length > 1 ? 'random' : 'first',
    bus,
    priority,
    spatial,
    source: { bankName: 'MOCK' },
    ...rest,
  };
}

const CATEGORY_MEDIA: Record<SoundCategory, [number, SoundBus, number, boolean, Partial<SoundLayer>?]> = {
  'ui.click': [900003, 'ui', 10, false],
  'ui.hover': [900003, 'ui', 5, false, { gainDb: -12, pitchCents: 600 }],
  'ui.back': [900003, 'ui', 10, false, { pitchCents: -500 }],
  'round.start': [900013, 'ui', 90, false],
  'round.end': [900013, 'ui', 90, false, { pitchCents: -300 }],
  'round.countdownBeep': [900004, 'ui', 80, false],
  'round.win': [900013, 'ui', 90, false, { pitchCents: 400 }],
  'round.loss': [900013, 'ui', 90, false, { pitchCents: -700 }],
  'kill.confirm': [900005, 'ui', 85, false],
  'kill.headshot': [900006, 'ui', 86, false],
  'player.death': [900005, 'voice', 70, true, { pitchCents: -1200 }],
  'player.dbno': [900005, 'voice', 70, true, { pitchCents: -900 }],
  'player.revive': [900010, 'foley', 55, true, { pitchCents: 500 }],
  'damage.npc': [900007, 'foley', 50, true, { gainDb: 3 }],
  'damage.player': [900007, 'foley', 60, false, { gainDb: 6 }],
  'footstep.walk': [900007, 'foley', 30, true, { gainDb: -6 }],
  'footstep.run': [900007, 'foley', 32, true],
  'footstep.crouch': [900007, 'foley', 28, true, { gainDb: -12 }],
  'footstep.prone': [900007, 'foley', 26, true, { gainDb: -18, pitchCents: -600 }],
  'footstep.land': [900007, 'foley', 35, true, { gainDb: 3, pitchCents: -400 }],
  'drone.engine': [900009, 'gadgets', 40, true, { loop: true }],
  'drone.jump': [900007, 'gadgets', 40, true, { pitchCents: 700 }],
  'drone.land': [900007, 'gadgets', 40, true, { pitchCents: 300 }],
  'defuser.plantStart': [900011, 'gadgets', 75, true],
  'defuser.planted': [900011, 'gadgets', 80, true, { pitchCents: -200 }],
  'defuser.disableStart': [900011, 'gadgets', 75, true, { pitchCents: 300 }],
  'defuser.disabled': [900013, 'gadgets', 80, true],
  'defuser.beep': [900011, 'gadgets', 60, true, { gainDb: -6 }],
  'explosion.frag': [900008, 'gadgets', 95, true],
  'explosion.breach': [900008, 'gadgets', 95, true, { pitchCents: -300 }],
  'explosion.c4': [900008, 'gadgets', 95, true, { pitchCents: -500 }],
  'explosion.claymore': [900008, 'gadgets', 95, true, { pitchCents: 200 }],
  'explosion.generic': [900008, 'gadgets', 90, true],
  'gadget.throw': [900007, 'gadgets', 40, true, { pitchCents: 900 }],
  'gadget.deploy': [900010, 'gadgets', 40, true],
  'gadget.destroy': [900008, 'gadgets', 50, true, { gainDb: -9, pitchCents: 800 }],
  'reload.generic': [900010, 'weapons', 45, true],
  'weapon.switch': [900010, 'foley', 34, true, { gainDb: -6, pitchCents: 300 }],
  'shot.generic': [900001, 'weapons', 70, true],
  'bullet.impact': [900007, 'weapons', 35, true, { pitchCents: 1200 }],
  'ambience.map': [900012, 'ambience', 5, false, { loop: true, gainDb: -12 }],
};

/** Weapon names used by createMockRound and whether they're automatic. */
const MOCK_WEAPONS: [name: string, auto: boolean][] = [
  ['556XI', true],
  ['R4-C', true],
  ['L85A2', true],
  ['AR33', true],
  ['TYPE-89', true],
  ['MPX', true],
  ['MP5K', true],
  ['416-C CARBINE', true],
  ['MP7', true],
  ['9X19VSN', true],
  ['5.7 USG', false],
  ['P226 MK 25', false],
  ['BEARING 9', true],
  ['D-50', false],
  ['SMG-11', true],
  ['P12', false],
  ['PMM', false],
];

export function weaponKeyOf(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
}

export function createMockSoundMap(): SoundMap {
  const recipes: Record<string, SoundRecipe> = {};
  const categories: SoundMap['categories'] = {};
  for (const [cat, [media, bus, prio, spatial, lo]] of Object.entries(CATEGORY_MEDIA) as [
    SoundCategory,
    (typeof CATEGORY_MEDIA)[SoundCategory],
  ][]) {
    const id = `mock.${cat}`;
    recipes[id] = recipe(id, media, bus, prio, spatial, { layer: lo });
    categories[cat] = [id];
  }
  const plug = mockPlugInfo(MOCK_PLUG_ID);
  recipes['mock.weapon.auto'] = recipe('mock.weapon.auto', MOCK_PLUG_ID, 'weapons', 75, true, {
    plug: plug ? { mediaId: MOCK_PLUG_ID, slices: plug.slices, rate: plug.rate } : undefined,
    layer: { kind: 'plug', durationSec: undefined },
  });
  recipes['mock.weapon.single'] = recipe('mock.weapon.single', [900001], 'weapons', 72, true);
  recipes['mock.weapon.player'] = recipe('mock.weapon.player', [900001], 'weapons', 80, false, {
    layer: { gainDb: 2 },
  });
  recipes['mock.weapon.reload'] = recipe('mock.weapon.reload', [900010], 'weapons', 45, true);

  const weapons: Record<string, WeaponSound> = {};
  const weaponNameToKey: Record<string, string> = {};
  for (const [name, auto] of MOCK_WEAPONS) {
    const key = weaponKeyOf(name);
    weapons[key] = {
      weaponKey: key,
      bankName: `BNK_S_W_MOCK_${key.toUpperCase()}`,
      npc: auto
        ? { auto: 'mock.weapon.auto', single: 'mock.weapon.single' }
        : { single: 'mock.weapon.single' },
      player: { single: 'mock.weapon.player' },
      reload: ['mock.weapon.reload'],
      cadence: auto ? MOCK_PLUG_CADENCE : undefined,
    };
    weaponNameToKey[name.toLowerCase()] = key;
  }
  return {
    version: 1,
    builtAt: '2026-01-01T00:00:00.000Z',
    recipes,
    weapons,
    weaponHashToKey: {},
    weaponNameToKey,
    categories,
  };
}
