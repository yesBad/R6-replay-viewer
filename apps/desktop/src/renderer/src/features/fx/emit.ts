/**
 * Particle evaluation (unit 42). Everything here is a pure function of (event, age) plus static scene
 * queries (ground height, wall reach) that do not depend on time, so any frame can be computed directly at
 * any replay time: seeking backwards or forwards gives the same picture as playing up to that time.
 *
 * Motion is closed-form: x(τ) = x0 + v0·(1 − e^(−kτ))/k + (g/k)·(τ − (1 − e^(−kτ))/k) on z, clamped to the
 * ground for heavy particles. Looping emitters (fire, thermite) respawn each particle every `life` seconds
 * with per-cycle random parameters, gated by the event's emission span.
 */
import type { Vec3 } from '@r6/shared';
import {
  type BlindSpec,
  type CloudSpec,
  type Layer,
  type LightSpec,
  MUZZLE,
  muzzleFlashTint,
  type RGB,
  recipeOf,
  SURFACE_DEBRIS,
  SURFACE_DUST,
  TILE,
} from './recipes';
import { Rng } from './rng';
import { type SpritePick, sprites } from './sprites';
import type { FxEvent } from './timeline';

/** Receives particles. Returns false when full (the caller stops emitting). */
export interface Sink {
  push(p: Particle): boolean;
}

export interface Particle {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  rot: number;
  r: number;
  g: number;
  b: number;
  a: number;
  /** Atlas cell; for flipbooks also the next frame's cell and the blend towards it (unit 44). */
  tile: number;
  tile2: number;
  blend: number;
  add: number;
  lit: number;
  /** Streak vector (replay frame, m); zero = camera-facing sprite. */
  sx: number;
  sy: number;
  sz: number;
  /** Sun visibility 0..1 for lit particles. */
  sun: number;
}

export interface EmitEnv {
  /** Ground height under the event (static). */
  ground(ev: FxEvent): number;
  /** Fraction (0..1] of `len` a cloud puff can travel from the event centre along `dir` (walls). */
  reach(ev: FxEvent, index: number, dir: Vec3, len: number): number;
  /** Sun visibility of the event position 0..1 (indoors 0). */
  sunVis(ev: FxEvent): number;
  /** Particle count multiplier (quality). */
  density: number;
}

export const FLAT_ENV: EmitEnv = {
  ground: (ev) => ev.pos[2] - 0.05,
  reach: () => 1,
  sunVis: () => 0,
  density: 1,
};

const TAU = Math.PI * 2;
const UP: Vec3 = [0, 0, 1];

export function smoothstep(a: number, b: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a || 1e-9)));
  return t * t * (3 - 2 * t);
}

function lerp3(a: RGB, b: RGB, u: number, s = 1): [number, number, number] {
  return [(a[0] + (b[0] - a[0]) * u) * s, (a[1] + (b[1] - a[1]) * u) * s, (a[2] + (b[2] - a[2]) * u) * s];
}

/** Orthonormal basis (t1, t2) perpendicular to n. */
function basis(n: Vec3): [Vec3, Vec3] {
  const a: Vec3 = Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const t1: Vec3 = [a[1] * n[2] - a[2] * n[1], a[2] * n[0] - a[0] * n[2], a[0] * n[1] - a[1] * n[0]];
  const l = Math.hypot(t1[0], t1[1], t1[2]) || 1;
  t1[0] /= l;
  t1[1] /= l;
  t1[2] /= l;
  const t2: Vec3 = [n[1] * t1[2] - n[2] * t1[1], n[2] * t1[0] - n[0] * t1[2], n[0] * t1[1] - n[1] * t1[0]];
  return [t1, t2];
}

/** Direction for a layer (unit vector). */
export function direction(L: Layer, rng: Rng, normal: Vec3 | undefined, out: Vec3): Vec3 {
  switch (L.dir) {
    case 'sphere':
      return rng.sphere(out);
    case 'ring': {
      const a = rng.next() * TAU;
      const z = rng.range(-0.12, 0.2);
      const r = Math.sqrt(1 - z * z);
      out[0] = Math.cos(a) * r;
      out[1] = Math.sin(a) * r;
      out[2] = z;
      return out;
    }
    case 'hemi': {
      rng.sphere(out);
      const n = normal ?? UP;
      const d = out[0] * n[0] + out[1] * n[1] + out[2] * n[2];
      if (d < 0) {
        out[0] -= 2 * d * n[0];
        out[1] -= 2 * d * n[1];
        out[2] -= 2 * d * n[2];
      }
      return out;
    }
    default: {
      const n = L.dir === 'up' ? UP : (normal ?? UP);
      const ct = 1 - rng.next() * (1 - Math.cos(L.spread));
      const st = Math.sqrt(Math.max(0, 1 - ct * ct));
      const ph = rng.next() * TAU;
      const [t1, t2] = basis(n);
      const a = st * Math.cos(ph);
      const b = st * Math.sin(ph);
      out[0] = t1[0] * a + t2[0] * b + n[0] * ct;
      out[1] = t1[1] * a + t2[1] * b + n[1] * ct;
      out[2] = t1[2] * a + t2[2] * b + n[2] * ct;
      return out;
    }
  }
}

