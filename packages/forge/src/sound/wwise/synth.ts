/**
 * Synthetic Wwise v154 bank builder (tests and other units' fixtures). Writes exactly the layouts that
 * `hirc.ts` parses; ids/values are made up, no game data.
 *
 *   const bytes = new BankBuilder(0x1234)
 *     .sound(10, { source: { pluginId: PLUGIN.Vorbis, sourceId: 777 }, node: { parentId: 20 } })
 *     .event(30, [40]).action(40, { actionType: 0x0403, targetId: 10 })
 *     .build();
 */
import { LANGUAGE_SFX } from './bank';
import { ATTENUATION_CURVE_SLOTS, f32ToU32, HIRC, INT_PROPS, pluginType } from './hirc';
import { BinWriter } from './reader';

export interface SynthFx {
  index: number;
  fxId: number;
  bits?: number;
}

export interface SynthPositioning {
  overrideParent?: boolean;
  listenerRouting?: boolean;
  pannerType?: number;
  positionType?: number;
  /** Written when `listenerRouting`; bit3 = attenuation enabled. */
  bits3d?: number;
  automation?: { vertices: number; items: number };
}

export interface SynthStates {
  props?: { propId: number; accumType: number; inDb: number }[];
  groups?: {
    groupId: number;
    syncType?: number;
    states: { stateId: number; props?: Record<number, number> }[];
  }[];
}

export interface SynthRtpc {
  rtpcId: number;
  rtpcType?: number;
  accum?: number;
  paramId: number;
  curveId?: number;
  scaling?: number;
  points: [number, number, number?][];
}

export interface SynthNode {
  overrideFx?: boolean;
  fx?: SynthFx[];
  fxBypass?: number;
  overrideMeta?: boolean;
  meta?: SynthFx[];
  busId?: number;
  parentId?: number;
  bits?: number;
  /** Prop id → value (float, or int for INT_PROPS). */
  props?: Record<number, number>;
  ranged?: Record<number, [number, number]>;
  positioning?: SynthPositioning;
  aux?: { ids?: [number, number, number, number]; bits?: number; reflections?: number };
  adv?: {
    bits?: number;
    virtualQueue?: number;
    maxInstances?: number;
    belowThreshold?: number;
    bits2?: number;
  };
  states?: SynthStates;
  rtpcs?: SynthRtpc[];
}

export interface SynthSource {
  pluginId: number;
  streamType?: number;
  sourceId: number;
  cacheId?: number;
  inMemSize?: number;
  sourceBits?: number;
  /** Source plugins (`pluginType == 2`): inline params. */
  params?: Uint8Array;
}

export interface SynthAction {
  actionType: number;
  targetId: number;
  targetBits?: number;
  props?: Record<number, number>;
  ranged?: Record<number, [number, number]>;
  fadeCurve?: number;
  bits?: number;
  bankId?: number;
  bankType?: number;
  groupId?: number;
  stateId?: number;
  value?: { meaning?: number; base: number; min?: number; max?: number };
  exceptions?: { id: number; isBus?: number }[];
}

export interface SynthMusicNode {
  flags?: number;
  node?: SynthNode;
  children?: number[];
  meter?: { gridPeriod: number; gridOffset: number; tempo: number; beatsPerBar: number; beatValue: number };
  meterFlag?: number;
  stingers?: { triggerId: number; segmentId: number }[];
}

export interface SynthRule {
  srcIds: number[];
  dstIds: number[];
  transitionObject?: { segmentId: number };
}

export interface SynthPlaylistItem {
  segmentId: number;
  itemId: number;
  rsType?: number;
  loop?: number;
  weight?: number;
  children?: SynthPlaylistItem[];
}

function writeProps(w: BinWriter, props: Record<number, number> = {}): void {
  const ids = Object.keys(props).map(Number);
  w.u8(ids.length);
  for (const id of ids) w.u8(id);
  for (const id of ids) w.u32(INT_PROPS.has(id) ? props[id] : f32ToU32(props[id]));
}

