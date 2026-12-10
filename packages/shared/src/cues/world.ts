/**
 * Non-weapon cues (unit 28): kills / headshots / DBNO / damage, gadgets and explosions, drone engine
 * loops, defuser (plant / disable + beep cadence), round countdown / start / end / win-loss, ambience.
 */
import type { TeamIndex, Vec3 } from '../contracts/common';
import type { DeviceTrack, GameEvent, PlantEvent } from '../contracts/replay';
import type { SoundCategory, SoundRecipe } from '../contracts/sound';
import { type CueContext, catRecipe, devicePos, emit, firstRecipe, ownBoost, playerPos } from './context';
import { gadgetRecipe } from './destruction';

const dist = (a: Vec3, b: Vec3) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

// ─────────────────────────────── combat ───────────────────────────────

export function buildCombatCues(ctx: CueContext): void {
  const { round, pp } = ctx;
  const killRecipe = firstRecipe(ctx, ['kill.confirm', 'player.death']);
  const headshot = catRecipe(ctx, 'kill.headshot');
  const kills = round.events.filter((e) => e.kind === 'kill');
  for (const e of round.events) {
    if (e.kind === 'kill' || e.kind === 'death') {
      // environment deaths only when no kill-feed entry covers them
      if (e.kind === 'death' && kills.some((k) => k.victim === e.victim && Math.abs(k.t - e.t) < 2)) continue;
      const killer = e.kind === 'kill' ? e.killer : undefined;
      const boost = killer !== undefined && killer === pp ? 5 : e.victim === pp ? 3 : 0;
      const pos = playerPos(ctx, e.victim, e.t, 1.2);
      if (killRecipe)
        emit(ctx, { t: e.t, kind: 'kill', recipe: killRecipe, playerIndex: killer ?? e.victim, pos }, boost);
      if (e.kind === 'kill' && e.headshot && headshot)
        emit(
          ctx,
          { t: e.t, kind: 'headshot', recipe: headshot, playerIndex: killer ?? e.victim, pos },
          boost,
        );
    }
  }

  // DBNO: events, else rising edges of the health dbno flag
  const dbno = catRecipe(ctx, 'player.dbno');
  if (dbno) {
    const downs: { t: number; victim: number }[] = [];
    for (const e of round.events) if (e.kind === 'dbno') downs.push({ t: e.t, victim: e.victim });
    if (!downs.length) {
      for (const h of round.health) {
        if (h.playerIndex === undefined || !h.dbno) continue;
        for (let i = 0; i < h.t.length; i++)
          if (h.dbno[i] && (i === 0 || !h.dbno[i - 1])) downs.push({ t: h.t[i], victim: h.playerIndex });
      }
    }
    for (const d of downs)
      emit(
        ctx,
        {
          t: d.t,
          kind: 'dbno',
          recipe: dbno,
          playerIndex: d.victim,
          followPlayer: d.victim,
          pos: playerPos(ctx, d.victim, d.t, 1),
        },
        ownBoost(ctx, d.victim),
      );
  }

  // Damage: events, else health drops
  const npc = catRecipe(ctx, 'damage.npc');
  const self = catRecipe(ctx, 'damage.player') ?? npc;
  const hits: { t: number; victim: number; amount?: number }[] = [];
  for (const e of round.events)
    if (e.kind === 'damage') hits.push({ t: e.t, victim: e.victim, amount: e.amount });
  if (!hits.length) {
    for (const h of round.health) {
      if (h.playerIndex === undefined) continue;
      let max = 0;
      for (let i = 0; i < h.hp.length; i++) max = Math.max(max, h.hp[i]);
      for (let i = 1; i < h.hp.length; i++) {
        const drop = h.hp[i - 1] - h.hp[i];
        if (drop > 0.01 * max)
          hits.push({ t: h.t[i], victim: h.playerIndex, amount: (drop / (max || 1)) * 100 });
      }
    }
  }
  for (const h of hits) {
    const recipe = h.victim === pp ? self : npc;
    if (!recipe) continue;
    const gainDb =
      h.amount !== undefined && h.amount > 0
        ? Math.round(Math.max(-6, Math.min(3, 10 * Math.log10(h.amount / 40))) * 10) / 10
        : undefined;
    emit(
      ctx,
      {
        t: h.t,
        kind: 'damage',
        recipe,
        playerIndex: h.victim,
        followPlayer: h.victim,
        pos: playerPos(ctx, h.victim, h.t, 1.2),
        gainDb,
      },
      ownBoost(ctx, h.victim),
    );
  }
}

