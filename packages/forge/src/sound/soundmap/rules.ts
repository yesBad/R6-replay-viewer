/**
 * Category rules (sound.md §4–6): which Wwise events feed each SoundCategory, plus bus / priority /
 * attenuation defaults. Named events are looked up by FNV-1 id (no wwnames list needed); unnamed banks
 * (Global_Foley, PlantBomb_Diffuser, Bullets, ambience) are picked by structure.
 */
import type {
  DestructionSoundCategory,
  SoundBus,
  SoundCategory,
  SoundLayer,
  SoundRecipe,
  SoundRtpcInput,
} from '@r6/shared';

export const ALL_CATEGORIES: SoundCategory[] = [
  'ui.click',
  'ui.hover',
  'ui.back',
  'round.start',
  'round.end',
  'round.countdownBeep',
  'round.win',
  'round.loss',
  'kill.confirm',
  'kill.headshot',
  'player.death',
  'player.dbno',
  'player.revive',
  'damage.npc',
  'damage.player',
  'footstep.walk',
  'footstep.run',
  'footstep.crouch',
  'footstep.prone',
  'footstep.land',
  'drone.engine',
  'drone.jump',
  'drone.land',
  'defuser.plantStart',
  'defuser.planted',
  'defuser.disableStart',
  'defuser.disabled',
  'defuser.beep',
  'explosion.frag',
  'explosion.breach',
  'explosion.c4',
  'explosion.claymore',
  'explosion.generic',
  'gadget.throw',
  'gadget.deploy',
  'gadget.destroy',
  'reload.generic',
  'weapon.switch',
  'shot.generic',
  'bullet.impact',
  'ambience.map',
];

export interface CategoryDefaults {
  bus: SoundBus;
  priority: number;
  spatial: boolean;
  attenuation?: SoundRecipe['attenuation'];
  /** Applied to every layer of recipes built for this category. */
  adjust?: Partial<Pick<SoundLayer, 'gainDb' | 'pitchCents' | 'lpfHz' | 'loop'>>;
}

/** Distance curves (metres → dB). */
export const CURVES = {
  gunshot: {
    maxDistance: 150,
    curve: [
      [0, 0],
      [10, -6],
      [40, -18],
      [100, -32],
      [150, -48],
    ],
  },
  suppressed: {
    maxDistance: 60,
    curve: [
      [0, 0],
      [8, -8],
      [25, -22],
      [60, -48],
    ],
  },
  explosion: {
    maxDistance: 120,
    curve: [
      [0, 0],
      [15, -6],
      [50, -18],
      [120, -40],
    ],
  },
  foley: {
    maxDistance: 25,
    curve: [
      [0, 0],
      [5, -6],
      [15, -20],
      [25, -48],
    ],
  },
  gadget: {
    maxDistance: 35,
    curve: [
      [0, 0],
      [6, -6],
      [20, -20],
      [35, -48],
    ],
  },
  defuser: {
    maxDistance: 50,
    curve: [
      [0, 0],
      [10, -6],
      [30, -18],
      [50, -40],
    ],
  },
  drone: {
    maxDistance: 20,
    curve: [
      [0, 0],
      [4, -6],
      [12, -20],
      [20, -48],
    ],
  },
  impact: {
    maxDistance: 30,
    curve: [
      [0, 0],
      [5, -8],
      [15, -22],
      [30, -48],
    ],
  },
} satisfies Record<string, NonNullable<SoundRecipe['attenuation']>>;