function writeRanged(w: BinWriter, ranged: Record<number, [number, number]> = {}): void {
  const ids = Object.keys(ranged).map(Number);
  w.u8(ids.length);
  for (const id of ids) w.u8(id);
  for (const id of ids) w.f32(ranged[id][0]).f32(ranged[id][1]);
}

function writeFxSlots(w: BinWriter, fx: SynthFx[]): void {
  for (const f of fx)
    w.u8(f.index)
      .u32(f.fxId)
      .u8(f.bits ?? 0);
}

export function writePositioning(w: BinWriter, p: SynthPositioning = {}): void {
  const pt = p.positionType ?? 0;
  w.u8(
    (p.overrideParent ? 1 : 0) | (p.listenerRouting ? 2 : 0) | ((p.pannerType ?? 0) << 2) | ((pt & 3) << 5),
  );
  if (!p.listenerRouting) return;
  w.u8(p.bits3d ?? 0x08);
  if (pt === 0) return;
  const a = p.automation ?? { vertices: 1, items: 1 };
  w.u8(0).s32(0).u32(a.vertices);
  for (let i = 0; i < a.vertices; i++) w.f32(i).f32(0).f32(0).s32(100);
  w.u32(a.items);
  for (let i = 0; i < a.items; i++) w.u32(0).u32(a.vertices);
  for (let i = 0; i < a.items; i++) w.f32(1).f32(1).f32(0);
}

function writeAux(w: BinWriter, a: SynthNode['aux'] = {}): void {
  const bits = (a.bits ?? 0) | (a.ids ? 0x08 : 0);
  w.u8(bits);
  if (a.ids) for (const id of a.ids) w.u32(id);
  w.u32(a.reflections ?? 0);
}

export function writeStates(w: BinWriter, s: SynthStates = {}): void {
  const props = s.props ?? [];
  w.var(props.length);
  for (const p of props) w.var(p.propId).u8(p.accumType).u8(p.inDb);
  const groups = s.groups ?? [];
  w.var(groups.length);
  for (const g of groups) {
    w.u32(g.groupId)
      .u8(g.syncType ?? 0)
      .var(g.states.length);
    for (const st of g.states) {
      const props = st.props ?? {};
      const ids = Object.keys(props).map(Number);
      w.u32(st.stateId).u16(ids.length);
      for (const id of ids) w.u16(id);
      for (const id of ids) w.f32(props[id]);
    }
  }
}

function writeCurve(w: BinWriter, points: [number, number, number?][]): void {
  for (const [x, y, interp] of points)
    w.f32(x)
      .f32(y)
      .u32(interp ?? 4);
}

export function writeRtpcs(w: BinWriter, rtpcs: SynthRtpc[] = []): void {
  w.u16(rtpcs.length);
  for (const r of rtpcs) {
    w.u32(r.rtpcId)
      .u8(r.rtpcType ?? 0)
      .u8(r.accum ?? 2)
      .var(r.paramId)
      .u32(r.curveId ?? 0)
      .u8(r.scaling ?? 0)
      .u16(r.points.length);
    writeCurve(w, r.points);
  }
}

export function writeNodeBase(w: BinWriter, n: SynthNode = {}): void {
  const fx = n.fx ?? [];
  w.u8(n.overrideFx ? 1 : 0).u8(fx.length);
  if (fx.length) w.u8(n.fxBypass ?? 0);
  writeFxSlots(w, fx);
  const meta = n.meta ?? [];
  w.u8(n.overrideMeta ? 1 : 0).u8(meta.length);
  writeFxSlots(w, meta);
  w.u32(n.busId ?? 0)
    .u32(n.parentId ?? 0)
    .u8(n.bits ?? 0);
  writeProps(w, n.props);
  writeRanged(w, n.ranged);
  writePositioning(w, n.positioning);
  writeAux(w, n.aux);
  const adv = n.adv ?? {};
  w.u8(adv.bits ?? 0)
    .u8(adv.virtualQueue ?? 1)
    .u16(adv.maxInstances ?? 0)
    .u8(adv.belowThreshold ?? 0)
    .u8(adv.bits2 ?? 0);
  writeStates(w, n.states);
  writeRtpcs(w, n.rtpcs);
}