// ─────────────────────────────── gadgets / explosions ───────────────────────────────

/** Explosion category from a gadget name. */
export function explosionCategory(gadget: string | undefined): SoundCategory {
  const g = (gadget ?? '').toLowerCase();
  if (/frag/.test(g)) return 'explosion.frag';
  if (/claymore/.test(g)) return 'explosion.claymore';
  if (/c4|nitro/.test(g)) return 'explosion.c4';
  if (/breach|charge|kairos|hibana|pellet/.test(g)) return 'explosion.breach';
  return 'explosion.generic';
}

const GADGET_CAT: Record<string, SoundCategory | undefined> = {
  throw: 'gadget.throw',
  deploy: 'gadget.deploy',
  activate: 'gadget.deploy',
  destroy: 'gadget.destroy',
};

export function buildGadgetCues(ctx: CueContext): void {
  const { round } = ctx;
  const gadgetEvents = round.events.filter((e) => e.kind === 'gadget');
  for (const e of gadgetEvents) {
    const cat = GADGET_CAT[e.action];
    // unit 40: the gadget's own deploy / destroy sound when the soundmap names it
    const recipe = gadgetRecipe(ctx, e) ?? (cat && catRecipe(ctx, cat));
    if (!recipe) continue;
    const pos =
      e.pos ??
      (e.action === 'throw' ? undefined : devicePos(ctx, e.entityId, e.t)) ??
      playerPos(ctx, e.player, e.t, 1.2);
    emit(
      ctx,
      {
        t: e.t,
        kind: 'gadget',
        recipe,
        playerIndex: e.player,
        entityId: e.entityId,
        followPlayer: e.action === 'throw' ? e.player : undefined,
        pos: pos ? [pos[0], pos[1], pos[2]] : undefined,
      },
      ownBoost(ctx, e.player),
    );
  }

  const explosions: { t: number; pos?: Vec3; entityId?: string }[] = [];
  for (const e of round.events) {
    if (e.kind === 'explosion') {
      // `pos` is required by the contract, but read it defensively like every decoder field
      const p: Vec3 | undefined = e.pos
        ? [e.pos[0], e.pos[1], e.pos[2]]
        : (devicePos(ctx, e.entityId, e.t) ?? playerPos(ctx, e.player, e.t, 1));
      explosions.push({ t: e.t, pos: p, entityId: e.entityId });
      const recipe = firstRecipe(ctx, [explosionCategory(e.gadget), 'explosion.generic']);
      if (recipe)
        emit(ctx, { t: e.t, kind: 'explosion', recipe, playerIndex: e.player, entityId: e.entityId, pos: p });
    } else if (e.kind === 'detonate') {
      // the bomb (defuser) detonation
      const recipe = firstRecipe(ctx, ['explosion.c4', 'explosion.generic']);
      const p: Vec3 | undefined = e.pos ? [e.pos[0], e.pos[1], e.pos[2]] : undefined;
      if (recipe) emit(ctx, { t: e.t, kind: 'explosion', recipe, pos: p ?? plantSitePos(ctx) }, 5);
    }
  }

  // Thrown projectiles without decoded gadget/explosion events: throw at spawn, frag blast at despawn.
  const throwRecipe = catRecipe(ctx, 'gadget.throw');
  for (const d of round.devices) {
    if (d.kind !== 'projectile' || d.t.length === 0) continue;
    const covered = gadgetEvents.some(
      (g) =>
        (d.entityId && g.entityId === d.entityId) ||
        (g.action === 'throw' &&
          g.player !== undefined &&
          g.player === d.ownerPlayerIndex &&
          Math.abs(g.t - d.spawn) < 0.75),
    );
    if (!covered && throwRecipe) {
      const p = devicePos(ctx, d.entityId, d.spawn);
      emit(
        ctx,
        {
          t: d.spawn,
          kind: 'gadget',
          recipe: throwRecipe,
          playerIndex: d.ownerPlayerIndex,
          entityId: d.entityId,
          pos: p ?? playerPos(ctx, d.ownerPlayerIndex, d.spawn, 1.2),
        },
        ownBoost(ctx, d.ownerPlayerIndex),
      );
    }
    if (d.despawn === undefined || !/frag/i.test(d.gadget ?? '')) continue;
    const at = devicePos(ctx, d.entityId, d.despawn);
    if (!at) continue;
    const blasted = explosions.some(
      (x) =>
        x.entityId === d.entityId ||
        (Math.abs(x.t - (d.despawn as number)) < 1 && (!x.pos || dist(x.pos, at) < 4)),
    );
    const recipe = firstRecipe(ctx, ['explosion.frag', 'explosion.generic']);
    if (!blasted && recipe)
      emit(ctx, {
        t: d.despawn,
        kind: 'explosion',
        recipe,
        playerIndex: d.ownerPlayerIndex,
        entityId: d.entityId,
        pos: at,
      });
  }
}

