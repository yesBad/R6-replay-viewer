/**
 * Event resolution: Event → actions (Play / PlayEvent) → containers → leaves → `WwiseVoice`s.
 *
 *   RanSeq   — every playlist child is an alternative (random or sequence pick)
 *   Switch   — the children of the selected state (opts.switches[group] ?? default switch);
 *              if that package is empty, the first non-empty package (opts.switchFallback)
 *   Layer / ActorMixer / MusicSegment — every child plays together
 *   Sound    — one voice (codec source) or, for source plugins, one voice per FxCustom media ref
 *
 * Gain/pitch/LPF/HPF/InitialDelay are summed along the leaf's parent chain (actor-mixer hierarchy, any
 * bank), the action's delay is added, Loop comes from the leaf, attenuation from the nearest node that
 * overrides positioning.
 */
import type { WwiseBank, WwiseVoice } from '../../contracts';
import { getObject } from './bank';
import {
  ACTION,
  type ActionObject,
  type AttenuationObject,
  type EventObject,
  type FxObject,
  HIRC,
  type HircObject,
  isNodeObject,
  type LayerObject,
  type MusicRanSeqObject,
  type MusicSegmentObject,
  type MusicTrackObject,
  type NodeBase,
  type NodeObject,
  PROP,
  pluginType,
  propF32,
  propU32,
  RANSEQ_CONTINUOUS,
  RANSEQ_MODE,
  type RanSeqObject,
  type RtpcCurve,
  type SoundObject,
  type SwitchObject,
} from './hirc';
import type { WwiseAttenuation, WwiseRtpc } from './types';

export interface ResolveOptions {
  /**
   * Bank to look in first. Event ids are NOT unique across banks: 190 ids (e.g. the reload parts
   * 0x71175D30…, in 25 weapon banks) are duplicated into several banks. In the current install every
   * copy resolves to the same media, but pass the weapon's bank so voices report the bank that holds them.
   */
  bankId?: number;
  /** Switch/state group id → selected state id (otherwise each container's default). */
  switches?: Record<number, number> | Map<number, number>;
  /** When the selected switch package is empty: take the first non-empty one (default) or nothing. */
  switchFallback?: 'first' | 'none';
  /** Max container depth below an action target (default 32). */
  maxDepth?: number;
  /** Max voices per event (default 4096). */
  maxVoices?: number;
}

export type ResolvedKind =
  | 'sound'
  | 'random'
  | 'sequence'
  | 'switch'
  | 'layer'
  | 'mixer'
  | 'music'
  | 'missing'
  | 'cycle'
  | 'other';

/** Resolution tree (for UIs, classification and variant building). */
export interface ResolvedNode {
  id: number;
  type: number;
  kind: ResolvedKind;
  /** Branch weight inside a random/sequence parent (Wwise weights, 50000 = default). */
  weight?: number;
  children: ResolvedNode[];
  /** Leaf voices (sound / music track). */
  voices?: WwiseVoice[];
  /** Switch: group, selected state, and whether the fallback package was used. */
  switch?: { groupId: number; stateId: number; fallback: boolean };
}

export interface ResolvedAction {
  id: number;
  actionType: number;
  targetId: number;
  delayMs: number;
  /** Play / PlayEvent targets (absent for Stop, SetSwitch, …). */
  tree?: ResolvedNode;
}

export interface ResolvedEvent {
  eventId: number;
  bankId?: number;
  actions: ResolvedAction[];
  voices: WwiseVoice[];
  truncated: boolean;
}

// ─────────────── object lookup across banks ───────────────

interface GlobalIndex {
  /** Bank map entries the index was built from (identity-checked by `refreshBankIndex`). */
  snapshot: Map<number, WwiseBank>;
  /** Object id → keys (in the bank map) of the banks holding it. */
  byId: Map<number, number[]>;
}

const globalIndex = new WeakMap<Map<number, WwiseBank>, GlobalIndex>();