export function writeSource(w: BinWriter, s: SynthSource): void {
  w.u32(s.pluginId)
    .u8(s.streamType ?? 0)
    .u32(s.sourceId)
    .u32(s.cacheId ?? 0)
    .u32(s.inMemSize ?? 0)
    .u8(s.sourceBits ?? 0);
  if (pluginType(s.pluginId) === 2) {
    const p = s.params ?? new Uint8Array(0);
    w.u32(p.length).bytes(p);
  }
}

function writeChildren(w: BinWriter, ids: number[] = []): void {
  w.u32(ids.length);
  for (const id of ids) w.u32(id);
}

function writeMusicNode(w: BinWriter, m: SynthMusicNode): void {
  w.u8(m.flags ?? 0);
  writeNodeBase(w, m.node);
  writeChildren(w, m.children);
  const meter = m.meter ?? { gridPeriod: 1000, gridOffset: 0, tempo: 120, beatsPerBar: 4, beatValue: 4 };
  w.f64(meter.gridPeriod).f64(meter.gridOffset).f32(meter.tempo).u8(meter.beatsPerBar).u8(meter.beatValue);
  w.u8(m.meterFlag ?? 0);
  const st = m.stingers ?? [];
  w.u32(st.length);
  for (const s of st) w.u32(s.triggerId).u32(s.segmentId).u32(0).u32(0).s32(0).u32(0);
}

function writeRules(w: BinWriter, rules: SynthRule[] = []): void {
  w.u32(rules.length);
  for (const r of rules) {
    w.u32(r.srcIds.length);
    for (const id of r.srcIds) w.s32(id);
    w.u32(r.dstIds.length);
    for (const id of r.dstIds) w.s32(id);
    w.s32(0).u32(4).s32(0).u32(7).u32(0).u8(1); // src rule
    w.s32(0).u32(4).s32(0).u32(0).u32(0).u16(0).u16(0).u8(1).u8(0); // dst rule
    if (r.transitionObject) {
      w.u8(1).u32(r.transitionObject.segmentId);
      w.s32(0).u32(4).s32(0).s32(0).u32(4).s32(0).u8(0).u8(0);
    } else w.u8(0);
  }
}

function countItems(items: SynthPlaylistItem[]): number {
  return items.reduce((s, it) => s + 1 + countItems(it.children ?? []), 0);
}

function writePlaylistItem(w: BinWriter, it: SynthPlaylistItem): void {
  const kids = it.children ?? [];
  w.u32(it.segmentId)
    .u32(it.itemId)
    .u32(kids.length)
    .s32(it.rsType ?? -1)
    .s16(it.loop ?? 1)
    .s16(0)
    .s16(0)
    .u32(it.weight ?? 50000)
    .u16(0)
    .u8(0)
    .u8(0);
  for (const k of kids) writePlaylistItem(w, k);
}

/** Builds a bank: BKHD + HIRC (+ STID / DIDX+DATA when given). */
export class BankBuilder {
  private objs: { type: number; id: number; body: Uint8Array }[] = [];
  private stid: [number, string][] = [];
  private media: [number, Uint8Array][] = [];

  constructor(
    readonly bankId: number,
    readonly opts: { version?: number; language?: number } = {},
  ) {}

  /** Any object type with a raw body (after the id). */
  raw(type: number, id: number, body: Uint8Array | ((w: BinWriter) => void)): this {
    let b: Uint8Array;
    if (typeof body === 'function') {
      const w = new BinWriter();
      body(w);
      b = w.finish();
    } else b = body;
    this.objs.push({ type, id, body: b });
    return this;
  }