// ─────────────────────────────── drones ───────────────────────────────

/**
 * Movement segments [start, end] of a device track (engine running while driven). A segment ends `tail`
 * seconds after its last move; moves before `spawn + grace` are ignored.
 */
export function movingSegments(
  d: DeviceTrack,
  moveSpeed: number,
  hang: number,
  end: number,
  tail = 0.25,
  grace = 0,
): [number, number][] {
  const out: [number, number][] = [];
  const { t, pos } = d;
  let segStart: number | undefined;
  let lastMove = 0;
  const stopAt = Math.min(d.despawn ?? end, end);
  const from0 = d.spawn + grace;
  for (let i = 1; i < t.length; i++) {
    const dt = t[i] - t[i - 1];
    if (!(dt > 0) || t[i] <= from0) continue;
    const dd = Math.hypot(
      pos[i * 3] - pos[i * 3 - 3],
      pos[i * 3 + 1] - pos[i * 3 - 2],
      pos[i * 3 + 2] - pos[i * 3 - 1],
    );
    if (dd < 0.005 || dd / dt < moveSpeed) continue;
    const from = Math.max(t[i - 1], t[i] - 0.1, from0);
    if (segStart === undefined) segStart = from;
    else if (from - lastMove > hang) {
      out.push([segStart, Math.min(lastMove + tail, stopAt)]);
      segStart = from;
    }
    lastMove = t[i];
  }
  if (segStart !== undefined) out.push([segStart, Math.min(lastMove + tail, stopAt)]);
  return out.filter(([a, b]) => b > a);
}

/** Unit 131: the recipe's loop layers follow the drone's velocity (the engine shapes them; see `CueOptions.rtpc`). */
export function velocityDriven(r: SoundRecipe | undefined): boolean {
  return !!r?.variants.some((v) => v.some((l) => l.rtpc?.some((c) => c.input === 'drone.velocity')));
}

/** Hops are ignored this long after spawn (the deployment throw arc is not a jump). */
const HOP_GRACE = 1;

function droneHops(d: DeviceTrack): { jump: number; land?: number }[] {
  const out: { jump: number; land?: number }[] = [];
  const { t, pos } = d;
  let jumpAt: number | undefined;
  let baseZ = 0;
  let descended = false;
  for (let i = 1; i < t.length; i++) {
    const dt = t[i] - t[i - 1];
    if (!(dt > 0)) continue;
    const z0 = pos[i * 3 - 1];
    const z1 = pos[i * 3 + 2];
    const vz = (z1 - z0) / dt;
    if (jumpAt === undefined) {
      if (t[i - 1] < d.spawn + HOP_GRACE) continue;
      if (vz > 1.5 && dt < 0.25 && (!out.length || t[i - 1] - out[out.length - 1].jump > 1)) {
        jumpAt = t[i - 1];
        baseZ = z0;
        descended = false;
      }
      continue;
    }
    if (vz < -0.5) descended = true;
    if ((descended && vz > -0.1) || z1 <= baseZ + 0.05 || t[i] - jumpAt > 3) {
      out.push({ jump: jumpAt, land: t[i] - jumpAt > 3 ? undefined : t[i] });
      jumpAt = undefined;
    }
  }
  if (jumpAt !== undefined) out.push({ jump: jumpAt });
  return out;
}