function bankIndex(banks: Map<number, WwiseBank>, validate: boolean): GlobalIndex {
  let gi = globalIndex.get(banks);
  let stale = !gi || gi.snapshot.size !== banks.size;
  if (gi && !stale && validate)
    for (const [k, b] of banks)
      if (gi.snapshot.get(k) !== b) {
        stale = true;
        break;
      }
  if (!gi || stale) {
    const byId = new Map<number, number[]>();
    for (const [k, b] of banks)
      for (const oid of b.objects.keys()) {
        const l = byId.get(oid);
        if (l) l.push(k);
        else byId.set(oid, [k]);
      }
    gi = { snapshot: new Map(banks), byId };
    globalIndex.set(banks, gi);
  }
  return gi;
}

/**
 * Rebuild the cross-bank object index if any bank was added, removed or replaced since it was built.
 * Called once per `resolveEventTree`; call it yourself after mutating the map between `findObject`s.
 */
export function refreshBankIndex(banks: Map<number, WwiseBank>): void {
  bankIndex(banks, true);
}

/** Every bank holding an object with this id (index built lazily, rebuilt when the map size changes). */
export function banksWithObject(banks: Map<number, WwiseBank>, id: number): WwiseBank[] {
  const out: WwiseBank[] = [];
  for (const k of bankIndex(banks, false).byId.get(id) ?? []) {
    const b = banks.get(k);
    if (b?.objects.has(id)) out.push(b);
  }
  return out;
}

function tryObject(bank: WwiseBank, id: number): HircObject | undefined {
  try {
    return getObject(bank, id);
  } catch {
    return undefined; // size mismatch: treat as absent here (checkBank / --sweep report it)
  }
}

/**
 * Find + parse (strictly) an object: preferred bank first, then any bank. Objects that fail the strict
 * size check are skipped, so a malformed node resolves as 'missing' instead of aborting the event.
 */
export function findObject(
  banks: Map<number, WwiseBank>,
  id: number,
  preferBank?: number,
): { bank: WwiseBank; obj: HircObject } | undefined {
  const pref = preferBank !== undefined ? banks.get(preferBank) : undefined;
  if (pref?.objects.has(id)) {
    const obj = tryObject(pref, id);
    if (obj) return { bank: pref, obj };
  }
  for (const b of banksWithObject(banks, id)) {
    if (b === pref) continue;
    const obj = tryObject(b, id);
    if (obj) return { bank: b, obj };
  }
  return undefined;
}

// ─────────────── chain accumulation ───────────────

interface Chain {
  gainDb: number;
  pitchCents: number;
  lpf: number;
  hpf: number;
  delayMs: number;
  gainRand: [number, number];
  pitchRand: [number, number];
  attenuationId?: number;
}

function nodeOf(o: HircObject): NodeBase | undefined {
  return isNodeObject(o) ? o.node : undefined;
}

/** Sum props over `leaf` and its parent chain (parentId links, any bank; cycle-safe). */
function accumulateChain(banks: Map<number, WwiseBank>, leaf: NodeObject, bankId: number): Chain {
  const c: Chain = {
    gainDb: 0,
    pitchCents: 0,
    lpf: 0,
    hpf: 0,
    delayMs: 0,
    gainRand: [0, 0],
    pitchRand: [0, 0],
  };
  const seen = new Set<number>();
  let attDecided = false;
  let nearestAtt: number | undefined;
  let cur: HircObject | undefined = leaf;
  let curBank = bankId;
  while (cur && !seen.has(cur.id) && seen.size < 64) {
    seen.add(cur.id);
    const n = nodeOf(cur);
    if (!n) break;
    const p = n.props;
    c.gainDb += (propF32(p, PROP.Volume) ?? 0) + (propF32(p, PROP.MakeUpGain) ?? 0);
    c.pitchCents += propF32(p, PROP.Pitch) ?? 0;
    c.lpf += propF32(p, PROP.LPF) ?? 0;
    c.hpf += propF32(p, PROP.HPF) ?? 0;
    c.delayMs += (propF32(p, PROP.InitialDelay) ?? 0) * 1000;
    const rv = n.ranged[PROP.Volume];
    if (rv) {
      c.gainRand[0] += rv[0];
      c.gainRand[1] += rv[1];
    }
    const rp = n.ranged[PROP.Pitch];
    if (rp) {
      c.pitchRand[0] += rp[0];
      c.pitchRand[1] += rp[1];
    }
    const att = propU32(p, PROP.AttenuationID);
    if (att !== undefined && nearestAtt === undefined) nearestAtt = att;
    const parentId = n.parentId;
    if (!attDecided && (n.positioning.overrideParent || !parentId)) {
      attDecided = true;
      if (n.positioning.attenuationEnabled !== false && att) c.attenuationId = att;
    }
    if (!parentId) break;
    const next = findObject(banks, parentId, curBank);
    if (!next) break;
    cur = next.obj;
    curBank = next.bank.id;
  }
  if (!attDecided && nearestAtt) c.attenuationId = nearestAtt;
  c.lpf = Math.min(100, Math.max(0, c.lpf));
  c.hpf = Math.min(100, Math.max(0, c.hpf));
  return c;
}