  sound(id: number, s: { source: SynthSource; node?: SynthNode }): this {
    return this.raw(HIRC.Sound, id, (w) => {
      writeSource(w, s.source);
      writeNodeBase(w, s.node);
    });
  }

  event(id: number, actions: number[]): this {
    return this.raw(HIRC.Event, id, (w) => {
      w.var(actions.length);
      for (const a of actions) w.u32(a);
    });
  }

  action(id: number, a: SynthAction): this {
    return this.raw(HIRC.Action, id, (w) => {
      w.u16(a.actionType)
        .u32(a.targetId)
        .u8(a.targetBits ?? 0);
      writeProps(w, a.props);
      writeRanged(w, a.ranged);
      const exc = () => {
        const e = a.exceptions ?? [];
        w.var(e.length);
        for (const x of e) w.u32(x.id).u8(x.isBus ?? 0);
      };
      const val = (meaning: number) => {
        const v = a.value ?? { base: 0 };
        w.u8(meaning)
          .f32(v.base)
          .f32(v.min ?? 0)
          .f32(v.max ?? 0);
      };
      const kind = a.actionType >> 8;
      if (kind >= 0x01 && kind <= 0x03) {
        w.u8(a.fadeCurve ?? 4).u8(a.bits ?? 0);
        exc();
      } else if (kind === 0x04 || kind === 0x05) {
        w.u8(a.fadeCurve ?? 4)
          .u32(a.bankId ?? 0)
          .u32(a.bankType ?? 0);
      } else if (kind === 0x06 || kind === 0x07) {
        w.u8(a.fadeCurve ?? 4);
        exc();
      } else if ((kind >= 0x08 && kind <= 0x0f) || kind === 0x20 || kind === 0x30) {
        w.u8(a.fadeCurve ?? 4);
        val(a.value?.meaning ?? 1);
        exc();
      } else if (kind === 0x12 || kind === 0x19) {
        w.u32(a.groupId ?? 0).u32(a.stateId ?? 0);
      } else if (kind === 0x13 || kind === 0x14) {
        w.u8(a.fadeCurve ?? 4).u8(a.bits ?? 0);
        val(a.value?.meaning ?? 1);
        exc();
      } else if (kind === 0x1e) {
        val(a.value?.meaning ?? 0);
        w.u8(a.bits ?? 0);
        exc();
      }
    });
  }

  ranSeq(
    id: number,
    r: {
      node?: SynthNode;
      children: number[];
      playlist?: { id: number; weight?: number }[];
      /** 0 random (default), 1 sequence. */
      mode?: number;
      randomMode?: number;
      loopCount?: number;
      bits?: number;
      avoidRepeat?: number;
    },
  ): this {
    return this.raw(HIRC.RanSeqCntr, id, (w) => {
      writeNodeBase(w, r.node);
      w.u16(r.loopCount ?? 1)
        .u16(0)
        .u16(0);
      w.f32(1000).f32(0).f32(0);
      w.u16(r.avoidRepeat ?? 1)
        .u8(0)
        .u8(r.randomMode ?? 0)
        .u8(r.mode ?? 0)
        .u8(r.bits ?? 0);
      writeChildren(w, r.children);
      const pl: { id: number; weight?: number }[] = r.playlist ?? r.children.map((c) => ({ id: c }));
      w.u16(pl.length);
      for (const p of pl) w.u32(p.id).s32(p.weight ?? 50000);
    });
  }