export const CATEGORY_DEFAULTS: Record<SoundCategory, CategoryDefaults> = {
  'ui.click': { bus: 'ui', priority: 10, spatial: false },
  'ui.hover': { bus: 'ui', priority: 5, spatial: false, adjust: { gainDb: -6 } },
  'ui.back': { bus: 'ui', priority: 10, spatial: false },
  'round.start': { bus: 'ui', priority: 90, spatial: false },
  'round.end': { bus: 'ui', priority: 90, spatial: false },
  'round.countdownBeep': { bus: 'ui', priority: 80, spatial: false },
  'round.win': { bus: 'ui', priority: 90, spatial: false },
  'round.loss': { bus: 'ui', priority: 90, spatial: false },
  'kill.confirm': { bus: 'ui', priority: 85, spatial: false },
  'kill.headshot': { bus: 'ui', priority: 86, spatial: false },
  'player.death': { bus: 'ui', priority: 70, spatial: false },
  'player.dbno': { bus: 'voice', priority: 70, spatial: true, attenuation: CURVES.foley },
  'player.revive': { bus: 'foley', priority: 55, spatial: true, attenuation: CURVES.foley },
  'damage.npc': { bus: 'foley', priority: 50, spatial: true, attenuation: CURVES.foley },
  'damage.player': { bus: 'foley', priority: 60, spatial: false },
  'footstep.walk': {
    bus: 'foley',
    priority: 30,
    spatial: true,
    attenuation: CURVES.foley,
    adjust: { gainDb: -6 },
  },
  'footstep.run': { bus: 'foley', priority: 32, spatial: true, attenuation: CURVES.foley },
  'footstep.crouch': {
    bus: 'foley',
    priority: 28,
    spatial: true,
    attenuation: CURVES.foley,
    adjust: { gainDb: -12 },
  },
  'footstep.prone': {
    bus: 'foley',
    priority: 26,
    spatial: true,
    attenuation: CURVES.foley,
    adjust: { gainDb: -16, pitchCents: -200, lpfHz: 3000 },
  },
  'footstep.land': {
    bus: 'foley',
    priority: 35,
    spatial: true,
    attenuation: CURVES.foley,
    adjust: { gainDb: 3, pitchCents: -300 },
  },
  'drone.engine': {
    bus: 'gadgets',
    priority: 40,
    spatial: true,
    attenuation: CURVES.drone,
    adjust: { loop: true },
  },
  'drone.jump': { bus: 'gadgets', priority: 40, spatial: true, attenuation: CURVES.drone },
  'drone.land': { bus: 'gadgets', priority: 40, spatial: true, attenuation: CURVES.drone },
  'defuser.plantStart': { bus: 'gadgets', priority: 75, spatial: true, attenuation: CURVES.defuser },
  'defuser.planted': { bus: 'gadgets', priority: 80, spatial: true, attenuation: CURVES.defuser },
  'defuser.disableStart': { bus: 'gadgets', priority: 75, spatial: true, attenuation: CURVES.defuser },
  'defuser.disabled': { bus: 'gadgets', priority: 80, spatial: true, attenuation: CURVES.defuser },
  'defuser.beep': { bus: 'gadgets', priority: 60, spatial: true, attenuation: CURVES.defuser },
  'explosion.frag': { bus: 'gadgets', priority: 95, spatial: true, attenuation: CURVES.explosion },
  'explosion.breach': { bus: 'gadgets', priority: 95, spatial: true, attenuation: CURVES.explosion },
  'explosion.c4': { bus: 'gadgets', priority: 95, spatial: true, attenuation: CURVES.explosion },
  'explosion.claymore': { bus: 'gadgets', priority: 95, spatial: true, attenuation: CURVES.explosion },
  'explosion.generic': { bus: 'gadgets', priority: 90, spatial: true, attenuation: CURVES.explosion },
  'gadget.throw': { bus: 'gadgets', priority: 40, spatial: true, attenuation: CURVES.gadget },
  'gadget.deploy': { bus: 'gadgets', priority: 40, spatial: true, attenuation: CURVES.gadget },
  'gadget.destroy': { bus: 'gadgets', priority: 50, spatial: true, attenuation: CURVES.gadget },
  'reload.generic': { bus: 'weapons', priority: 45, spatial: true, attenuation: CURVES.foley },
  'weapon.switch': { bus: 'foley', priority: 34, spatial: true, attenuation: CURVES.foley },
  'shot.generic': { bus: 'weapons', priority: 70, spatial: true, attenuation: CURVES.gunshot },
  'bullet.impact': { bus: 'weapons', priority: 35, spatial: true, attenuation: CURVES.impact },
  'ambience.map': { bus: 'ambience', priority: 5, spatial: false, adjust: { loop: true, gainDb: -6 } },
};

/** Weapon recipe defaults by role. */
export const WEAPON_DEFAULTS = {
  npc: { bus: 'weapons', priority: 72, spatial: true, attenuation: CURVES.gunshot },
  npcAuto: { bus: 'weapons', priority: 75, spatial: true, attenuation: CURVES.gunshot },
  npcSilenced: { bus: 'weapons', priority: 60, spatial: true, attenuation: CURVES.suppressed },
  player: { bus: 'weapons', priority: 80, spatial: false },
  reload: { bus: 'weapons', priority: 45, spatial: true, attenuation: CURVES.foley },
} satisfies Record<string, CategoryDefaults>;

