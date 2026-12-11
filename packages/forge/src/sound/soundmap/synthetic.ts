/**
 * Synthetic install for tests and `cli soundmap --synthetic`: a handful of banks shaped like the real
 * ones (sound.md §3–4) whose voices use the mock media ids (≥ 900000), so the resulting SoundMap is
 * also playable through the mock `r6snd://` handler.
 */
import { type MediaKind, MOCK_MEDIA, MOCK_PLUG_ID, mockPlugInfo, type PlugInfo } from '@r6/shared';
import { fnv1Lower } from './fnv';
import type {
  ContainerKind,
  SoundBankInfo,
  SoundEventInfo,
  SoundMapProvider,
  SoundTags,
  SoundVoiceInfo,
} from './provider';
import { createStaticProvider } from './provider';

let nextContainer = 0x7000_0000;

interface VoiceOpts {
  channels?: number;
  kind?: MediaKind;
  gainDb?: number;
  pitchCents?: number;
  delayMs?: number;
  loop?: boolean;
  plugin?: string;
  durationSec?: number;
}

function voice(mediaId: number, o: VoiceOpts = {}): SoundVoiceInfo {
  const spec = MOCK_MEDIA[mediaId];
  const v: SoundVoiceInfo = {
    mediaId,
    kind: o.kind ?? 'pcm',
    channels: o.channels ?? spec?.channels ?? 1,
    gainDb: o.gainDb ?? 0,
    pitchCents: o.pitchCents ?? 0,
    delayMs: o.delayMs ?? 0,
    loop: o.loop ?? false,
  };
  const d = o.durationSec ?? spec?.durationSec;
  if (d !== undefined) v.durationSec = d;
  if (o.plugin !== undefined) v.plugin = { id: 0x03200802, name: o.plugin || undefined };
  return v;
}

/** Put voices under one container (outermost first when nested). */
function under(kind: ContainerKind, voices: SoundVoiceInfo[]): SoundVoiceInfo[] {
  const c = { id: nextContainer++, kind };
  return voices.map((v) => ({ ...v, path: [c, ...(v.path ?? [])] }));
}

function ev(nameOrId: string | number, voices: SoundVoiceInfo[], named = true): SoundEventInfo {
  const id = typeof nameOrId === 'number' ? nameOrId : fnv1Lower(nameOrId);
  return { id, name: named && typeof nameOrId === 'string' ? nameOrId : undefined, voices };
}

/** Unnamed event (weapon banks have no event names). */
function anon(name: string, voices: SoundVoiceInfo[]): SoundEventInfo {
  return ev(name, voices, false);
}

function bank(name: string, events: SoundEventInfo[]): SoundBankInfo {
  return { id: fnv1Lower(name), name, events };
}

const SHOT = 900001;
const SIL = 900002;
const CLICK = 900003;
const BEEP = 900004;
const KILL = 900005;
const STEP = 900007;
const BOOM = 900008;
const DRONE = 900009;
const RELOAD = 900010;
const DEFUSE = 900011;
const AMB = 900012;
const ROUND = 900013;
const PLUG = MOCK_PLUG_ID;

const rand = (ids: number[], o: VoiceOpts = {}) =>
  under(
    'random',
    ids.map((id, i) => voice(id, { pitchCents: i * 50, ...o })),
  );