  switchCntr(
    id: number,
    s: {
      node?: SynthNode;
      groupType?: number;
      groupId: number;
      defaultSwitch: number;
      children: number[];
      packages: { switchId: number; nodes: number[] }[];
      params?: { nodeId: number; bits?: number; fadeOut?: number; fadeIn?: number }[];
    },
  ): this {
    return this.raw(HIRC.SwitchCntr, id, (w) => {
      writeNodeBase(w, s.node);
      w.u8(s.groupType ?? 0)
        .u32(s.groupId)
        .u32(s.defaultSwitch)
        .u8(0);
      writeChildren(w, s.children);
      w.u32(s.packages.length);
      for (const p of s.packages) {
        w.u32(p.switchId).u32(p.nodes.length);
        for (const n of p.nodes) w.u32(n);
      }
      const params: { nodeId: number; bits?: number; fadeOut?: number; fadeIn?: number }[] =
        s.params ?? s.children.map((c) => ({ nodeId: c }));
      w.u32(params.length);
      for (const p of params)
        w.u32(p.nodeId)
          .u8(p.bits ?? 0)
          .s32(p.fadeOut ?? 0)
          .s32(p.fadeIn ?? 0);
    });
  }

  actorMixer(id: number, a: { node?: SynthNode; children: number[] }): this {
    return this.raw(HIRC.ActorMixer, id, (w) => {
      writeNodeBase(w, a.node);
      writeChildren(w, a.children);
    });
  }

  layer(
    id: number,
    l: {
      node?: SynthNode;
      children: number[];
      layers?: {
        layerId: number;
        rtpcId?: number;
        /** The blend track's own RTPCs (unit 131). */
        rtpcs?: SynthRtpc[];
        assoc: { childId: number; points: [number, number][] }[];
      }[];
    },
  ): this {
    return this.raw(HIRC.LayerCntr, id, (w) => {
      writeNodeBase(w, l.node);
      writeChildren(w, l.children);
      const layers = l.layers ?? [];
      w.u32(layers.length);
      for (const ly of layers) {
        w.u32(ly.layerId);
        writeRtpcs(w, ly.rtpcs ?? []);
        w.u32(ly.rtpcId ?? 0).u8(0);
        w.u32(ly.assoc.length);
        for (const a of ly.assoc) {
          w.u32(a.childId).u32(a.points.length);
          writeCurve(w, a.points);
        }
      }
      w.u8(0);
    });
  }

  bus(
    id: number,
    b: {
      aux?: boolean;
      overrideBusId?: number;
      device?: number;
      props?: Record<number, number>;
      positioning?: SynthPositioning;
      ducks?: { busId: number; volume: number }[];
      fx?: SynthFx[];
      meta?: SynthFx[];
      rtpcs?: SynthRtpc[];
      states?: SynthStates;
    } = {},
  ): this {
    return this.raw(b.aux ? HIRC.AuxBus : HIRC.Bus, id, (w) => {
      const ob = b.overrideBusId ?? 0;
      w.u32(ob);
      if (ob === 0) w.u32(b.device ?? 0x1234);
      writeProps(w, b.props);
      writePositioning(w, b.positioning);
      writeAux(w, {});
      w.u8(0).u16(0).u32(0).u8(0);
      w.s32(1000).f32(-96);
      const ducks = b.ducks ?? [];
      w.u32(ducks.length);
      for (const d of ducks) w.u32(d.busId).f32(d.volume).s32(100).s32(200).u8(2).u8(0);
      const fx = b.fx ?? [];
      w.u8(fx.length);
      if (fx.length) w.u8(0);
      writeFxSlots(w, fx);
      const meta = b.meta ?? [];
      w.u8(meta.length);
      writeFxSlots(w, meta);
      writeRtpcs(w, b.rtpcs);
      writeStates(w, b.states);
    });
  }

  attenuation(
    id: number,
    a: {
      cone?: { inside: number; outside: number; outsideVolume: number };
      curveToUse?: number[];
      curves: { scaling: number; points: [number, number, number?][] }[];
      rtpcs?: SynthRtpc[];
    },
  ): this {
    return this.raw(HIRC.Attenuation, id, (w) => {
      w.u8(1).u8(a.cone ? 1 : 0);
      if (a.cone) w.f32(a.cone.inside).f32(a.cone.outside).f32(a.cone.outsideVolume).f32(0).f32(0);
      const use = a.curveToUse ?? [0];
      for (let i = 0; i < ATTENUATION_CURVE_SLOTS; i++) w.s8(use[i] ?? (i < 7 ? -1 : -2));
      w.u8(a.curves.length);
      for (const c of a.curves) {
        w.u8(c.scaling).u16(c.points.length);
        writeCurve(w, c.points);
      }
      writeRtpcs(w, a.rtpcs);
    });
  }