/**
 * Named events per category, best first. Names are Wwise event names (ids = FNV-1 of the lower-case
 * name); a few from sound.md §4, the rest from the bank event names of the current install.
 */
export const NAMED_RULES: Partial<Record<SoundCategory, string[]>> = {
  'ui.click': [
    'Play_S_Menu_Nav_V2_Confirm_Primary',
    'Play_S_Menu_Nav_Confirm_Primary',
    'Play_S_Menu_Nav_V2_Toggle',
  ],
  'ui.hover': ['Play_S_Menu_Nav_V2_Move', 'Play_S_Menu_Nav_Move'],
  'ui.back': ['Play_S_Menu_Nav_V2_Back', 'Play_S_Menu_Nav_Back', 'Play_S_Menu_Nav_V2_Cancel'],
  'round.start': ['Play_S_Menu_MP_PickBan_Round_Intro', 'Play_S_Menu_Nav_V2_Notification'],
  'round.end': [
    'Play_S_Menu_MF_EndOfRound',
    'Play_S_Menu_MF_EndOfMatch',
    'Play_S_Menu_MP_PickBan_MatchPoint',
    'Play_S_Menu_MF_KillCam',
  ],
  'round.countdownBeep': ['Play_S_Menu_MP_CountdownBeep', 'Play_S_Menu_MF_TacticalTimeout_Countdown'],
  'round.win': ['Play_S_Menu_MTX_Ranked_Report_Rank_Up_Shorter', 'Play_S_Menu_MF_AAR_RenownPositive'],
  'round.loss': ['Play_S_Menu_MTX_Ranked_Report_Rank_Down_Shorter', 'Play_S_Menu_MF_AAR_RenownNegative'],
  'kill.confirm': ['Play_S_Menu_MF_PlayerDeath'],
  'player.death': ['Play_S_Menu_MF_PlayerDeath'],
  // unit 148: the stim's hit (`BNK_G_StimPistol`): the revive animation is a stim injection; the only named
  // revive sound in the banks
  'player.revive': ['Play_S_G_StimPistol_Hit'],
  // unit 148: the shared equip foley (`BNK_Global_Foley_Gadget`); the weapon handling bank
  // (`BNK_Global_Foley_Weapon`, 22 events) is unnamed
  'weapon.switch': ['Play_F_G_Common_Equip'],
  'damage.npc': ['Play_S_Damage_NPC'],
  'damage.player': ['Play_S_Damage_Player'],
  'drone.engine': ['Play_S_G_GDrone_Engine'],
  'drone.jump': ['Play_S_G_GDrone_Jump'],
  'drone.land': ['Play_S_G_GDrone_Land_Low', 'Play_S_G_GDrone_Land_High'],
  'defuser.planted': ['Play_S_Menu_MP_Operator_PlantBomb_DiffuserBomb'],
  'explosion.frag': ['Play_S_G_Grenade_Frag_Explo'],
  'explosion.breach': [
    'Play_S_G_SheetCharge_Explo',
    'Play_S_G_SecondaryHardBreacher_Explo',
    'Play_S_G_ThermiteCharge_Explo',
    'Play_S_G_ClusterCharge_Explo',
  ],
  'explosion.c4': ['Play_S_G_Nitrocell_Explo'],
  'explosion.claymore': ['Play_S_G_Claymore_Explo'],
  'explosion.generic': [
    'Play_S_G_Grenade_Impact_Explo',
    'Play_S_G_BoobyTrap_Explo',
    'Play_S_G_EMP_Explo',
    'Play_S_G_ConcussionMine_Explo',
  ],
  'gadget.throw': ['Play_F_G_Common_Throw', 'Play_F_G_Nitrocell_Throw', 'Play_F_G_GDrone_Throw'],
  'gadget.deploy': [
    'Play_F_G_DeployableShield_Plant',
    'Play_S_G_Claymore_Planted',
    'Play_F_G_ArmorCrate_Plant',
    'Play_F_G_Zapper_Plant',
  ],
  'gadget.destroy': [
    'Play_S_G_ProximityAlarm_Destroyed',
    'Play_S_G_Spider_Destroyed',
    'Play_S_G_BoobyTrap_Destroyed',
    'Play_F_G_Barbedwire_Destroyed',
  ],
};