function weaponBank(
  name: string,
  w: string,
  o: { auto?: boolean; silenced?: boolean; reloads?: number; namedPlugins?: boolean },
): SoundBankInfo {
  const cls = name.replace(/^BNK_S_W_/, '');
  const events: SoundEventInfo[] = [];
  const pn = (persp: 'NPC' | 'Player', sil: boolean) =>
    o.namedPlugins === false ? '' : `S_W_${persp}_Shot_${cls}${sil ? '_Sil' : ''}.L.wav`;
  if (o.auto) {
    events.push(anon(`${w}_npc_auto`, [voice(PLUG, { kind: 'plug', plugin: pn('NPC', false) })]));
    events.push(
      anon(`${w}_player_auto`, [
        ...under('layer', [
          voice(PLUG, { kind: 'plug', channels: 3, plugin: pn('Player', false) }),
          voice(SHOT, { channels: 3, gainDb: -6 }),
        ]),
      ]),
    );
    if (o.silenced)
      events.push(
        anon(`${w}_npc_auto_sil`, [voice(PLUG, { kind: 'plug', gainDb: -8, plugin: pn('NPC', true) })]),
      );
  }
  events.push(anon(`${w}_npc_single`, rand([SHOT, SHOT, SHOT])));
  if (o.silenced && !o.auto) events.push(anon(`${w}_npc_single_sil`, rand([SIL, SIL, SIL], { gainDb: -6 })));
  events.push(anon(`${w}_player_single`, [voice(SHOT, { channels: 3, gainDb: 2 })]));
  for (let i = 1; i <= (o.reloads ?? 0); i++)
    events.push(anon(`Play_W_${w}_Reload_${i}`, [voice(RELOAD, { pitchCents: i * 100 })]));
  return bank(name, events);
}