  fx(
    id: number,
    f: {
      shareSet?: boolean;
      pluginId: number;
      params?: Uint8Array;
      media?: { index: number; mediaId: number }[];
      rtpcs?: SynthRtpc[];
      states?: SynthStates;
      propValues?: { propId: number; accum?: number; value: number }[];
    },
  ): this {
    return this.raw(f.shareSet ? HIRC.FxShareSet : HIRC.FxCustom, id, (w) => {
      const p = f.params ?? new Uint8Array(0);
      w.u32(f.pluginId).u32(p.length).bytes(p);
      const media = f.media ?? [];
      w.u8(media.length);
      for (const m of media) w.u8(m.index).u32(m.mediaId);
      writeRtpcs(w, f.rtpcs);
      writeStates(w, f.states);
      const pv = f.propValues ?? [];
      w.u16(pv.length);
      for (const v of pv)
        w.var(v.propId)
          .u8(v.accum ?? 0)
          .f32(v.value);
    });
  }

  musicTrack(
    id: number,
    t: {
      sources: SynthSource[];
      playlist?: {
        trackId?: number;
        sourceId: number;
        cacheId?: number;
        playAt?: number;
        duration?: number;
      }[];
      clipAutomation?: { clipIndex: number; autoType: number; points: [number, number][] }[];
      node?: SynthNode;
      trackType?: number;
      switchParams?: { groupId: number; defaultSwitch: number; assoc: number[] };
      lookAheadTime?: number;
    },
  ): this {
    return this.raw(HIRC.MusicTrack, id, (w) => {
      w.u32(t.sources.length);
      for (const s of t.sources) writeSource(w, s);
      w.u8(0);
      const pl = t.playlist ?? [];
      w.u32(pl.length);
      for (const p of pl)
        w.u32(p.trackId ?? 0)
          .u32(p.sourceId)
          .u32(p.cacheId ?? 0)
          .u32(0)
          .f64(p.playAt ?? 0)
          .f64(0)
          .f64(0)
          .f64(p.duration ?? 1000);
      if (pl.length) w.u32(1);
      const ca = t.clipAutomation ?? [];
      w.u32(ca.length);
      for (const c of ca) {
        w.u32(c.clipIndex).u32(c.autoType).u32(c.points.length);
        writeCurve(w, c.points);
      }
      writeNodeBase(w, t.node);
      const tt = t.trackType ?? 0;
      w.u8(tt);
      if (tt === 3) {
        const sp = t.switchParams ?? { groupId: 0, defaultSwitch: 0, assoc: [] };
        w.u8(0).u32(sp.groupId).u32(sp.defaultSwitch).u32(sp.assoc.length);
        for (const a of sp.assoc) w.u32(a);
        w.s32(0).u32(4).s32(0).u32(0).u32(0).s32(0).u32(4).s32(0);
      }
      w.s32(t.lookAheadTime ?? 200);
    });
  }

  musicSegment(
    id: number,
    m: SynthMusicNode & { duration: number; markers?: { id: number; position: number; name?: string }[] },
  ): this {
    return this.raw(HIRC.MusicSegment, id, (w) => {
      writeMusicNode(w, m);
      w.f64(m.duration);
      const mk = m.markers ?? [];
      w.u32(mk.length);
      for (const x of mk)
        w.u32(x.id)
          .f64(x.position)
          .cstr(x.name ?? '');
    });
  }