export function buildDroneCues(ctx: CueContext): void {
  const engine = catRecipe(ctx, 'drone.engine');
  const jump = catRecipe(ctx, 'drone.jump');
  const land = catRecipe(ctx, 'drone.land');
  const end = ctx.round.duration;
  // unit 131: a motor shaped by the drone's game parameters runs over whole driving spans (no restarts)
  const motor = ctx.opts.rtpc !== false && velocityDriven(engine ? ctx.map.recipes[engine] : undefined);
  const tn = ctx.tune;
  for (const d of ctx.round.devices) {
    if (d.kind !== 'drone' || d.t.length < 2) continue;
    const boost = ownBoost(ctx, d.ownerPlayerIndex);
    if (engine) {
      const segs = motor
        ? movingSegments(d, tn.droneMoveSpeed, tn.droneMotorHang, end, tn.droneMotorTail, tn.droneMotorGrace)
        : movingSegments(d, tn.droneMoveSpeed, tn.droneHang, end);
      segs.forEach(([a, b], n) => {
        const loopKey = `drone:${d.entityId}:${n}`;
        const base = {
          recipe: engine,
          playerIndex: d.ownerPlayerIndex,
          entityId: d.entityId,
          followEntity: d.entityId,
          loopKey,
        };
        emit(ctx, { ...base, t: a, kind: 'loopStart', pos: devicePos(ctx, d.entityId, a) }, boost);
        emit(ctx, { ...base, t: b, kind: 'loopStop', pos: devicePos(ctx, d.entityId, b) }, boost);
      });
    }
    for (const h of droneHops(d)) {
      if (jump)
        emit(
          ctx,
          {
            t: h.jump,
            kind: 'gadget',
            recipe: jump,
            playerIndex: d.ownerPlayerIndex,
            entityId: d.entityId,
            followEntity: d.entityId,
            pos: devicePos(ctx, d.entityId, h.jump),
          },
          boost,
        );
      if (land && h.land !== undefined)
        emit(
          ctx,
          {
            t: h.land,
            kind: 'gadget',
            recipe: land,
            playerIndex: d.ownerPlayerIndex,
            entityId: d.entityId,
            pos: devicePos(ctx, d.entityId, h.land),
          },
          boost,
        );
    }
  }
}

// ─────────────────────────────── defuser ───────────────────────────────

/** Beep interval by defuser time remaining: 1 s, then 0.5 s for the last 10 s, 0.25 s for the last 5 s. */
export function defuserBeepInterval(remaining: number): number {
  return remaining > 10 ? 1 : remaining > 5 ? 0.5 : 0.25;
}

function firstT(events: GameEvent[], pred: (e: GameEvent) => boolean, after: number): number | undefined {
  for (const e of events) if (e.t > after && pred(e)) return e.t;
  return undefined;
}

export function buildDefuserCues(ctx: CueContext): void {
  const { round } = ctx;
  let plantPos: Vec3 | undefined;
  let plantedAt: number | undefined;
  let open: { key: string; recipe: string } | undefined;
  let nKey = 0;
  const startStop = (e: { t: number; player?: number }, pos: Vec3 | undefined, startCat: SoundCategory) => {
    const recipe = catRecipe(ctx, startCat);
    if (!recipe) return;
    // a new plant / disable start ends any previous one that never got a cancel or completion
    if (open) cancel(e);
    const key = `${startCat}:${nKey++}`;
    open = { key, recipe };
    emit(
      ctx,
      { t: e.t, kind: 'defuser', recipe, playerIndex: e.player, followPlayer: e.player, pos, loopKey: key },
      ownBoost(ctx, e.player),
    );
  };
  const cancel = (e: { t: number; player?: number }) => {
    if (!open) return;
    emit(ctx, { t: e.t, kind: 'loopStop', recipe: open.recipe, playerIndex: e.player, loopKey: open.key });
    open = undefined;
  };
  const done = (e: { t: number; player?: number }, pos: Vec3 | undefined, cat: SoundCategory) => {
    open = undefined;
    const recipe = catRecipe(ctx, cat);
    if (recipe)
      emit(ctx, { t: e.t, kind: 'defuser', recipe, playerIndex: e.player, pos }, ownBoost(ctx, e.player));
  };
  let disabledAt: number | undefined;
  for (const e of round.events) {
    if (e.kind === 'plant') {
      const pos = plantPosOf(ctx, e);
      if (e.phase === 'start') startStop(e, pos, 'defuser.plantStart');
      else if (e.phase === 'cancel') cancel(e);
      else {
        done(e, pos, 'defuser.planted');
        if (plantedAt === undefined) {
          plantedAt = e.t;
          plantPos = pos;
        }
      }
    } else if (e.kind === 'defuse') {
      const pos = plantPos ?? playerPos(ctx, e.player, e.t, 0.3);
      if (e.phase === 'start') startStop(e, pos, 'defuser.disableStart');
      else if (e.phase === 'cancel') cancel(e);
      else {
        done(e, pos, 'defuser.disabled');
        if (disabledAt === undefined && plantedAt !== undefined && e.t > plantedAt) disabledAt = e.t;
      }
    }
  }
  const beep = catRecipe(ctx, 'defuser.beep');
  if (plantedAt === undefined || !beep) return;
  const ends = [
    disabledAt,
    firstT(round.events, (e) => e.kind === 'detonate', plantedAt),
    firstT(round.events, (e) => e.kind === 'roundEnd', plantedAt),
    firstT(round.events, (e) => e.kind === 'phase' && e.phase === 'end', plantedAt),
    plantedAt + ctx.tune.defuserTimer,
    round.duration,
  ].filter((x): x is number => x !== undefined && x > plantedAt);
  const stop = Math.min(...ends);
  let t = plantedAt + 1;
  for (let n = 0; t < stop - 1e-6 && n < 1000; n++) {
    emit(ctx, { t, kind: 'defuser', recipe: beep, pos: plantPos });
    t += defuserBeepInterval(ctx.tune.defuserTimer - (t - plantedAt));
  }
}