export function syntheticBanks(): SoundBankInfo[] {
  // spread defuser beeps over ~7 s so the event lasts as long as a plant
  const beeps = (n: number, every: number, gainDb = 0) =>
    under(
      'layer',
      Array.from({ length: n }, (_, i) => voice(DEFUSE, { delayMs: i * every, gainDb })),
    );
  const surfaces = under('switch', [
    ...under(
      'random',
      [STEP, STEP, STEP, STEP, STEP, STEP].map((id, i) => voice(id, { pitchCents: i * 30 })),
    ),
    ...under(
      'random',
      [STEP, STEP, STEP, STEP, STEP, STEP].map((id, i) => voice(id, { pitchCents: -200 - i * 30 })),
    ),
  ]);
  return [
    weaponBank('BNK_S_W_Assault_M4A1', 'M4', { auto: true, silenced: true, reloads: 3 }),
    weaponBank('BNK_S_W_Assault_RemingtonR4', 'R4', { auto: true, reloads: 3 }),
    weaponBank('BNK_S_W_SMG_MP5', 'MP5', { auto: true, reloads: 2, namedPlugins: false }),
    weaponBank('BNK_S_W_Pistol_Sig226', 'P226', { silenced: true, reloads: 2 }),
    weaponBank('BNK_S_W_Shotgun_Mossberg', 'M590', { reloads: 0 }),
    bank('BNK_S_W_Bullets', [anon('bullet_impact', rand([STEP, STEP, STEP, STEP], { pitchCents: 1200 }))]),
    bank('BNK_Global_Bootstrap', [
      ev('Play_S_Menu_Nav_V2_Confirm_Primary', [voice(CLICK)]),
      ev('Play_S_Menu_Nav_V2_Move', [voice(CLICK, { pitchCents: 600 })]),
      ev('Play_S_Menu_Nav_V2_Back', [voice(CLICK, { pitchCents: -500 })]),
      ev('Play_S_Menu_MP_PickBan_Round_Intro', [voice(ROUND)]),
      ev('Play_S_Menu_MF_EndOfMatch', [voice(ROUND, { pitchCents: -300 })]),
      ev('Play_S_Menu_MP_CountdownBeep', [voice(BEEP)]),
      ev('Play_S_Menu_MTX_Ranked_Report_Rank_Up_Shorter', [voice(ROUND, { pitchCents: 400 })]),
      ev('Play_S_Menu_MTX_Ranked_Report_Rank_Down_Shorter', [voice(ROUND, { pitchCents: -700 })]),
      ev('Play_S_Menu_MF_PlayerDeath', [voice(KILL)]),
      ev('Play_S_Menu_MP_Operator_PlantBomb_DiffuserBomb', [voice(DEFUSE, { pitchCents: -200 })]),
    ]),
    bank('BNK_Global', [
      ev('Play_S_Damage_NPC', rand([STEP, STEP], { gainDb: 3 })),
      ev('Play_S_Damage_Player', [voice(STEP, { gainDb: 6 })]),
    ]),
    bank('BNK_Global_Foley', [anon('footsteps', surfaces), anon('cloth', [voice(STEP, { gainDb: -20 })])]),
    bank('BNK_Global_Foley_Gadget', [
      ev('Play_F_G_Common_Throw', [voice(STEP, { pitchCents: 900 })]),
      // unit 148: weapon switch (the shared equip foley)
      ev('Play_F_G_Common_Equip', [voice(STEP, { gainDb: -9, pitchCents: 300 })]),
    ]),
    // unit 148: revive (the stim's hit)
    bank('BNK_G_StimPistol', [
      ev('Play_S_G_StimPistol_Hit', [voice(CLICK, { gainDb: -2, pitchCents: -300 })]),
    ]),
    bank('BNK_G_GDrone', [
      ev('Play_S_G_GDrone_Engine', [voice(DRONE, { loop: true })]),
      ev('Stop_S_G_GDrone_Engine', []),
      ev('Play_S_G_GDrone_Jump', [voice(STEP, { pitchCents: 700 })]),
      ev('Play_S_G_GDrone_Land_Low', [voice(STEP, { pitchCents: 300 })]),
    ]),
    bank('BNK_GM_PlantBomb_Diffuser', [
      anon('plant', beeps(15, 490)),
      anon('disable', beeps(14, 500, -3)),
      anon('planted', beeps(4, 500, 3)),
      anon('disabled', [voice(ROUND), voice(DEFUSE, { delayMs: 1400 })]),
    ]),
    bank('BNK_GM_PlantBomb_DiffuserBomb', [anon('beep', [voice(DEFUSE, { gainDb: -6 })])]),
    bank('BNK_G_Grenade_Frag', [
      ev(
        'Play_S_G_Grenade_Frag_Explo',
        under('layer', [voice(BOOM), voice(BOOM, { pitchCents: -400, gainDb: -6 })]),
      ),
    ]),
    bank('BNK_G_Nitrocell', [ev('Play_S_G_Nitrocell_Explo', [voice(BOOM, { pitchCents: -500 })])]),
    bank('BNK_G_Claymore', [
      ev('Play_S_G_Claymore_Explo', [voice(BOOM, { pitchCents: 200 })]),
      ev('Play_S_G_Claymore_Planted', [voice(RELOAD)]),
    ]),
    bank('BNK_G_ThermiteCharge', [ev('Play_S_G_ThermiteCharge_Explo', [voice(BOOM, { pitchCents: -300 })])]),
    bank('BNK_G_Grenade_Impact', [ev('Play_S_G_Grenade_Impact_Explo', [voice(BOOM)])]),
    bank('BNK_G_ProximityAlarm', [
      ev('Play_S_G_ProximityAlarm_Destroyed', [voice(BOOM, { gainDb: -9, pitchCents: 800 })]),
    ]),
    bank('BNK_A_Italy', [
      anon('amb_loop', [voice(AMB, { loop: true, channels: 2 })]),
      anon('amb_oneshot', [voice(STEP)]),
    ]),
    bank('BNK_A_ClubHouse_Common', [
      anon('club_loop', [voice(AMB, { loop: true, channels: 2, pitchCents: -200 })]),
    ]),
    bank('BNK_A_ClubHouse_Night', [
      anon('club_night', [voice(AMB, { loop: true, channels: 2, pitchCents: -400 })]),
    ]),
    bank('BNK_VO_Ignored', [anon('vo', [voice(KILL)])]),
  ];
}

export function createSyntheticProvider(
  opts: { tags?: SoundTags; withPlug?: boolean } = {},
): SoundMapProvider {
  const plug = mockPlugInfo(PLUG);
  const plugs: Record<number, PlugInfo> = opts.withPlug === false || !plug ? {} : { [PLUG]: plug };
  const media: Record<number, { kind: MediaKind; channels: number; durationSec?: number }> = {};
  for (const [id, s] of Object.entries(MOCK_MEDIA))
    media[Number(id)] = { kind: 'pcm', channels: s.channels ?? 1, durationSec: s.durationSec };
  return createStaticProvider(syntheticBanks(), { plugs, tags: opts.tags, media });
}