/**
 * Unit 148: named rules that stand in for an event the banks do not name (rule `named`, confidence medium).
 */
export const NAMED_RULE_CONFIDENCE: Partial<Record<SoundCategory, 'medium' | 'low'>> = {
  'player.revive': 'medium',
  'weapon.switch': 'medium',
};

/** Banks the rules read (besides weapon banks); named by FNV-1 so no wwnames list is required. */
export const RULE_BANKS = {
  bootstrap: 'BNK_Global_Bootstrap',
  global: 'BNK_Global',
  foley: 'BNK_Global_Foley',
  foleyWeapon: 'BNK_Global_Foley_Weapon',
  foleyGadget: 'BNK_Global_Foley_Gadget',
  diffuser: 'BNK_GM_PlantBomb_Diffuser',
  diffuserBomb: 'BNK_GM_PlantBomb_DiffuserBomb',
  defuserCase: 'BNK_S_O_GP_DefuserCase',
  bullets: 'BNK_S_W_Bullets',
  drone: 'BNK_G_GDrone',
  frag: 'BNK_G_Grenade_Frag',
  nitrocell: 'BNK_G_Nitrocell',
  claymore: 'BNK_G_Claymore',
  thermite: 'BNK_G_ThermiteCharge',
  hardBreacher: 'BNK_G_SecondaryHardBreacher',
  grenadeImpact: 'BNK_G_Grenade_Impact',
  // unit 148: the revive's stim hit
  stim: 'BNK_G_StimPistol',
} as const;

/**
 * Unit 131: Wwise game parameters the viewer drives (by name; the build hashes them). The drone engine's blend
 * containers cross-fade idle / drive / strain loops on these (`Play_S_G_GDrone_Engine`); every other game
 * parameter stays at 0.
 */
export const GAME_PARAM_INPUTS: Readonly<Record<string, SoundRtpcInput>> = {
  GP_S_G_GDrone_Velocity: 'drone.velocity',
  GP_S_G_GDrone_RPM: 'drone.rpm',
  GP_S_G_GDrone_Yaxis: 'drone.yaxis',
  GP_S_G_GDrone_Slope: 'drone.slope',
};

/**
 * Unit 148: unnamed game parameters the viewer drives, by id. 686111808 (0..1) is the first-person switch of
 * the drone engine (cockpit layers above 0.5, third-person layers below) and of the gadget foley banks.
 */
export const GAME_PARAM_ID_INPUTS: Readonly<Record<number, SoundRtpcInput>> = {
  686111808: 'view.firstPerson',
};

/** Unit 148: the Init bank (FNV-1 of `Init`): its STMG chunk holds every game parameter's default value. */
export const INIT_BANK_ID = 1355168291;

/** Ambience bank names of the current install (`BNK_A_<suffix>`), so they are named without wwnames. */
export const AMBIENCE_BANKS = [
  'Australia',
  'Bank',
  'Border',
  'Chalet',
  'ClubHouse_Common',
  'ClubHouse_Day',
  'ClubHouse_Night',
  'Consulate',
  'CountryClub',
  'Favela',
  'Harvard_Common',
  'Harvard_Day',
  'Harvard_Night',
  'HerefordRework',
  'House',
  'Ibiza_Common',
  'Ibiza_Day',
  'Ibiza_Night',
  'Italy',
  'Kanal',
  'Morocco',
  'MTown',
  'Nighthaven',
  'Oregon',
  'Plane_Common',
  'Plane_Day',
  'Plane_Night',
  'RussianCafe_Day',
  'Stadium',
  'Stadium2021',
  'StadiumAlpha',
  'Temple',
  'ThemeParkB',
  'Tower_Common',
  'Tower_Day',
  'Tower_Night',
  'Yacht_Common',
  'Yacht_Day',
  'Yacht_Night',
].map((s) => `BNK_A_${s}`);

/** Ambience bank code name → @r6/game-data map key (where the code name differs). */
const AMBIENCE_ALIASES: Record<string, string> = {
  australia: 'outback',
  country_club: 'emerald_plains',
  harvard: 'bartlett',
  ibiza: 'coastline',
  italy: 'villa',
  morocco: 'fortress',
  nighthaven: 'nighthaven_labs',
  plane: 'presidential_plane',
  russian_cafe: 'kafe',
  stadium_alpha: 'stadium_alpha',
  stadium2021: 'stadium_bravo',
  theme_park_b: 'theme_park',
  club_house: 'clubhouse',
  hereford: 'hereford',
};

