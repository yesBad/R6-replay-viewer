/**
 * Misc objects and pings. OWNER: unit 04.
 *
 * `6F97875F` (named "spawned" in rec-format.md) carries surface decals: record = u32 count, count × 82 B
 * entries, u32 0. Entry: u64 target surface entity · u32 type hash · u32 k · f32 rgba[4] · f32 pos[3] ·
 * f32 a[3] (surface normal-like) · f32 b[3] · f32 c[2] · f32 size · u8[2]. k = 2 types 0x4D7F5Fxx are
 * bullet impacts (one per material; counts track the shot count); k = 3 F51CEB4C appears at deaths
 * (blood); other types are unknown → kind 'decal'.
 * `C1C2B926` pings: u16 count × 57 B: f32 pos[3] · f32 w (1 = world ping, 0 = no position) · u64 A
 * (pinging playerid, or a pawn entity for death markers) · u64 B (pinged object uid or 0) · u32 ·
 * u32 alliance (3 / 4; 5 for markers) · u32 14 · u32 squad slot · u32 type (3 location, 1 object,
 * 6 death marker) · u32 · u8.
 * Map default barricades (static spawns with deployable + 351CA56E tags) are listed as 'barricade'.
 */
import type { MiscObject, Vec3 } from '@r6/shared';
import type { DecodeContext, MiscResult } from '../../contracts';
import { hex32 } from '../../core/ByteReader';
import { CHANNEL, type PacketStream } from '../../core/PacketStream';
import { isMapBarricade } from '../devices/classify';
import { allLives, scanEntities, u64s } from '../devices/entityScan';

export const DECAL_SIZE = 82;
export const PING_SIZE = 57;
export const DECAL_KIND_IMPACT = 2;
export const DECAL_BLOOD = 0xf51ceb4c;

const r3 = (v: number) => Math.round(v * 1000) / 1000;

/** Parse one decal record. */
export function parseDecals(data: Uint8Array, t: number, out: MiscObject[]): void {
  if (data.length < 4) return;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = dv.getUint32(0, true);
  for (let i = 0, o = 4; i < n && o + DECAL_SIZE <= data.length; i++, o += DECAL_SIZE) {
    const type = dv.getUint32(o + 8, true);
    const k = dv.getUint32(o + 12, true);
    const f = (at: number) => dv.getFloat32(o + at, true);
    const pos: Vec3 = [f(32), f(36), f(40)];
    if (!pos.every(Number.isFinite)) continue;
    const kind = k === DECAL_KIND_IMPACT ? 'impact' : type === DECAL_BLOOD ? 'blood' : 'decal';
    out.push({
      kind,
      t,
      pos,
      entityId: u64s(dv, o),
      data: {
        type: hex32(type),
        k,
        size: r3(f(76)),
        nx: r3(f(44)),
        ny: r3(f(48)),
        nz: r3(f(52)),
        // tangent (decal U axis, scaled by the stretch) and UV scale: elongated blood along the shot (unit 41)
        bx: r3(f(56)),
        by: r3(f(60)),
        bz: r3(f(64)),
        cu: r3(f(68)),
        cv: r3(f(72)),
      },
    });
  }
}

/** Parse one ping record. */
export function parsePings(data: Uint8Array, t: number, ctx: DecodeContext, out: MiscObject[]): void {
  if (data.length < 2) return;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const n = dv.getUint16(0, true);
  for (let i = 0, o = 2; i < n && o + PING_SIZE <= data.length; i++, o += PING_SIZE) {
    const f = (at: number) => dv.getFloat32(o + at, true);
    const who = u64s(dv, o + 16);
    const target = u64s(dv, o + 24);
    const type = dv.getUint32(o + 48, true);
    const obj: MiscObject = {
      kind: type === 6 ? 'deathMarker' : 'ping',
      t,
      data: { type, alliance: dv.getUint32(o + 36, true), slot: dv.getUint32(o + 44, true) },
    };
    if (f(12) === 1) obj.pos = [f(0), f(4), f(8)];
    const player = ctx.playerIndexById[who] ?? ctx.pawnToPlayer[who];
    if (player !== undefined) obj.playerIndex = player;
    if (target !== '0') obj.entityId = target;
    else if (ctx.pawnToPlayer[who] !== undefined) obj.entityId = who;
    out.push(obj);
  }
}

function decode(ps: PacketStream, ctx: DecodeContext): MiscResult {
  const misc: MiscObject[] = [];
  const st = ps.static(CHANNEL.spawned);
  if (st) parseDecals(st, 0, misc);
  for (const p of ps.byType(CHANNEL.spawned)) parseDecals(p.data, p.t, misc);
  const pst = ps.static(CHANNEL.pings);
  if (pst) parsePings(pst, 0, ctx, misc);
  for (const p of ps.byType(CHANNEL.pings)) parsePings(p.data, p.t, ctx, misc);
  for (const life of allLives(scanEntities(ps))) {
    const s = life.spawn;
    if (!s || !isMapBarricade(s) || !life.t.length) continue;
    const obj: MiscObject = {
      kind: 'barricade',
      t: 0,
      pos: [life.pos[0], life.pos[1], life.pos[2]],
      entityId: life.entityId,
      assetUid: s.uid,
    };
    const ends = [life.placements[0]?.parked, life.despawn].filter((x): x is number => x !== undefined);
    if (ends.length) obj.data = { despawn: Math.min(...ends) };
    // entity rotation (quaternion x,y,z,w): stands the barricade panel up in its door/window frame (unit 36)
    if (life.q.length >= 4) {
      const r4 = (v: number) => Math.round(v * 10000) / 10000;
      obj.data = { ...obj.data, qx: r4(life.q[0]), qy: r4(life.q[1]), qz: r4(life.q[2]), qw: r4(life.q[3]) };
    }
    misc.push(obj);
  }
  misc.sort((a, b) => a.t - b.t);
  return { misc };
}

export function decodeMisc(ps: PacketStream, ctx: DecodeContext): MiscResult {
  try {
    return decode(ps, ctx);
  } catch (e) {
    ctx.warnings.push(`misc: ${e instanceof Error ? e.message : String(e)}`);
    return { misc: [] };
  }
}