// ─────────────── game-parameter curves (unit 131) ───────────────

/** RTPC parameter ids (bank v154) the engine models: Volume, Pitch, LPF, HPF, MakeUpGain. */
const RTPC_PARAM: Readonly<Record<number, WwiseRtpc['param']>> = {
  0: 'volume',
  1: 'pitch',
  2: 'lpf',
  3: 'hpf',
  5: 'volume',
};
/** Curve scaling 2: dB (points store gain − 1, as the attenuation curves do). */
const SCALING_DB = 2;
/** Curve point shape: constant (hold until the next point). */
const INTERP_CONSTANT = 9;

/** One RTPC curve → engine units; undefined for parameters the engine does not model and non-game-parameter drivers. */
export function rtpcCurve(c: RtpcCurve): WwiseRtpc | undefined {
  const param = RTPC_PARAM[c.paramId];
  if (!param || c.rtpcType !== 0 || !c.points.length) return undefined;
  const y = (v: number): number => {
    if (param !== 'volume') return v;
    return c.scaling === SCALING_DB ? Math.max(0, 1 + v) : 10 ** (v / 20);
  };
  return withShape(
    { gp: c.rtpcId >>> 0, param, points: c.points.map((p) => [round4(p.from), round4(y(p.to))]) },
    c.points,
  );
}