/** Ambience banks: `BNK_A_<Map>[_Common|_Day|_Night]` (skip PBR/VO/Smoke variants). */
export function ambienceMapKey(bankName: string): { key: string; rank: number } | undefined {
  const m = /^BNK_A_(.+)$/i.exec(bankName);
  if (!m) return undefined;
  let rest = m[1];
  if (/_(PBR|VO|Smoke)$/i.test(rest)) return undefined;
  let rank = 1;
  const sfx = /_(Common|Day|Night)$/i.exec(rest);
  if (sfx) {
    rest = rest.slice(0, -sfx[0].length);
    rank = sfx[1].toLowerCase() === 'common' ? 0 : sfx[1].toLowerCase() === 'day' ? 1 : 2;
  }
  const key = rest
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
    .replace(/_?rework$/, '');
  if (!key) return undefined;
  return { key: AMBIENCE_ALIASES[key] ?? key, rank };
}

/**
 * When a category has no recipe of its own, borrow from these (in order). Every chain ends in a
 * category that the weapon/named rules normally fill, so a partial install still covers all 39.
 */
export const FALLBACKS: Record<SoundCategory, SoundCategory[]> = {
  'ui.click': ['ui.hover', 'ui.back', 'round.countdownBeep'],
  'ui.hover': ['ui.click', 'ui.back'],
  'ui.back': ['ui.click', 'ui.hover'],
  'round.start': ['round.countdownBeep', 'round.end'],
  'round.end': ['round.start', 'round.countdownBeep'],
  'round.countdownBeep': ['defuser.beep', 'ui.click'],
  'round.win': ['round.end', 'round.start'],
  'round.loss': ['round.end', 'round.start'],
  'kill.confirm': ['player.death', 'kill.headshot'],
  'kill.headshot': ['kill.confirm', 'player.death'],
  'player.death': ['kill.confirm', 'damage.player'],
  'player.dbno': ['damage.player', 'player.death', 'damage.npc'],
  // unit 148: no stand-in: an equip or deploy sound at a downed player would read as something else
  'player.revive': [],
  'damage.npc': ['damage.player', 'bullet.impact'],
  'damage.player': ['damage.npc', 'bullet.impact'],
  'footstep.walk': ['footstep.run', 'footstep.crouch'],
  'footstep.run': ['footstep.walk', 'footstep.crouch'],
  'footstep.crouch': ['footstep.walk', 'footstep.run'],
  'footstep.prone': ['footstep.crouch', 'footstep.walk', 'footstep.run'],
  'footstep.land': ['footstep.run', 'footstep.walk', 'drone.land'],
  'drone.engine': [],
  'drone.jump': ['drone.land', 'footstep.land'],
  'drone.land': ['drone.jump', 'footstep.land'],
  'defuser.plantStart': ['defuser.disableStart', 'gadget.deploy'],
  'defuser.planted': ['defuser.plantStart', 'round.countdownBeep'],
  'defuser.disableStart': ['defuser.plantStart', 'gadget.deploy'],
  'defuser.disabled': ['defuser.planted', 'round.end'],
  'defuser.beep': ['round.countdownBeep', 'ui.click'],
  'explosion.frag': ['explosion.generic', 'explosion.c4'],
  'explosion.breach': ['explosion.c4', 'explosion.generic', 'explosion.frag'],
  'explosion.c4': ['explosion.breach', 'explosion.generic', 'explosion.frag'],
  'explosion.claymore': ['explosion.generic', 'explosion.frag'],
  'explosion.generic': ['explosion.frag', 'explosion.c4', 'explosion.breach'],
  'gadget.throw': ['gadget.deploy', 'reload.generic'],
  'gadget.deploy': ['gadget.throw', 'reload.generic'],
  'gadget.destroy': ['explosion.generic', 'bullet.impact'],
  'reload.generic': ['gadget.deploy'],
  'weapon.switch': ['reload.generic', 'gadget.deploy'],
  'shot.generic': [],
  'bullet.impact': ['damage.npc', 'footstep.land'],
  'ambience.map': [],
};

// ─────────────── unit 40: melee, barricades, breakables, reinforcements ───────────────

export const DESTRUCTION_CATEGORIES: DestructionSoundCategory[] = [
  'melee.swing',
  'melee.hit',
  'melee.hitPlayer',
  'barricade.deploy',
  'barricade.hit',
  'barricade.break',
  'destruction.hit',
  'destruction.break',
  'destruction.destroy',
  'reinforcement.deploy',
  'reinforcement.destroy',
];

