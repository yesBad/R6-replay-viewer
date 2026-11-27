/**
 * Weapon bank classifier by structure (sound.md §4). Weapon events are unnamed, so each event is
 * classified from what it plays:
 *   gunfire plugin `S_W_NPC_Shot_*` (or a mono PLUG)          → 3P automatic   (`_Sil` → suppressed)
 *   gunfire plugin `S_W_Player_Shot_*` (or a 3-channel PLUG)  → 1P automatic
 *   runs of adjacent event ids (FNV-1 names differing in the last character share all bits above the
 *   low byte) of short clips                                  → reload parts, in name order
 *   3-channel PCM (no plugin)                                 → 1P single shot
 *   RanSeq of 1-channel clips                                 → 3P single shot (quieter twin → suppressed)
 */
import type { SoundBankInfo, SoundEventInfo, SoundVoiceInfo } from './provider';
import { eventDuration } from './provider';
import { eventHasAlternatives } from './variants';

export const GUNFIRE_PLUGIN_ID = 0x03200802;

export type WeaponEventRole =
  | 'npcSingle'
  | 'npcAuto'
  | 'npcSilencedSingle'
  | 'npcSilencedAuto'
  | 'playerSingle'
  | 'playerAuto'
  | 'playerSilencedSingle'
  | 'playerSilencedAuto'
  | 'reload'
  | 'other';

export interface WeaponBankClassification {
  bankId: number;
  bankName?: string;
  roles: Partial<Record<Exclude<WeaponEventRole, 'reload' | 'other'>, number>>;
  /** Reload part event ids, in playback order. */
  reload: number[];
  other: number[];
  /** Role per event id (for provenance). */
  eventRoles: Record<number, WeaponEventRole>;
  /** True when a 3P fire event (single or auto) was found (sound.md target: ≥ 119 banks). */
  identifiable: boolean;
}

interface Features {
  e: SoundEventInfo;
  plugins: SoundVoiceInfo[];
  clips: SoundVoiceInfo[];
  meanGain: number;
  dur: number;
}

function features(e: SoundEventInfo): Features {
  const plugins = e.voices.filter((v) => v.kind === 'plug' || v.plugin?.id === GUNFIRE_PLUGIN_ID);
  const clips = e.voices.filter((v) => !plugins.includes(v));
  const gains = e.voices.map((v) => v.gainDb);
  return {
    e,
    plugins,
    clips,
    meanGain: gains.length ? gains.reduce((a, b) => a + b, 0) / gains.length : 0,
    dur: eventDuration(e),
  };
}

function pluginPerspective(v: SoundVoiceInfo): 'npc' | 'player' {
  const n = v.plugin?.name ?? '';
  if (/_npc_/i.test(n)) return 'npc';
  if (/_player_/i.test(n)) return 'player';
  return v.channels >= 3 ? 'player' : 'npc';
}

function isSilencedName(v: SoundVoiceInfo): boolean {
  return /_sil(enced)?[._]/i.test(v.plugin?.name ?? '');
}

const RELOAD_MIN = 0.15;
const RELOAD_MAX = 4;

/** A reload part: short clips, no plugin, not first-person multichannel. */
function reloadLike(f: Features): boolean {
  if (f.plugins.length || !f.clips.length) return false;
  if (f.clips.some((v) => v.channels >= 3)) return false;
  const d = f.dur;
  return d === 0 || (d >= RELOAD_MIN && d <= RELOAD_MAX);
}

/**
 * Order a family of ids whose names differ only in the last character (`…_1`, `…_2`, …):
 * id = h ^ c for a shared h, so try every low nibble k and keep the mapping that makes the
 * (id & 0xF) ^ k values the most contiguous run starting at 0/1.
 */
export function orderFamily(ids: number[]): number[] {
  if (ids.length < 2) return [...ids];
  let best: { k: number; score: number } | undefined;
  for (let k = 0; k < 16; k++) {
    const vals = ids.map((id) => ((id & 0xff) ^ k) & 0xff);
    const lo = Math.min(...vals);
    const hi = Math.max(...vals);
    // a run `_1.._n` maps to one contiguous span; ties (mirror images) prefer runs starting at 1, then 0
    const span = hi - lo + 1;
    const start = lo & 0x0f;
    const score = span - ids.length + (start === 1 ? 0 : start === 0 ? 0.005 : 0.01 * start);
    if (!best || score < best.score) best = { k, score };
  }
  const k = best?.k ?? 0;
  return [...ids].sort((a, b) => (((a & 0xff) ^ k) & 0xff) - (((b & 0xff) ^ k) & 0xff) || a - b);
}

/** Groups of ≥ 2 event ids sharing everything above the low byte. */
export function idFamilies(ids: number[]): number[][] {
  const by = new Map<number, number[]>();
  for (const id of ids) {
    const k = id >>> 8;
    const g = by.get(k);
    if (g) g.push(id);
    else by.set(k, [id]);
  }
  return [...by.values()].filter((g) => g.length >= 2);
}