  musicSwitch(
    id: number,
    m: SynthMusicNode & {
      rules?: SynthRule[];
      groups: { groupId: number; groupType: number }[];
      tree: { key: number; nodeOrChildren: number; weight?: number; probability?: number }[];
    },
  ): this {
    return this.raw(HIRC.MusicSwitch, id, (w) => {
      writeMusicNode(w, m);
      writeRules(w, m.rules);
      w.u8(1).u32(m.groups.length);
      for (const g of m.groups) w.u32(g.groupId);
      for (const g of m.groups) w.u8(g.groupType);
      w.u32(m.tree.length * 12).u8(0);
      for (const t of m.tree)
        w.u32(t.key)
          .u32(t.nodeOrChildren)
          .u16(t.weight ?? 50)
          .u16(t.probability ?? 100);
    });
  }

  musicRanSeq(id: number, m: SynthMusicNode & { rules?: SynthRule[]; playlist: SynthPlaylistItem[] }): this {
    return this.raw(HIRC.MusicRanSeq, id, (w) => {
      writeMusicNode(w, m);
      writeRules(w, m.rules);
      w.u32(countItems(m.playlist));
      for (const it of m.playlist) writePlaylistItem(w, it);
    });
  }

  modulator(
    id: number,
    type: 0x13 | 0x14 | 0x16,
    m: {
      props?: Record<number, number>;
      ranged?: Record<number, [number, number]>;
      rtpcs?: SynthRtpc[];
    } = {},
  ): this {
    return this.raw(type, id, (w) => {
      writeProps(w, m.props);
      writeRanged(w, m.ranged);
      writeRtpcs(w, m.rtpcs);
    });
  }

  bankName(id: number, name: string): this {
    this.stid.push([id, name]);
    return this;
  }

  inMemoryMedia(id: number, bytes: Uint8Array): this {
    this.media.push([id, bytes]);
    return this;
  }

  /** Raw bank bytes (BKHD…). */
  build(): Uint8Array {
    const w = new BinWriter();
    w.tag('BKHD').u32(40);
    w.u32(this.opts.version ?? 154)
      .u32(this.bankId)
      .u32(this.opts.language ?? LANGUAGE_SFX)
      .u32(0x10)
      .u32(0x300)
      .u32(0);
    for (let i = 0; i < 16; i++) w.u8(i);
    if (this.media.length) {
      w.tag('DIDX').u32(this.media.length * 12);
      let off = 0;
      for (const [id, b] of this.media) {
        w.u32(id).u32(off).u32(b.length);
        off += b.length;
      }
      w.tag('DATA').u32(off);
      for (const [, b] of this.media) w.bytes(b);
    }
    const h = new BinWriter();
    h.u32(this.objs.length);
    for (const o of this.objs)
      h.u8(o.type)
        .u32(o.body.length + 4)
        .u32(o.id)
        .bytes(o.body);
    const hirc = h.finish();
    w.tag('HIRC').u32(hirc.length).bytes(hirc);
    if (this.stid.length) {
      const s = new BinWriter();
      s.u32(1).u32(this.stid.length);
      for (const [id, n] of this.stid) {
        s.u32(id).u8(n.length);
        for (let i = 0; i < n.length; i++) s.u8(n.charCodeAt(i));
      }
      const sb = s.finish();
      w.tag('STID').u32(sb.length).bytes(sb);
    }
    return w.finish();
  }

  /** Forge resource payload: u32 class, u32 bankId, u32 0, u32 len, bank, 20-byte footer. */
  buildForgePayload(): Uint8Array {
    const bank = this.build();
    const w = new BinWriter();
    w.u32(0x82688e42).u32(this.bankId).u32(0).u32(bank.length).bytes(bank);
    for (let i = 0; i < 20; i++) w.u8(0);
    return w.finish();
  }
}

/** Gunfire plugin params: f32 value + NUL-terminated wav name (layout seen in FxCustom 0x03200802). */
export function gunfireParams(wavName: string, value = 30): Uint8Array {
  const w = new BinWriter();
  w.f32(value).u32(0).cstr(wavName).u8(1);
  return w.finish();
}