/** Any category the builder fills (the contract's `SoundCategory` plus unit 40's). */
export type AnySoundCategory = SoundCategory | DestructionSoundCategory;

/** Banks the destruction rules read (names of the current install; ids = FNV-1 of the lower-case name). */
export const DESTRUCTION_BANKS = {
  /** Shared melee bank: one surface-material-switched hit event + two swing events. */
  melee: 'BNK_F_G_Jordan_Melee',
  barricade: 'BNK_G_Barricade',
  armoredBarricade: 'BNK_G_ArmoredBarricade',
  reinforcement: 'BNK_G_Reinforcement',
  /** Per-object destruction events (unnamed), played by object sound components. */
  object: 'BNK_S_Object',
} as const;

const DEBRIS = {
  maxDistance: 60,
  curve: [
    [0, 0],
    [8, -6],
    [25, -18],
    [60, -44],
  ],
} satisfies NonNullable<SoundRecipe['attenuation']>;

export const DESTRUCTION_DEFAULTS: Record<DestructionSoundCategory, CategoryDefaults> = {
  'melee.swing': { bus: 'foley', priority: 45, spatial: true, attenuation: CURVES.foley },
  'melee.hit': { bus: 'foley', priority: 62, spatial: true, attenuation: CURVES.impact },
  'melee.hitPlayer': { bus: 'foley', priority: 64, spatial: true, attenuation: CURVES.impact },
  'barricade.deploy': { bus: 'gadgets', priority: 40, spatial: true, attenuation: CURVES.gadget },
  'barricade.hit': { bus: 'gadgets', priority: 50, spatial: true, attenuation: CURVES.impact },
  'barricade.break': { bus: 'gadgets', priority: 60, spatial: true, attenuation: DEBRIS },
  'destruction.hit': { bus: 'foley', priority: 38, spatial: true, attenuation: CURVES.impact },
  'destruction.break': { bus: 'foley', priority: 58, spatial: true, attenuation: DEBRIS },
  'destruction.destroy': { bus: 'foley', priority: 66, spatial: true, attenuation: DEBRIS },
  'reinforcement.deploy': { bus: 'gadgets', priority: 45, spatial: true, attenuation: CURVES.gadget },
  'reinforcement.destroy': { bus: 'gadgets', priority: 66, spatial: true, attenuation: DEBRIS },
};

/** Named events per unit-40 category, best first (all present in the current install's banks). */
export const DESTRUCTION_NAMED_RULES: Partial<Record<DestructionSoundCategory, string[]>> = {
  'barricade.deploy': [
    'Play_F_G_Barricade_Deploy_Rumble',
    'Play_F_G_Barricade_NailGun',
    'Play_F_G_ArmoredBarricade_Deploy_Rumble',
  ],
  'barricade.hit': ['Play_F_G_Barricade_Hit'],
  'barricade.break': ['Play_F_G_Barricade_Remove', 'Play_F_G_Barricade_Remove_Rumble'],
};

/** Unit-40 fallbacks (borrowed recipes are marked `fallback:` with low confidence). */
export const DESTRUCTION_FALLBACKS: Record<DestructionSoundCategory, AnySoundCategory[]> = {
  'melee.swing': [],
  'melee.hit': ['bullet.impact'],
  'melee.hitPlayer': ['damage.npc', 'damage.player'],
  'barricade.deploy': ['gadget.deploy'],
  'barricade.hit': ['destruction.hit', 'melee.hit'],
  'barricade.break': ['destruction.break'],
  'destruction.hit': ['bullet.impact'],
  'destruction.break': ['destruction.destroy'],
  'destruction.destroy': ['destruction.break'],
  'reinforcement.deploy': ['gadget.deploy'],
  'reinforcement.destroy': ['destruction.destroy'],
};

export function categoryDefaults(cat: AnySoundCategory): CategoryDefaults {
  return (
    (CATEGORY_DEFAULTS as Record<string, CategoryDefaults>)[cat] ??
    DESTRUCTION_DEFAULTS[cat as DestructionSoundCategory]
  );
}

export function isDestructionCategory(cat: string): cat is DestructionSoundCategory {
  return (DESTRUCTION_CATEGORIES as string[]).includes(cat);
}