export function classifyWeaponBank(bank: SoundBankInfo): WeaponBankClassification {
  const out: WeaponBankClassification = {
    bankId: bank.id,
    bankName: bank.name,
    roles: {},
    reload: [],
    other: [],
    eventRoles: {},
    identifiable: false,
  };
  const feats = bank.events.map(features);
  const byId = new Map(feats.map((f) => [f.e.id, f]));
  const assigned = new Set<number>();
  const assign = (id: number, role: WeaponEventRole) => {
    out.eventRoles[id] = role;
    assigned.add(id);
  };

  // 1. automatic fire (gunfire plugin)
  const autos: { f: Features; persp: 'npc' | 'player'; sil: boolean }[] = [];
  for (const f of feats) {
    if (!f.plugins.length) continue;
    const p = f.plugins[0];
    autos.push({ f, persp: pluginPerspective(p), sil: f.plugins.some(isSilencedName) });
  }
  for (const persp of ['npc', 'player'] as const) {
    const list = autos.filter((a) => a.persp === persp);
    const named = list.some((a) => a.sil);
    // without `_Sil` names, a second plugin event of the same perspective is the suppressed one
    const ordered = named
      ? list
      : [...list].sort((a, b) => b.f.meanGain - a.f.meanGain || a.f.e.id - b.f.e.id);
    ordered.forEach((a, i) => {
      const sil = named ? a.sil : i > 0;
      const role: WeaponEventRole =
        persp === 'npc' ? (sil ? 'npcSilencedAuto' : 'npcAuto') : sil ? 'playerSilencedAuto' : 'playerAuto';
      if (out.roles[role as keyof typeof out.roles] === undefined) {
        out.roles[role as keyof typeof out.roles] = a.f.e.id;
        assign(a.f.e.id, role);
      } else assign(a.f.e.id, 'other');
    });
  }

  // 2. reload families (adjacent ids, short clips)
  const free = feats.filter((f) => !assigned.has(f.e.id));
  for (const fam of idFamilies(free.map((f) => f.e.id))) {
    const members = fam.filter((id) => reloadLike(byId.get(id) as Features));
    if (members.length < 2) continue;
    for (const id of orderFamily(members)) {
      out.reload.push(id);
      assign(id, 'reload');
    }
  }

  // 3. single shots: 1P = multichannel clips; 3P = alternatives of mono clips. Fire sounds are in-memory
  //    PCM (instant start) while foley is Vorbis, so PCM candidates win and only PCM twins count as
  //    suppressed variants.
  const player: Features[] = [];
  const npc: Features[] = [];
  for (const f of feats) {
    if (assigned.has(f.e.id) || f.plugins.length || !f.clips.length) continue;
    if (f.clips.some((v) => v.channels >= 3)) player.push(f);
    else if (f.clips.every((v) => v.channels === 1) && (eventHasAlternatives(f.e) || f.clips.length >= 2))
      npc.push(f);
  }
  const isPcm = (f: Features) => f.clips.every((v) => v.kind === 'pcm');
  if (!npc.some(isPcm) && player.length && out.roles.npcAuto === undefined) {
    // launchers: a lone mono PCM clip next to the 3-channel 1P clip
    for (const f of feats)
      if (
        !assigned.has(f.e.id) &&
        !f.plugins.length &&
        f.clips.length &&
        isPcm(f) &&
        f.clips.every((v) => v.channels === 1) &&
        f.dur <= RELOAD_MAX
      )
        npc.push(f);
  }
  const pickSingles = (list: Features[], loud: 'npcSingle' | 'playerSingle', quiet: WeaponEventRole) => {
    if (!list.length) return;
    // PCM first; the suppressed twin is the quieter (then shorter) one
    const sorted = [...list].sort(
      (a, b) =>
        Number(isPcm(b)) - Number(isPcm(a)) ||
        (Math.abs(a.meanGain - b.meanGain) >= 1 ? b.meanGain - a.meanGain : b.dur - a.dur) ||
        a.e.id - b.e.id,
    );
    out.roles[loud] = sorted[0].e.id;
    assign(sorted[0].e.id, loud);
    const twin = sorted[1];
    if (twin && isPcm(twin) === isPcm(sorted[0])) {
      out.roles[quiet as keyof typeof out.roles] = twin.e.id;
      assign(twin.e.id, quiet);
    }
    for (const f of sorted.slice(1)) if (!assigned.has(f.e.id)) assign(f.e.id, 'other');
  };
  pickSingles(npc, 'npcSingle', 'npcSilencedSingle');
  pickSingles(player, 'playerSingle', 'playerSilencedSingle');

  for (const f of feats) {
    if (!assigned.has(f.e.id)) out.eventRoles[f.e.id] = 'other';
    if (out.eventRoles[f.e.id] === 'other') out.other.push(f.e.id);
  }
  out.identifiable = out.roles.npcSingle !== undefined || out.roles.npcAuto !== undefined;
  return out;
}