/** Displacement and velocity after τ with drag k and vertical acceleration g. */
export function ballistic(v0: Vec3, k: number, g: number, tau: number, pos: Vec3, vel: Vec3): void {
  if (k > 1e-3) {
    const e = Math.exp(-k * tau);
    const f = (1 - e) / k;
    pos[0] = v0[0] * f;
    pos[1] = v0[1] * f;
    pos[2] = v0[2] * f + (g / k) * (tau - f);
    vel[0] = v0[0] * e;
    vel[1] = v0[1] * e;
    vel[2] = v0[2] * e + g * f;
  } else {
    pos[0] = v0[0] * tau;
    pos[1] = v0[1] * tau;
    pos[2] = v0[2] * tau + 0.5 * g * tau * tau;
    vel[0] = v0[0];
    vel[1] = v0[1];
    vel[2] = v0[2] + g * tau;
  }
}

/** Fade-in / fade-out envelope over normalised life u. */
export function lifeAlpha(L: Pick<Layer, 'fadeIn' | 'fadeOut'>, u: number): number {
  const fi = L.fadeIn > 0 ? Math.min(1, u / L.fadeIn) : 1;
  const fo = u <= L.fadeOut ? 1 : 1 - (u - L.fadeOut) / Math.max(1e-6, 1 - L.fadeOut);
  return Math.max(0, fi * fo);
}

/** Envelope of a looping emitter at emission time e over a span: fade in 0.3 s, die down over the last 1 s. */
export function spanEnvelope(e: number, span: number): number {
  return smoothstep(0, 0.3, e) * (1 - smoothstep(Math.max(0, span - 1), span, e));
}

const _p: Particle = {
  x: 0,
  y: 0,
  z: 0,
  w: 0,
  h: 0,
  rot: 0,
  r: 0,
  g: 0,
  b: 0,
  a: 0,
  tile: 0,
  tile2: 0,
  blend: 0,
  add: 0,
  lit: 0,
  sx: 0,
  sy: 0,
  sz: 0,
  sun: 0,
};
const _pick: SpritePick = { tile: 0, tile2: 0, blend: 0, colored: false };

