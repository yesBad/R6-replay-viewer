/**
 * `getSceneAt(round, t)` → SceneSnapshot (FROZEN signature; OWNER of internals: unit 22).
 * SCAFFOLD: linear position, slerped body/view quats, held stance/lean/zoom, kills/deaths from events,
 * defuser state from plant/defuse events, scores from header, clock from ClockTrack.
 */
import {
  type DefuserState,
  type DeviceSnapshot,
  type KillEvent,
  type PlayerSnapshot,
  type Quat,
  type RoundData,
  type SceneSnapshot,
  sampleQuat,
  sampleStep,
  sampleTrack,
  sampleVec3,
  type Vec3,
} from '@r6/shared';

const MAX_GAP = 1.0;

function phaseAt(round: RoundData, t: number): SceneSnapshot['phase'] {
  const p = round.phases;
  if (t >= p.end) return 'end';
  if (p.plantAt !== undefined && t >= p.plantAt) return 'postPlant';
  if (p.actionStart !== undefined && t >= p.actionStart) return 'action';
  return 'prep';
}

export function getSceneAt(round: RoundData, t: number): SceneSnapshot {
  const deaths = new Map<number, number>();
  const dbnoAt = new Map<number, number>();
  const recentKills: KillEvent[] = [];
  let defuser: SceneSnapshot['defuser'] = { state: 'none' };
  for (const e of round.events) {
    if (e.t > t) break;
    if (e.kind === 'kill') {
      deaths.set(e.victim, e.t);
      if (t - e.t < 6) recentKills.push(e);
    } else if (e.kind === 'dbno') dbnoAt.set(e.victim, e.t);
    else if (e.kind === 'revive') dbnoAt.delete(e.player);
    else if (e.kind === 'plant') {
      const st: DefuserState = e.phase === 'start' ? 'planting' : e.phase === 'complete' ? 'planted' : 'none';
      defuser = { state: st, pos: e.pos ?? defuser.pos, player: e.player, since: e.t };
    } else if (e.kind === 'defuse') {
      const st: DefuserState =
        e.phase === 'start' ? 'defusing' : e.phase === 'complete' ? 'defused' : 'planted';
      defuser = { ...defuser, state: st, player: e.player, since: e.t };
    } else if (e.kind === 'detonate') defuser = { ...defuser, state: 'detonated', since: e.t };
  }

  const players: PlayerSnapshot[] = round.players.map((p) => {
    const tr = round.tracks[p.index];
    const pos: Vec3 = [0, 0, 0];
    const bodyQ: Quat = [0, 0, 0, 1];
    const viewQ: Quat = [0, 0, 0, 1];
    let present = false;
    let zoom = 1;
    let stance = 0;
    let lean = 0;
    let speed = 0;
    let viewing: string | undefined;
    if (tr?.t.length) {
      present = tr.presence.length
        ? tr.presence.some((s) => t >= s.start && (s.end === undefined || t <= s.end))
        : t >= tr.t[0] && t <= tr.t[tr.t.length - 1];
      sampleVec3(tr.t, tr.pos, t, pos, { maxGap: MAX_GAP });
      if (tr.bodyT.length) sampleQuat(tr.bodyT, tr.bodyQ, t, bodyQ);
      if (tr.view?.t.length) {
        sampleQuat(tr.view.t, tr.view.q, t, viewQ);
        const zo = [1];
        sampleTrack(tr.view.t, tr.view.zoom, 1, t, zo);
        zoom = zo[0];
        stance = sampleStep(tr.view.t, tr.view.stance, t) ?? 0;
        lean = sampleStep(tr.view.t, tr.view.lean, t) ?? 0;
        const sp = [0];
        sampleTrack(tr.view.t, tr.view.speed, 1, t, sp);
        speed = sp[0];
      } else viewQ.splice(0, 4, ...bodyQ);
      viewing = tr.viewing?.find((v) => t >= v.start && (v.end === undefined || t < v.end))?.entityId;
    }
    const died = deaths.get(p.index);
    const alive = died === undefined;
    const weaponTrack = round.weapons.find((w) => w.ownerPlayerIndex === p.index);
    let weapon: PlayerSnapshot['weapon'];
    if (weaponTrack?.t.length) {
      const mag = sampleStep(weaponTrack.t, weaponTrack.magazine, t);
      const res = sampleStep(weaponTrack.t, weaponTrack.reserve, t);
      weapon = { entityId: weaponTrack.entityId, name: weaponTrack.name, magazine: mag, reserve: res };
    }
    const hpTrack = round.health.find((h) => h.playerIndex === p.index);
    const hp = hpTrack?.t.length ? sampleStep(hpTrack.t, hpTrack.hp, t) : undefined;
    return {
      index: p.index,
      teamIndex: p.teamIndex,
      name: p.name,
      operator: p.operator,
      present,
      alive,
      dbno: alive && dbnoAt.has(p.index),
      pos,
      bodyQ,
      viewQ,
      zoom,
      stance,
      lean,
      speed,
      hp,
      weapon,
      viewing,
      deadFor: died !== undefined ? t - died : undefined,
    };
  });

  const devices: DeviceSnapshot[] = [];
  for (const d of round.devices) {
    if (t < d.spawn || (d.despawn !== undefined && t > d.despawn) || !d.t.length) continue;
    const pos: Vec3 = [0, 0, 0];
    sampleVec3(d.t, d.pos, t, pos);
    let q: Quat | undefined;
    if (d.q) {
      q = [0, 0, 0, 1];
      sampleQuat(d.t, d.q, t, q);
    }
    devices.push({ entityId: d.entityId, kind: d.kind, owner: d.ownerPlayerIndex, pos, q, active: true });
  }

  let clock: number | undefined;
  if (round.clock?.t.length) {
    const out = [0];
    sampleTrack(round.clock.t, round.clock.remaining, 1, t, out);
    clock = out[0];
  }
  const scores: [number, number] =
    t >= round.phases.end ? [...round.header.finalScores] : [...round.header.startingScores];
  return { t, phase: phaseAt(round, t), clock, scores, players, devices, defuser, recentKills };
}