function plantPosOf(ctx: CueContext, e: PlantEvent): Vec3 | undefined {
  return e.pos ? [e.pos[0], e.pos[1], e.pos[2]] : playerPos(ctx, e.player, e.t, 0.3);
}

/** Where the defuser was planted (first completed plant), if known. */
function plantSitePos(ctx: CueContext): Vec3 | undefined {
  const e = ctx.round.events.find((x): x is PlantEvent => x.kind === 'plant' && x.phase === 'complete');
  return e ? plantPosOf(ctx, e) : undefined;
}

// ─────────────────────────────── round ───────────────────────────────

function localTeam(ctx: CueContext): TeamIndex | undefined {
  if (ctx.opts.localTeam !== undefined) return ctx.opts.localTeam;
  const players = ctx.round.players;
  if (ctx.pp !== undefined) {
    const p = players.find((x) => x.index === ctx.pp);
    if (p) return p.teamIndex;
  }
  return players.find((x) => x.isRecordingPlayer)?.teamIndex;
}

export function buildRoundCues(ctx: CueContext): void {
  const { round, tune } = ctx;
  const ev = round.events;
  const actionStart =
    round.phases.actionStart ?? ev.find((e) => e.kind === 'phase' && e.phase === 'action')?.t ?? undefined;
  if (actionStart !== undefined) {
    const beep = catRecipe(ctx, 'round.countdownBeep');
    if (beep) {
      for (let k = Math.round(tune.countdownBeeps); k >= 1; k--) {
        let t = actionStart - k;
        const c = round.clock;
        if (c) {
          for (let i = 0; i < c.t.length; i++) {
            if (c.phase[i] === 0 && c.remaining[i] <= k && c.remaining[i] > 0) {
              if (Math.abs(c.t[i] - t) < 1.5) t = c.t[i];
              break;
            }
          }
        }
        emit(ctx, { t, kind: 'round', recipe: beep });
      }
    }
    const start = catRecipe(ctx, 'round.start');
    if (start) emit(ctx, { t: actionStart, kind: 'round', recipe: start });
  }
  const endEv = ev.find((e) => e.kind === 'roundEnd');
  const endT = endEv?.t ?? ev.find((e) => e.kind === 'phase' && e.phase === 'end')?.t ?? round.phases.end;
  if (endT !== undefined && Number.isFinite(endT)) {
    const end = catRecipe(ctx, 'round.end');
    if (end) emit(ctx, { t: endT, kind: 'round', recipe: end });
    const winner = endEv?.kind === 'roundEnd' ? endEv.winnerTeam : undefined;
    const team = localTeam(ctx);
    if (winner !== undefined && team !== undefined) {
      const r = catRecipe(ctx, winner === team ? 'round.win' : 'round.loss');
      if (r) emit(ctx, { t: endT + tune.roundResultDelay, kind: 'round', recipe: r });
    }
  }
}

export function buildAmbienceCues(ctx: CueContext): void {
  const amb = catRecipe(ctx, 'ambience.map');
  if (!amb || !(ctx.round.duration > 0)) return;
  const base = { recipe: amb, loopKey: 'ambience' };
  emit(ctx, { ...base, t: Math.max(0, ctx.round.phases.prepStart || 0), kind: 'loopStart' });
  emit(ctx, { ...base, t: ctx.round.duration, kind: 'loopStop' });
}