/** Luminance of a tint: sprites that carry their own colour keep the tint's brightness, not its hue. */
function lum(c: readonly number[]): number {
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

/** Set the particle's cells from the sprite table (unit 44) and neutralise the tint of coloured sprites. */
function applySprite(p: Particle, tile: number, key: string | undefined, u: number, r: number): void {
  sprites().pick(tile, key, u, r, _pick);
  p.tile = _pick.tile;
  p.tile2 = _pick.tile2;
  p.blend = _pick.blend;
  if (_pick.colored) p.r = p.g = p.b = lum([p.r, p.g, p.b]);
}
/** Value of an n × 4 table over u ∈ [0, 1] (linear between samples), component k. */
export function sample4(t: Float32Array, u: number, k: number): number {
  const n = t.length >> 2;
  if (n <= 1) return t[k] ?? 0;
  const f = Math.min(1, Math.max(0, u)) * (n - 1);
  const i = Math.min(n - 2, Math.floor(f));
  const w = f - i;
  return t[i * 4 + k] * (1 - w) + t[(i + 1) * 4 + k] * w;
}

/** Sheet position (0..1, < 0 = random variant) of a particle of layer L at age τ, life fraction u. */
function sheetU(L: Layer, key: string | undefined, u: number, tau: number): number {
  if (L.frame === 'random') return -1;
  if (L.frame === 'fps' && L.fps && key) {
    const frames = sprites().get(key)?.frames ?? 0;
    if (frames > 1) return Math.min(1, (tau * L.fps) / frames);
  }
  return u;
}

const _dir: Vec3 = [0, 0, 0];
const _off: Vec3 = [0, 0, 0];
const _pos: Vec3 = [0, 0, 0];
const _vel: Vec3 = [0, 0, 0];
const _v0: Vec3 = [0, 0, 0];

/** Birth state of one particle (event-relative time, position and initial velocity). */
export interface Spawn {
  t0: number;
  life: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Seed of the particle within its layer (sub-emitter particles: parent, event and index). */
  seed: number;
}

/** Most events one parent particle fires for a sub-emitter (keeps periodic trails bounded). */
export const MAX_CHILD_EVENTS = 16;
/** Sub-emitter nesting the renderer follows (nitro: carrier → arc streak → trail smoke). */
const MAX_CHILD_DEPTH = 3;

const newSpawn = (): Spawn => ({ t0: 0, life: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, seed: 0 });

/**
 * Direction, speed and offset of a particle of layer L from `rng` (after its delay and life draws), so the
 * rng continues with the per-particle draw parameters (size, roll, frame).
 */
function spawnFrom(ev: FxEvent, L: Layer, rng: Rng, scale: number, out: Spawn): void {
  direction(L, rng, ev.normal, _dir);
  const speed = rng.range(L.speed[0], L.speed[1]) * Math.sqrt(scale);
  out.vx = _dir[0] * speed;
  out.vy = _dir[1] * speed;
  out.vz = _dir[2] * speed;
  const off = rng.range(L.offset[0], L.offset[1]) * scale;
  if (off > 0) {
    rng.sphere(_off);
    if (L.dir === 'ring' || L.dir === 'up') _off[2] = Math.abs(_off[2]) * 0.2;
  } else _off[0] = _off[1] = _off[2] = 0;
  let lx = 0;
  let ly = 0;
  let lz = 0;
  if (L.lift) {
    const n = L.dir === 'normal' ? (ev.normal ?? UP) : UP;
    lx = n[0] * L.lift * scale;
    ly = n[1] * L.lift * scale;
    lz = n[2] * L.lift * scale;
  }
  out.x = ev.pos[0] + _off[0] * off + lx;
  out.y = ev.pos[1] + _off[1] * off + ly;
  out.z = ev.pos[2] + _off[2] * off + lz;
}

/** Root particle i of a burst layer: delay, life, then `spawnFrom` from the particle's rng. */
function rootSpawn(ev: FxEvent, li: number, L: Layer, i: number, scale: number, out: Spawn): Rng {
  const rng = new Rng(ev.id, li, i);
  out.t0 = rng.range(L.delay[0], L.delay[1]);
  out.life = rng.range(L.life[0], L.life[1]);
  out.seed = i;
  spawnFrom(ev, L, rng, scale, out);
  return rng;
}

/** Event times (s after the parent's birth) at which a parent particle of `life` s fires link `c`. */
export function childEventTimes(c: NonNullable<Layer['parent']>, life: number): number[] {
  if (c.type === 1) return [life];
  if (!(c.interval > 0)) return [0];
  const step = Math.max(c.interval, life / MAX_CHILD_EVENTS);
  const out: number[] = [];
  for (let k = 0; k < MAX_CHILD_EVENTS && k * step < life; k++) out.push(k * step);
  return out;
}

/**
 * Birth states of every particle of layer `li` (root burst layers: their count; sub-emitters: `count`
 * per parent particle and event), in a stable order. Closed form like the rest: a sub-emitter particle
 * starts where its parent is at the event time, along the parent's direction (`inherit`, velocity mode 7)
 * or in its own cone around it.
 */
export function layerSpawns(
  ev: FxEvent,
  layers: readonly Layer[],
  li: number,
  scale: number,
  density: number,
  depth = 0,
): Spawn[] {
  const L = layers[li];
  const out: Spawn[] = [];
  const c = L?.parent;
  if (!L || L.emit === 'loop') return out;
  if (!c) {
    const count = Math.max(L.count > 1 ? 1 : 0, Math.round(L.count * density));
    for (let i = 0; i < count; i++) {
      const s = newSpawn();
      rootSpawn(ev, li, L, i, scale, s);
      out.push(s);
    }
    return out;
  }
  const P = layers[c.layer];
  if (!P || depth >= MAX_CHILD_DEPTH || c.layer === li) return out;
  const parents = layerSpawns(ev, layers, c.layer, scale, density, depth + 1);
  const vs = Math.sqrt(scale);
  const axis: Vec3 = [0, 0, 1];
  for (const p of parents) {
    const times = childEventTimes(c, p.life);
    for (let e = 0; e < times.length; e++) {
      const te = times[e];
      _v0[0] = p.vx;
      _v0[1] = p.vy;
      _v0[2] = p.vz;
      ballistic(_v0, P.drag, P.accel, te, _pos, _vel);
      const vl = Math.hypot(_vel[0], _vel[1], _vel[2]);
      if (vl > 1e-4) {
        axis[0] = _vel[0] / vl;
        axis[1] = _vel[1] / vl;
        axis[2] = _vel[2] / vl;
      } else {
        axis[0] = axis[1] = 0;
        axis[2] = 1;
      }
      const px = p.x + _pos[0];
      const py = p.y + _pos[1];
      const pz = p.z + _pos[2];
      for (let k = 0; k < c.count; k++) {
        const seed = (p.seed * MAX_CHILD_EVENTS + e) * 64 + k;
        const rng = new Rng(ev.id, li, seed, 31);
        const s = newSpawn();
        s.seed = seed;
        s.t0 = p.t0 + te;
        s.life = rng.range(L.life[0], L.life[1]);
        if (c.inherit) {
          _dir[0] = axis[0];
          _dir[1] = axis[1];
          _dir[2] = axis[2];
        } else direction(L, rng, axis, _dir);
        const speed = rng.range(L.speed[0], L.speed[1]) * vs;
        s.vx = _dir[0] * speed;
        s.vy = _dir[1] * speed;
        s.vz = _dir[2] * speed;
        s.x = px;
        s.y = py;
        s.z = pz;
        out.push(s);
      }
    }
  }
  return out;
}

/** Draw one particle of layer L born as `s`, at age τ (`rng`: the particle's, after its spawn draws). */
function drawParticle(
  L: Layer,
  rng: Rng,
  s: Spawn,
  tau: number,
  scale: number,
  ground: number,
  sun: number,
  key: string | undefined,
  color0: RGB,
  color1: RGB,
  env2: number,
  sink: Sink,
): number {
  const u = tau / s.life;
  const lut = L.lut;
  const a = L.alpha * lifeAlpha(L, u) * env2 * (lut ? sample4(lut, u, 0) : 1);
  if (a <= 0.002) return 0;
  _v0[0] = s.vx;
  _v0[1] = s.vy;
  _v0[2] = s.vz;
  ballistic(_v0, L.drag, L.accel, tau, _pos, _vel);
  const s0 = rng.range(L.size[0], L.size[1]) * scale;
  let w: number;
  let h: number;
  if (L.sizeCurve) {
    // decoded: absolute size over age (or life), one random draw per particle for both axes
    const sr = rng.next();
    const su = L.sizeSpan ? tau / L.sizeSpan : u;
    w = (sample4(L.sizeCurve, su, 0) + sr * sample4(L.sizeCurve, su, 1)) * scale;
    h = (sample4(L.sizeCurve, su, 2) + sr * sample4(L.sizeCurve, su, 3)) * scale;
  } else {
    w = s0 * (1 + (L.grow - 1) * (1 - (1 - u) * (1 - u)));
    h = w * (L.aspect ?? 1);
  }
  let z = s.z + _pos[2];
  if (z < ground + h * 0.3) z = ground + h * 0.3;
  const ls = L.lutScale ?? 1;
  const col: [number, number, number] = lut
    ? [sample4(lut, u, 1) * ls, sample4(lut, u, 2) * ls, sample4(lut, u, 3) * ls]
    : lerp3(color0, color1, u);
  const rot = rng.next() * TAU + rng.range(-L.spin, L.spin) * tau;
  const p = _p;
  p.x = s.x + _pos[0];
  p.y = s.y + _pos[1];
  p.z = z;
  p.w = w;
  p.h = h;
  p.rot = rot;
  p.r = col[0];
  p.g = col[1];
  p.b = col[2];
  p.a = a;
  const r = rng.next();
  applySprite(p, L.tiles[0] + Math.floor(r * (L.tiles[1] - L.tiles[0] + 1)), key, sheetU(L, key, u, tau), r);
  p.add = L.add;
  p.lit = L.lit;
  p.sun = sun;
  if (L.stretch > 0) {
    p.sx = _vel[0] * L.stretch;
    p.sy = _vel[1] * L.stretch;
    p.sz = _vel[2] * L.stretch;
  } else p.sx = p.sy = p.sz = 0;
  return sink.push(p) ? 1 : -1;
}

const _spawn = newSpawn();

function emitLayer(
  ev: FxEvent,
  li: number,
  layers: readonly Layer[],
  age: number,
  scale: number,
  env: EmitEnv,
  sink: Sink,
): number {
  const L = layers[li];
  // carriers (no sheet) only move the sub-emitters they spawn
  if (L.hidden) return 0;
  if (L.surfaces && !(ev.surface && L.surfaces.includes(ev.surface))) return 0;
  let pushed = 0;
  const ground = L.floor ? env.ground(ev) : Number.NEGATIVE_INFINITY;
  const sun = L.lit > 0 ? env.sunVis(ev) : 0;
  let color0 = L.color0;
  let color1 = L.color1;
  let key = L.key;
  // impacts: the surface's own dust / debris sprites and colours (unit 44; decoded layers carry their own)
  if (ev.kind === 'impactPuff' && ev.surface && !L.src) {
    if (L.tiles[0] === TILE.dust[0]) {
      color0 = color1 = SURFACE_DUST[ev.surface];
      key = sprites().impactKey(ev.surface, 'dust') ?? key;
    } else if (L.tiles[0] === TILE.debris[0]) {
      color0 = color1 = SURFACE_DEBRIS[ev.surface];
      key = sprites().impactKey(ev.surface, 'debris') ?? key;
    }
  }
  if (L.parent) {
    for (const s of layerSpawns(ev, layers, li, scale, env.density)) {
      const tau = age - s.t0;
      if (tau < 0 || tau > s.life) continue;
      const rng = new Rng(ev.id, li, s.seed, 37);
      const n = drawParticle(L, rng, s, tau, scale, ground, sun, key, color0, color1, 1, sink);
      if (n < 0) return -1;
      pushed += n;
    }
    return pushed;
  }
  const count = Math.max(L.count > 1 ? 1 : 0, Math.round(L.count * env.density));
  for (let i = 0; i < count; i++) {
    let rng: Rng;
    let tau: number;
    let env2 = 1;
    if (L.emit === 'loop') {
      const r0 = new Rng(ev.id, li, i, 7);
      const life = r0.range(L.life[0], L.life[1]);
      const phase = r0.next() * life;
      const c = Math.floor((age + phase) / life);
      tau = age + phase - c * life;
      const emitAt = age - tau;
      if (emitAt < 0 || emitAt > ev.span) continue;
      env2 = spanEnvelope(emitAt, ev.span);
      if (env2 <= 0.001) continue;
      rng = new Rng(ev.id, li, i, c + 11);
      _spawn.t0 = emitAt;
      _spawn.life = life;
      _spawn.seed = i;
      spawnFrom(ev, L, rng, scale, _spawn);
    } else {
      rng = rootSpawn(ev, li, L, i, scale, _spawn);
      tau = age - _spawn.t0;
      if (tau < 0 || tau > _spawn.life) continue;
    }
    const n = drawParticle(L, rng, _spawn, tau, scale, ground, sun, key, color0, color1, env2, sink);
    if (n < 0) return -1;
    pushed += n;
  }
  return pushed;
}

/** Settled-cloud expansion (0..1) at age for a puff that settles after `t` s. */
export function expansion(age: number, t: number): number {
  const u = Math.min(1, Math.max(0, age / t));
  return 1 - (1 - u) ** 3;
}

/** Overall opacity envelope of a cloud (0..1) at age. */
export function cloudEnvelope(c: CloudSpec, age: number): number {
  // unit 59: the effect set's fade (in and out) when the library has it
  if (c.envelope) return Math.max(0, Math.min(1, keyed(c.envelope, age)));
  return smoothstep(0, 0.35, age) * (1 - smoothstep(c.hold, c.hold + c.fade, age));
}

function emitCloud(ev: FxEvent, c: CloudSpec, age: number, env: EmitEnv, sink: Sink): number {
  const count = Math.max(1, Math.round(c.count * env.density));
  const ground = env.ground(ev);
  const sun = env.sunVis(ev);
  // unit 59: the set's fade in and out (the game's puffs are born in place and fade together) and the drift
  const fade = c.envelope ? Math.max(0, Math.min(1, keyed(c.envelope, age))) : smoothstep(0, 0.3, age);
  const drift = c.drift ?? 1;
  let pushed = 0;
  for (let i = 0; i < count; i++) {
    const rng = new Rng(ev.id, 101, i);
    const rr = rng.next() ** 0.6;
    const ang = rng.next() * TAU;
    const h = c.height * rng.next() ** 1.25;
    const len = Math.hypot(rr * c.radius, h);
    _dir[0] = (Math.cos(ang) * rr * c.radius) / (len || 1);
    _dir[1] = (Math.sin(ang) * rr * c.radius) / (len || 1);
    _dir[2] = h / (len || 1);
    const reach = len > 0.05 ? env.reach(ev, i, _dir, len) : 1;
    const settle = c.expand * (0.25 + 0.75 * rr) * rng.range(0.8, 1.15);
    const k = expansion(age, settle);
    const holdEnd = c.hold + rng.range(-0.8, 0.8) - rr * 1.2;
    const out = c.envelope ? 1 : 1 - smoothstep(holdEnd, holdEnd + c.fade, age);
    const a = c.alpha * rng.range(0.75, 1) * fade * out;
    const w1 = rng.range(0.15, 0.35);
    const ph = rng.next() * TAU;
    const s0 = rng.range(c.size[0], c.size[1]);
    const tint = rng.range(0.9, 1.04);
    const rot0 = rng.next() * TAU;
    const spin = rng.range(-0.12, 0.12) * drift;
    const r = rng.next();
    const tile = c.tiles[0] + Math.floor(r * (c.tiles[1] - c.tiles[0] + 1));
    if (a <= 0.002) continue;
    const d = len * reach * k;
    const size = s0 * (0.4 + 0.6 * k) * (1 + 0.05 * drift * Math.sin(age * 0.6 + ph));
    const p = _p;
    p.x = ev.pos[0] + _dir[0] * d + Math.sin(age * w1 + ph) * 0.18 * drift;
    p.y = ev.pos[1] + _dir[1] * d + Math.cos(age * w1 * 1.3 + ph) * 0.18 * drift;
    p.z = Math.max(ground + size * 0.32, ground + _dir[2] * d + 0.02 * age * drift);
    p.w = size;
    p.h = size;
    p.rot = rot0 + spin * age;
    p.r = c.color[0] * tint;
    p.g = c.color[1] * tint;
    p.b = c.color[2] * tint;
    p.a = a;
    // settled puffs: one still frame per puff (no flipbook over the cloud's 10 s life)
    applySprite(p, tile, c.key ?? 'cloud', -1, r);
    p.add = 0;
    p.lit = c.lit;
    p.sun = sun;
    p.sx = p.sy = p.sz = 0;
    if (!sink.push(p)) return -1;
    pushed++;
  }
  return pushed;
}

/** Emit every particle of an event at `age` s after its start. Returns -1 when the sink filled up. */
export function emitEvent(ev: FxEvent, age: number, env: EmitEnv, sink: Sink): number {
  if (age < 0 || ev.t + age > ev.end) return 0;
  const r = recipeOf(ev.kind, ev.surface);
  let n = 0;
  if (r.cloud) {
    const c = emitCloud(ev, r.cloud, age, env, sink);
    if (c < 0) return -1;
    n += c;
  }
  for (let li = 0; li < r.layers.length; li++) {
    const c = emitLayer(ev, li, r.layers, age, r.scale, env, sink);
    if (c < 0) return -1;
    n += c;
  }
  return n;
}

/** Importance order under the particle cap: clouds first (they block sight), impact puffs last. */
export function byPriority(a: FxEvent, b: FxEvent): number {
  return a.priority - b.priority || a.t - b.t || a.id - b.id;
}

/**
 * Emit the events active at t, most important first (sorts `active` in place). When the sink fills, the
 * remaining, less important events are skipped. Returns false when the cap was reached.
 */
export function emitActive(active: FxEvent[], t: number, env: EmitEnv, sink: Sink): boolean {
  active.sort(byPriority);
  for (const ev of active) if (emitEvent(ev, t - ev.t, env, sink) < 0) return false;
  return true;
}

/** Deterministic flicker 0..1 (sum of incommensurate sines). */
export function flicker(t: number, seed: number): number {
  const s = seed * 1.618;
  return (
    0.5 +
    0.25 * Math.sin(t * 23.7 + s) +
    0.15 * Math.sin(t * 41.3 + s * 2.1) +
    0.1 * Math.sin(t * 9.1 + s * 3.7)
  );
}

/** Light intensity (candela-like, three's physically based units) of an event at age. */
/** Piecewise-linear value of a keyed curve at x (held at the ends). */
export function keyed(c: { t: readonly number[]; v: readonly number[] }, x: number): number {
  const n = Math.min(c.t.length, c.v.length);
  if (!n) return 0;
  if (x <= c.t[0]) return c.v[0];
  for (let i = 1; i < n; i++)
    if (x <= c.t[i]) {
      const span = c.t[i] - c.t[i - 1];
      const w = span > 0 ? (x - c.t[i - 1]) / span : 1;
      return c.v[i - 1] + (c.v[i] - c.v[i - 1]) * w;
    }
  return c.v[n - 1];
}

export function lightIntensity(spec: LightSpec, ev: Pick<FxEvent, 'id' | 'span'>, age: number): number {
  if (age < 0) return 0;
  if (spec.curve) return age > spec.dur ? 0 : spec.peak * Math.max(0, keyed(spec.curve, age));
  if (spec.decay <= 0) {
    // looping (fire / thermite): for the emission span, flickering
    if (age > ev.span + 0.6) return 0;
    const env =
      smoothstep(0, spec.rise, age) * (1 - smoothstep(Math.max(0, ev.span - 0.8), ev.span + 0.6, age));
    const f = 1 - spec.flicker + spec.flicker * 2 * flicker(age, ev.id) * 0.9;
    return spec.peak * env * Math.max(0, f);
  }
  if (age > spec.dur) return 0;
  const k = age < spec.rise ? age / spec.rise : Math.exp(-(age - spec.rise) / spec.decay);
  return spec.peak * k * (1 - smoothstep(spec.dur * 0.7, spec.dur, age));
}

export function eventLight(ev: FxEvent, age: number): { intensity: number; spec: LightSpec } | null {
  const spec = recipeOf(ev.kind).light;
  if (!spec) return null;
  const i = lightIntensity(spec, ev, age);
  return i > 0.01 ? { intensity: i, spec } : null;
}

/** Cloud density (0..~1) at point p (replay frame) for a cloud event at age; 0 for other kinds. */
export function cloudDensityAt(ev: FxEvent, age: number, p: Readonly<Vec3>, ground = ev.pos[2]): number {
  const c = recipeOf(ev.kind).cloud;
  if (!c || age < 0) return 0;
  const env = cloudEnvelope(c, age);
  if (env <= 0) return 0;
  const e = Math.max(0.25, expansion(age, c.expand * 0.8));
  const rx = c.radius * e;
  const rz = c.height * 0.65 * e + 0.4;
  const dx = (p[0] - ev.pos[0]) / rx;
  const dy = (p[1] - ev.pos[1]) / rx;
  const dz = (p[2] - (ground + c.height * 0.4)) / rz;
  const q = Math.sqrt(dx * dx + dy * dy + dz * dz);
  return env * c.alpha * (1 - smoothstep(0.5, 1.05, q));
}

/** Optical depth of active clouds along segment a → b (sum of density × metres). */
export function cloudOpticalDepth(
  clouds: readonly { ev: FxEvent; age: number; ground?: number }[],
  a: Readonly<Vec3>,
  b: Readonly<Vec3>,
  steps = 16,
): number {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  if (!clouds.length || len <= 0) return 0;
  const p: Vec3 = [0, 0, 0];
  let sum = 0;
  for (let s = 0; s < steps; s++) {
    const u = (s + 0.5) / steps;
    p[0] = a[0] + (b[0] - a[0]) * u;
    p[1] = a[1] + (b[1] - a[1]) * u;
    p[2] = a[2] + (b[2] - a[2]) * u;
    for (const c of clouds) sum += cloudDensityAt(c.ev, c.age, p, c.ground);
  }
  return (sum * len) / steps;
}

/** White-out amount (0..max) for an exposure (0..1) at age after a stun / flash. */
export function blindAt(spec: BlindSpec, exposure: number, age: number): number {
  if (exposure <= 0 || age < 0) return 0;
  // unit 59: the game's white-out curve (strength × exposure); its shape does not change with the exposure
  if (spec.curve) {
    const c = keyed(spec.curve, age);
    return c < 0.01 ? 0 : spec.max * exposure * Math.min(1, c);
  }
  const hold = spec.hold * exposure;
  const v = age <= hold ? 1 : Math.exp(-(age - hold) / spec.fade);
  return v < 0.01 ? 0 : spec.max * exposure * v;
}

/**
 * Exposure (0..1) of a viewer to a flash: requires line of sight; full within `near` m, none beyond `far`
 * m; facing the flash counts fully, facing away 35 %.
 */
export function flashExposure(
  spec: BlindSpec,
  eye: Readonly<Vec3>,
  forward: Readonly<Vec3>,
  flash: Readonly<Vec3>,
  lineOfSight: boolean,
): number {
  if (!lineOfSight) return 0;
  const dx = flash[0] - eye[0];
  const dy = flash[1] - eye[1];
  const dz = flash[2] - eye[2];
  const d = Math.hypot(dx, dy, dz);
  const dist = 1 - smoothstep(spec.near, spec.far, d);
  if (dist <= 0) return 0;
  const c = d > 1e-3 ? (dx * forward[0] + dy * forward[1] + dz * forward[2]) / d : 1;
  return dist * (0.35 + 0.65 * smoothstep(-0.2, 0.7, c));
}

// ── muzzle ──

export interface MuzzlePose {
  pos: Vec3;
  /** Barrel direction (unit). */
  fwd: Vec3;
}

/**
 * Unit 59: size of a barrel's flash mesh against the default flash (141709239999): along the barrel and
 * across it (bounding boxes of the meshes).
 */
export interface MuzzleScale {
  len: number;
  width: number;
}

const UNIT_SCALE: MuzzleScale = { len: 1, width: 1 };

/** Scale of a flash mesh from its bounding-box size (m: across, across, along). */
export function muzzleScaleOf(extent: readonly number[]): MuzzleScale {
  const ref = MUZZLE.meshExtent;
  const len = extent[2] > 0 ? extent[2] / ref[2] : 1;
  const width = Math.max(extent[0], extent[1]) > 0 ? Math.max(extent[0], extent[1]) / ref[0] : 1;
  return { len, width };
}

/** Muzzle flash particles for one fired round at `age` (core star + 2 petals along the barrel). */
let meshFlash = true;

/** Test A/B (unit 52): draw the game's flash mesh (default) or unit 42's procedural flash. */
export function setMeshMuzzleFlash(on: boolean): void {
  meshFlash = on;
}

/** The muzzle flash is the game's mesh (the library has its sheets and the A/B switch is on). */
export function meshMuzzleFlash(): boolean {
  return meshFlash && sprites().has('fx.muzzleStar');
}

/**
 * The muzzle flash of one round at `age` s. `eye` (replay frame) is the camera: the game's flash mesh has
 * planes across and along the barrel, whose visible share depends on the view (unit 52).
 */
export function emitMuzzleFlash(
  m: MuzzlePose,
  age: number,
  seed: number,
  sink: Sink,
  eye?: Readonly<Vec3>,
  scale: Readonly<MuzzleScale> = UNIT_SCALE,
): number {
  if (age < 0 || age > MUZZLE.flash) return 0;
  if (meshMuzzleFlash()) return emitMeshFlash(m, age, seed, sink, eye, scale);
  const k = 1 - age / MUZZLE.flash;
  const rng = new Rng(seed, 3);
  const s = rng.range(0.75, 1.25) * (0.6 + 0.4 * k) * Math.sqrt(scale.len * scale.width);
  const p = _p;
  p.x = m.pos[0];
  p.y = m.pos[1];
  p.z = m.pos[2];
  p.w = p.h = 0.3 * s;
  p.rot = rng.next() * TAU;
  p.r = MUZZLE.core[0];
  p.g = MUZZLE.core[1];
  p.b = MUZZLE.core[2];
  p.a = Math.min(1, 0.35 + k);
  applySprite(p, 8, undefined, -1, 0);
  p.add = 1;
  p.lit = 0;
  p.sun = 0;
  p.sx = p.sy = p.sz = 0;
  if (!sink.push(p)) return -1;
  let n = 1;
  const petals = 1 + Math.floor(rng.next() * 2);
  for (let i = 0; i < petals; i++) {
    const len = rng.range(0.28, 0.5) * s;
    const back = i === 0 ? 0.5 : 0.35;
    p.x = m.pos[0] + m.fwd[0] * len * back;
    p.y = m.pos[1] + m.fwd[1] * len * back;
    p.z = m.pos[2] + m.fwd[2] * len * back;
    p.w = rng.range(0.1, 0.16) * s;
    p.h = 0.001;
    p.sx = m.fwd[0] * len;
    p.sy = m.fwd[1] * len;
    p.sz = m.fwd[2] * len;
    p.r = MUZZLE.petal[0];
    p.g = MUZZLE.petal[1];
    p.b = MUZZLE.petal[2];
    p.a = k;
    applySprite(p, 9, undefined, -1, 0);
    p.rot = 0;
    if (!sink.push(p)) return -1;
    n++;
  }
  return n;
}

/**
 * How much of the flash mesh's planes the camera at `eye` sees: `across` for the star plane across the
 * barrel (|cos| of the view to the barrel: full from the front, edge-on from the side), `along` for the
 * crossed flame planes along it (the sine). Without a camera, both are 1.
 */
export function flashView(m: MuzzlePose, eye?: Readonly<Vec3>): { across: number; along: number } {
  if (!eye) return { across: 1, along: 1 };
  const dx = m.pos[0] - eye[0];
  const dy = m.pos[1] - eye[1];
  const dz = m.pos[2] - eye[2];
  const d = Math.hypot(dx, dy, dz);
  const f = Math.hypot(m.fwd[0], m.fwd[1], m.fwd[2]);
  if (d < 1e-6 || f < 1e-6) return { across: 1, along: 1 };
  const c = Math.min(1, Math.abs((dx * m.fwd[0] + dy * m.fwd[1] + dz * m.fwd[2]) / (d * f)));
  return { across: c, along: Math.sqrt(1 - c * c) };
}

/**
 * The game's muzzle-flash mesh (unit 52; mesh 141709239999, texture 141709239972) drawn as particles, all
 * from one of the sheet's 8 variant rows:
 *  - its two crossed side planes (0.70 m along the barrel, 0.48 m wide, from the muzzle) as one
 *    barrel-aligned streak (edge-on from the front by itself);
 *  - its crossed small flame planes (≈ 0.35 m, centred 0.09 m out) and its front star plane (0.59 m, 0.03 m
 *    out, across the barrel) as camera-facing sprites whose opacity follows the share of the plane the
 *    camera sees (`flashView`), so the star shows from the front and the small flames from the side;
 *  - the pale sheet (mean RGB 0.90, 0.84, 0.67) is tinted with the flash material's emission
 *    (`muzzleFlashTint`: emissive colour × intensity × opacity), or without a decoded material with unit 42's
 *    `MUZZLE.core` (small flames, star) and `MUZZLE.petal` (side flames). The fade is unit 42's: the side
 *    flames by the remaining fraction of the flash, the small flames and star by 0.35 + that fraction.
 */
function emitMeshFlash(
  m: MuzzlePose,
  age: number,
  seed: number,
  sink: Sink,
  eye?: Readonly<Vec3>,
  scale: Readonly<MuzzleScale> = UNIT_SCALE,
): number {
  const rng = new Rng(seed, 3);
  const row = rng.next();
  const k = 1 - age / MUZZLE.flash;
  const view = flashView(m, eye);
  const p = _p;
  const flash = muzzleFlashTint();
  const tint = (c: readonly number[]) => {
    p.r = c[0];
    p.g = c[1];
    p.b = c[2];
  };
  p.a = k;
  p.add = 1;
  p.lit = 0;
  p.sun = 0;
  const at = (d: number) => {
    p.x = m.pos[0] + m.fwd[0] * d;
    p.y = m.pos[1] + m.fwd[1] * d;
    p.z = m.pos[2] + m.fwd[2] * d;
  };
  // side flames: base at the muzzle, along the barrel
  const len = MUZZLE.mesh.side[0] * scale.len;
  at(len / 2);
  p.w = MUZZLE.mesh.side[1] * scale.width;
  p.h = 0.001;
  p.sx = m.fwd[0] * len;
  p.sy = m.fwd[1] * len;
  p.sz = m.fwd[2] * len;
  p.rot = 0;
  applySprite(p, 9, 'fx.muzzleSide', -1, row);
  tint(flash.side);
  if (!sink.push(p)) return -1;
  p.sx = p.sy = p.sz = 0;
  // small flames (along the barrel) and the front star (across it)
  let n = 1;
  for (const [key, size, d, seen] of [
    ['fx.muzzleMid', MUZZLE.mesh.mid, MUZZLE.mesh.midAt, view.along],
    ['fx.muzzleStar', MUZZLE.mesh.star, MUZZLE.mesh.starAt, view.across],
  ] as const) {
    const rot = rng.next() * TAU;
    if (seen < 0.02) continue;
    at(d * scale.len);
    p.w = p.h = size * scale.width;
    p.rot = rot;
    applySprite(p, 8, key, -1, row);
    tint(flash.core);
    p.a = seen * Math.min(1, 0.35 + k);
    if (!sink.push(p)) return -1;
    n++;
  }
  return n;
}

/** Muzzle smoke wisp of one round at `age`, from the shot-time muzzle pose. */
export function emitMuzzleWisp(m: MuzzlePose, age: number, seed: number, sun: number, sink: Sink): number {
  if (age < 0.02 || age > MUZZLE.wisp) return 0;
  const rng = new Rng(seed, 5);
  const u = age / MUZZLE.wisp;
  const dist = (1 - Math.exp(-3 * age)) * rng.range(0.25, 0.45);
  const p = _p;
  p.x = m.pos[0] + m.fwd[0] * dist;
  p.y = m.pos[1] + m.fwd[1] * dist;
  p.z = m.pos[2] + m.fwd[2] * dist + 0.12 * age * age;
  p.w = p.h = 0.07 + 0.32 * u;
  p.rot = rng.next() * TAU + age * 0.6;
  p.r = MUZZLE.wispColor[0];
  p.g = MUZZLE.wispColor[1];
  p.b = MUZZLE.wispColor[2];
  p.a = 0.22 * (1 - u) * smoothstep(0.02, 0.08, age);
  applySprite(p, 14, undefined, -1, (((seed % 997) + 997) % 997) / 997);
  p.add = 0;
  p.lit = 1;
  p.sun = sun;
  p.sx = p.sy = p.sz = 0;
  return sink.push(p) ? 1 : -1;
}