function withShape(r: WwiseRtpc, pts: { interp: number }[]): WwiseRtpc {
  if (pts.length > 1 && pts.slice(0, -1).every((p) => p.interp === INTERP_CONSTANT)) r.step = true;
  return r;
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * The game-parameter curves that shape a voice: the RTPCs of its node and of every parent (any bank), plus,
 * where a parent is a layer (blend) container, the crossfade and RTPCs of each blend track that holds the
 * child on the voice's branch.
 */
export function chainRtpcs(banks: Map<number, WwiseBank>, leaf: NodeObject, bankId: number): WwiseRtpc[] {
  const out: WwiseRtpc[] = [];
  const add = (cs: RtpcCurve[]) => {
    for (const c of cs) {
      const r = rtpcCurve(c);
      if (r) out.push(r);
    }
  };
  const seen = new Set<number>();
  let cur: HircObject | undefined = leaf;
  let curBank = bankId;
  while (cur && !seen.has(cur.id) && seen.size < 64) {
    seen.add(cur.id);
    const n = nodeOf(cur);
    if (!n) break;
    add(n.rtpcs);
    if (!n.parentId) break;
    const next = findObject(banks, n.parentId, curBank);
    if (!next) break;
    if (next.obj.type === HIRC.LayerCntr) {
      const childId = cur.id;
      for (const track of (next.obj as LayerObject).layers) {
        const a = track.assoc.find((x) => x.childId === childId);
        if (!a) continue;
        if (track.rtpcId && a.points.length)
          out.push(
            withShape(
              {
                gp: track.rtpcId >>> 0,
                param: 'blend',
                points: a.points.map((p) => [round4(p.from), round4(Math.min(1, Math.max(0, p.to)))]),
              },
              a.points,
            ),
          );
        add(track.rtpcs);
      }
    }
    cur = next.obj;
    curBank = next.bank.id;
  }
  return out;
}

/** Volume-curve point (dB scaling stores y ∈ [−1, 0] as gain − 1) → dB, clamped to −96. */
export function curveGainToDb(y: number): number {
  const g = 1 + y;
  return g <= 1.5849e-5 ? -96 : Math.max(-96, 20 * Math.log10(g));
}

/** Summarise an Attenuation object (dry volume curve, LPF and spread curves, cone). */
export function attenuationInfo(a: AttenuationObject): WwiseAttenuation {
  const curve = (slot: number) => {
    const ci = a.curveToUse[slot];
    return ci !== undefined && ci >= 0 ? a.curves[ci] : undefined;
  };
  const vol = curve(0);
  const volume: [number, number][] = vol
    ? vol.points.map((p) => [p.from, vol.scaling === 2 ? curveGainToDb(p.to) : p.to])
    : [];
  const info: WwiseAttenuation = {
    id: a.id,
    maxDistance: vol?.points[vol.points.length - 1]?.from ?? 0,
    volume,
  };
  const lpf = curve(3);
  if (lpf) info.lpf = lpf.points.map((p) => [p.from, p.to]);
  const spread = curve(5);
  if (spread) info.spread = spread.points.map((p) => [p.from, p.to]);
  if (a.cone)
    info.cone = { inside: a.cone.inside, outside: a.cone.outside, outsideVolume: a.cone.outsideVolume };
  return info;
}

// ─────────────── tree walk ───────────────

interface WalkCtx {
  banks: Map<number, WwiseBank>;
  opts: ResolveOptions;
  maxDepth: number;
  maxVoices: number;
  voiceCount: number;
  truncated: boolean;
  attCache: Map<number, WwiseAttenuation | null>;
  eventStack: Set<number>;
}

function switchState(opts: ResolveOptions, groupId: number): number | undefined {
  const s = opts.switches;
  if (!s) return undefined;
  return s instanceof Map ? s.get(groupId) : s[groupId];
}

function attenuationFor(ctx: WalkCtx, id: number | undefined, bankId: number): WwiseAttenuation | undefined {
  if (!id) return undefined;
  let hit = ctx.attCache.get(id);
  if (hit === undefined) {
    const f = findObject(ctx.banks, id, bankId);
    hit = f && f.obj.type === HIRC.Attenuation ? attenuationInfo(f.obj as AttenuationObject) : null;
    ctx.attCache.set(id, hit);
  }
  return hit ?? undefined;
}

function sourceKind(streamType: number): WwiseVoice['source'] {
  return streamType === 2 ? 'stream' : streamType === 1 ? 'prefetch' : 'inmemory';
}

/** State passed down the container tree. */
interface Down {
  /** Ids from the action to the current node's parent. */
  path: number[];
  depth: number;
  /** Action delay (ms) — InitialDelay props come from the leaf's parent chain. */
  delayMs: number;
  /** Inside a continuous RanSeq with infinite loop count. */
  loop: boolean;
}

function soundVoices(ctx: WalkCtx, s: SoundObject | MusicTrackObject, bankId: number, d: Down): WwiseVoice[] {
  const chain = accumulateChain(ctx.banks, s, bankId);
  const loopRaw = propU32(s.node.props, PROP.Loop);
  const ownLoop = loopRaw !== undefined && loopRaw !== 1;
  const base = {
    gainDb: chain.gainDb,
    pitchCents: chain.pitchCents,
    loop: ownLoop || d.loop,
    delayMs: chain.delayMs + d.delayMs,
    path: [...d.path, s.id],
    soundId: s.id,
    bankId,
  } satisfies Partial<WwiseVoice>;
  const extras: Partial<WwiseVoice> = {};
  if (chain.lpf) extras.lpf = chain.lpf;
  if (chain.hpf) extras.hpf = chain.hpf;
  if (chain.gainRand[0] || chain.gainRand[1]) extras.gainRandDb = chain.gainRand;
  if (chain.pitchRand[0] || chain.pitchRand[1]) extras.pitchRandCents = chain.pitchRand;
  if (base.loop) {
    extras.loopCount = ownLoop ? loopRaw : 0;
    // unit 131: what the game's parameters (drone velocity, RPM, …) do to a loop while it plays
    const rtpc = chainRtpcs(ctx.banks, s, bankId);
    if (rtpc.length) extras.rtpc = rtpc;
  }
  const att = attenuationFor(ctx, chain.attenuationId, bankId);
  if (att) extras.attenuation = att;

  const sources =
    s.type === HIRC.Sound
      ? [{ src: s.source, offsetMs: 0 }]
      : s.sources.map((src) => {
          const pl = s.playlist.find((p) => p.sourceId === src.sourceId);
          return { src, offsetMs: pl ? pl.playAt : 0 };
        });
  const out: WwiseVoice[] = [];
  for (const { src, offsetMs } of sources) {
    if (pluginType(src.pluginId) === 2) {
      const fx = findObject(ctx.banks, src.sourceId, bankId);
      const fxo =
        fx && (fx.obj.type === HIRC.FxCustom || fx.obj.type === HIRC.FxShareSet)
          ? (fx.obj as FxObject)
          : undefined;
      const media = fxo?.media.length ? fxo.media : [{ index: 0, mediaId: 0 }];
      for (const m of media)
        out.push({
          ...base,
          ...extras,
          delayMs: base.delayMs + offsetMs,
          mediaId: m.mediaId,
          source: 'plugin',
          pluginId: src.pluginId,
          ...(fxo?.wavName ? { pluginName: fxo.wavName } : {}),
        });
    } else {
      out.push({
        ...base,
        ...extras,
        delayMs: base.delayMs + offsetMs,
        mediaId: src.sourceId,
        source: sourceKind(src.streamType),
        pluginId: src.pluginId,
        cacheId: src.cacheId,
        inMemSize: src.inMemSize,
      });
    }
  }
  return out;
}

function walk(ctx: WalkCtx, id: number, preferBank: number, d: Down, weight?: number): ResolvedNode {
  const node: ResolvedNode = { id, type: 0, kind: 'missing', children: [] };
  if (weight !== undefined) node.weight = weight;
  if (d.path.includes(id)) {
    node.kind = 'cycle';
    return node;
  }
  if (d.depth > ctx.maxDepth || ctx.voiceCount >= ctx.maxVoices) {
    ctx.truncated = true;
    node.kind = 'other';
    return node;
  }
  const f = findObject(ctx.banks, id, preferBank);
  if (!f) return node;
  const { obj, bank } = f;
  node.type = obj.type;
  const kids = (ids: number[], weights?: Map<number, number>, loop = d.loop) => {
    const down: Down = { path: [...d.path, id], depth: d.depth + 1, delayMs: d.delayMs, loop };
    for (const cid of ids) {
      if (ctx.voiceCount >= ctx.maxVoices) {
        ctx.truncated = true;
        break;
      }
      node.children.push(walk(ctx, cid, bank.id, down, weights?.get(cid)));
    }
  };
  switch (obj.type) {
    case HIRC.Sound: {
      node.kind = 'sound';
      node.voices = soundVoices(ctx, obj as SoundObject, bank.id, d);
      ctx.voiceCount += node.voices.length;
      break;
    }
    case HIRC.MusicTrack: {
      node.kind = 'sound';
      node.voices = soundVoices(ctx, obj as MusicTrackObject, bank.id, d);
      ctx.voiceCount += node.voices.length;
      break;
    }
    case HIRC.RanSeqCntr: {
      const r = obj as RanSeqObject;
      node.kind = r.mode === RANSEQ_MODE.Random ? 'random' : 'sequence';
      const list = r.playlist.length ? r.playlist : r.children.map((c) => ({ id: c, weight: 50000 }));
      const loops = (r.bits & RANSEQ_CONTINUOUS) !== 0 && r.loopCount === 0;
      kids(
        list.map((p) => p.id),
        new Map(list.map((p) => [p.id, p.weight])),
        d.loop || loops,
      );
      break;
    }
    case HIRC.SwitchCntr: {
      const s = obj as SwitchObject;
      node.kind = 'switch';
      const want = switchState(ctx.opts, s.groupId) ?? s.defaultSwitch;
      let pkg = s.packages.find((p) => p.switchId === want && p.nodes.length);
      let fallback = false;
      if (!pkg && ctx.opts.switchFallback !== 'none') {
        pkg = s.packages.find((p) => p.nodes.length);
        fallback = !!pkg;
      }
      node.switch = { groupId: s.groupId, stateId: pkg?.switchId ?? want, fallback };
      if (pkg) kids(pkg.nodes);
      break;
    }
    case HIRC.LayerCntr:
    case HIRC.ActorMixer:
      node.kind = obj.type === HIRC.LayerCntr ? 'layer' : 'mixer';
      kids((obj as { children: number[] }).children);
      break;
    case HIRC.MusicSegment:
      node.kind = 'layer';
      kids((obj as MusicSegmentObject).children);
      break;
    case HIRC.MusicRanSeq: {
      node.kind = 'music';
      const ids: number[] = [];
      const visit = (items: MusicRanSeqObject['playlist']) => {
        for (const it of items) {
          if (it.segmentId && !ids.includes(it.segmentId)) ids.push(it.segmentId);
          visit(it.children);
        }
      };
      visit((obj as MusicRanSeqObject).playlist);
      kids(ids.length ? ids : (obj as MusicRanSeqObject).children);
      break;
    }
    case HIRC.MusicSwitch:
      node.kind = 'music';
      kids((obj as { children: number[] }).children);
      break;
    default:
      node.kind = 'other';
  }
  return node;
}

function actionDelayMs(a: ActionObject): number {
  return propU32(a.props, PROP.DelayTime) ?? 0;
}

function resolveEventInner(ctx: WalkCtx, eventId: number, preferBank: number | undefined): ResolvedEvent {
  const res: ResolvedEvent = { eventId, actions: [], voices: [], truncated: false };
  const ev = findObject(ctx.banks, eventId, preferBank);
  if (!ev || ev.obj.type !== HIRC.Event || ctx.eventStack.has(eventId)) return res;
  ctx.eventStack.add(eventId);
  res.bankId = ev.bank.id;
  for (const aid of (ev.obj as EventObject).actions) {
    const af = findObject(ctx.banks, aid, ev.bank.id);
    if (!af || af.obj.type !== HIRC.Action) continue;
    const a = af.obj as ActionObject;
    const kind = a.actionType >> 8;
    const ra: ResolvedAction = {
      id: a.id,
      actionType: a.actionType,
      targetId: a.targetId,
      delayMs: actionDelayMs(a),
    };
    if (kind === ACTION.Play || kind === ACTION.PlayAndContinue) {
      const prefer = a.bankId && ctx.banks.has(a.bankId) ? a.bankId : af.bank.id;
      ra.tree = walk(ctx, a.targetId, prefer, { path: [a.id], depth: 0, delayMs: ra.delayMs, loop: false });
    } else if (kind === ACTION.PlayEvent) {
      const sub = resolveEventInner(ctx, a.targetId, af.bank.id);
      ra.tree = {
        id: a.targetId,
        type: HIRC.Event,
        kind: 'layer',
        children: sub.actions.flatMap((x) => (x.tree ? [x.tree] : [])),
      };
    }
    res.actions.push(ra);
  }
  ctx.eventStack.delete(eventId);
  for (const ra of res.actions) if (ra.tree) collectVoices(ra.tree, res.voices);
  res.truncated = ctx.truncated;
  return res;
}

/**
 * Flatten voices; `weight` = probability of reaching the voice on one trigger: product over random
 * parents of child weight / sum of sibling weights, and 1/n per sequence parent (long-run share).
 */
function collectVoices(n: ResolvedNode, out: WwiseVoice[], p = 1): void {
  if (n.voices) for (const v of n.voices) out.push(p !== 1 ? { ...v, weight: p } : v);
  const kids = n.children;
  if (!kids.length) return;
  if (n.kind === 'random') {
    const sum = kids.reduce((s, c) => s + Math.max(0, c.weight ?? 50000), 0);
    for (const c of kids) collectVoices(c, out, sum > 0 ? (p * Math.max(0, c.weight ?? 50000)) / sum : 0);
  } else if (n.kind === 'sequence') {
    for (const c of kids) collectVoices(c, out, p / kids.length);
  } else for (const c of kids) collectVoices(c, out, p);
}

function makeCtx(banks: Map<number, WwiseBank>, opts: ResolveOptions): WalkCtx {
  return {
    banks,
    opts,
    maxDepth: opts.maxDepth ?? 32,
    maxVoices: opts.maxVoices ?? 4096,
    voiceCount: 0,
    truncated: false,
    attCache: new Map(),
    eventStack: new Set(),
  };
}

/** Resolve an event to its actions and container tree (plus the flattened voices). */
export function resolveEventTree(
  banks: Map<number, WwiseBank>,
  eventId: number,
  opts: ResolveOptions = {},
): ResolvedEvent {
  refreshBankIndex(banks);
  return resolveEventInner(makeCtx(banks, opts), eventId >>> 0, opts.bankId);
}

/** Every voice an event can play (switch defaults, all random/sequence children, all layers). */
export function resolveEvent(
  banks: Map<number, WwiseBank>,
  eventId: number,
  opts: ResolveOptions = {},
): WwiseVoice[] {
  return resolveEventTree(banks, eventId, opts).voices;
}

// ─────────────── variants (SoundRecipe-shaped) ───────────────

export interface EventVariants {
  /** Pick mode of the outermost branching container. */
  pick: 'random' | 'sequence' | 'first';
  /** Each variant = voices that start together. */
  variants: WwiseVoice[][];
  truncated: boolean;
}

function variantsOf(n: ResolvedNode, cap: number, state: { truncated: boolean }): WwiseVoice[][] {
  if (n.voices) return n.voices.length ? [n.voices] : [];
  const parts = n.children.map((c) => variantsOf(c, cap, state)).filter((v) => v.length);
  if (!parts.length) return [];
  if (n.kind === 'random' || n.kind === 'sequence' || n.kind === 'music') {
    const all = parts.flat();
    if (all.length > cap) state.truncated = true;
    return all.slice(0, cap);
  }
  // layer / mixer / switch (the walk keeps only the selected package, whose nodes all play together):
  // every child together → cartesian product of the children's alternatives
  let acc: WwiseVoice[][] = [[]];
  for (const p of parts) {
    const next: WwiseVoice[][] = [];
    for (const a of acc)
      for (const b of p) {
        if (next.length >= cap) {
          state.truncated = true;
          break;
        }
        next.push([...a, ...b]);
      }
    acc = next;
  }
  return acc;
}

function outerPick(n: ResolvedNode): EventVariants['pick'] {
  if (n.kind === 'random') return 'random';
  if (n.kind === 'sequence') return 'sequence';
  for (const c of n.children) {
    const p = outerPick(c);
    if (p !== 'first') return p;
  }
  return 'first';
}

/** Group an event's voices into simultaneous-layer variants (for `SoundRecipe.variants`). */
export function eventVariants(
  banks: Map<number, WwiseBank>,
  eventId: number,
  opts: ResolveOptions & { maxVariants?: number } = {},
): EventVariants {
  const ev = resolveEventTree(banks, eventId, opts);
  const cap = opts.maxVariants ?? 64;
  const state = { truncated: ev.truncated };
  const roots = ev.actions.flatMap((a) => (a.tree ? [a.tree] : []));
  const top: ResolvedNode = { id: eventId, type: HIRC.Event, kind: 'layer', children: roots };
  const variants = variantsOf(top, cap, state);
  let pick: EventVariants['pick'] = 'first';
  for (const r of roots) {
    pick = outerPick(r);
    if (pick !== 'first') break;
  }
  return { pick, variants, truncated: state.truncated };
}
