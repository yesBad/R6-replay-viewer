/**
 * HIRC object parsers for Wwise bank version 154 (Wwise 2024.1, Rainbow Six Siege X).
 *
 * Each object is `u8 type, u32 size, u32 id, body[size - 4]`. A parser reads exactly one body with a
 * `BinReader` bounded to the declared size; `parseHircObject` fails (strict) when the parse does not
 * end exactly at the declared end. Layouts are our own reimplementation from format facts
 * (docs/research/sound.md §3); no third-party parser code is used.
 */
import { BinReader } from './reader';

// ─────────────── type ids ───────────────

export const HIRC = {
  State: 0x01,
  Sound: 0x02,
  Action: 0x03,
  Event: 0x04,
  RanSeqCntr: 0x05,
  SwitchCntr: 0x06,
  ActorMixer: 0x07,
  Bus: 0x08,
  LayerCntr: 0x09,
  MusicSegment: 0x0a,
  MusicTrack: 0x0b,
  MusicSwitch: 0x0c,
  MusicRanSeq: 0x0d,
  Attenuation: 0x0e,
  DialogueEvent: 0x0f,
  FxShareSet: 0x10,
  FxCustom: 0x11,
  AuxBus: 0x12,
  Lfo: 0x13,
  Envelope: 0x14,
  AudioDevice: 0x15,
  TimeMod: 0x16,
} as const;

export type HircTypeName = keyof typeof HIRC;

export const HIRC_NAMES: Record<number, HircTypeName> = Object.fromEntries(
  Object.entries(HIRC).map(([k, v]) => [v, k as HircTypeName]),
);

export function hircTypeName(type: number): string {
  return HIRC_NAMES[type] ?? `Unknown0x${type.toString(16).padStart(2, '0')}`;
}

/** Plugin ids (u32): low nibble = plugin type (1 codec, 2 source, 3 effect, …). */
export const PLUGIN = {
  Pcm: 0x00010001,
  Vorbis: 0x00040001,
  /** Ubisoft gunfire source plugin: raw PCM + per-shot slice table, params in a FxCustom object. */
  UbiGunfire: 0x03200802,
  Sine: 0x00640002,
  Silence: 0x00650002,
  ToneGen: 0x00660002,
} as const;

export function pluginType(pluginId: number): number {
  return pluginId & 0x0f;
}

/**
 * AkPropID subset for bank v154, measured on the Siege install (value statistics over every node and
 * action prop bundle): Volume −96..96 dB; Pitch −2400..1670 cents (ranged ±75 typical); LPF/HPF 0..100;
 * InitialDelay 0.002..32 s (ranged [0, 0.2] typical); Loop small ints (0 = infinite); AttenuationID
 * matches Attenuation object ids 4000/4000; action DelayTime/TransitionTime are integer ms
 * (100/150/200…) and Probability a float %.
 * Values are raw u32 bit patterns in `props`: read with `propF32` (floats) or `propU32` (ints/ids).
 */
export const PROP = {
  Volume: 0x00,
  Pitch: 0x01,
  LPF: 0x02,
  HPF: 0x03,
  BusVolume: 0x04,
  MakeUpGain: 0x05,
  Priority: 0x06,
  PriorityDistanceOffset: 0x07,
  UserAuxSendVolume0: 0x08,
  GameAuxSendVolume: 0x0c,
  OutputBusVolume: 0x0d,
  InitialDelay: 0x22,
  /** Action prop: delay before the action runs (int ms). */
  DelayTime: 0x3a,
  /** Action prop: fade time (int ms). */
  TransitionTime: 0x3b,
  /** Action prop: play probability (float %). */
  Probability: 0x3c,
  /** Int loop count: 0 = infinite, n = n times. */
  Loop: 0x4a,
  AttenuationID: 0x4b,
} as const;

/** Props whose u32 is an integer (ids/counts/ms), not a float. */
export const INT_PROPS = new Set<number>([
  PROP.Loop,
  PROP.AttenuationID,
  PROP.DelayTime,
  PROP.TransitionTime,
]);

// ─────────────── shapes ───────────────

/** Prop id → raw u32 value. */
export type PropBundle = Record<number, number>;
/** Prop id → [min, max] float randomizer range. */
export type RangedBundle = Record<number, [number, number]>;

export interface FxSlot {
  index: number;
  fxId: number;
  bits: number;
}

export interface Positioning {
  bits: number;
  overrideParent: boolean;
  hasListenerRelativeRouting: boolean;
  pannerType: number;
  /** 0 emitter, 1 emitter + automation, 2 listener + automation. */
  positionType: number;
  bits3d?: number;
  spatializationMode?: number;
  attenuationEnabled?: boolean;
  automation?: {
    pathMode: number;
    transitionTime: number;
    vertices: number;
    playlistItems: number;
  };
}

export interface AuxParams {
  bits: number;
  auxIds?: [number, number, number, number];
  reflectionsAuxBus: number;
}

export interface AdvSettings {
  bits: number;
  virtualQueueBehavior: number;
  maxNumInstance: number;
  belowThresholdBehavior: number;
  bits2: number;
}

export interface StateGroupRef {
  groupId: number;
  syncType: number;
  /** v154: each state carries its prop overrides inline (u16 prop id → f32). */
  states: { stateId: number; props: Record<number, number> }[];
}

export interface StateChunk {
  props: { propId: number; accumType: number; inDb: number }[];
  groups: StateGroupRef[];
}

export interface CurvePoint {
  from: number;
  to: number;
  interp: number;
}

export interface RtpcCurve {
  rtpcId: number;
  rtpcType: number;
  accum: number;
  paramId: number;
  curveId: number;
  scaling: number;
  points: CurvePoint[];
}

export interface NodeBase {
  overrideFx: boolean;
  fxBypass: number;
  fx: FxSlot[];
  overrideMeta: boolean;
  meta: FxSlot[];
  busId: number;
  parentId: number;
  bits: number;
  props: PropBundle;
  ranged: RangedBundle;
  positioning: Positioning;
  aux: AuxParams;
  adv: AdvSettings;
  states: StateChunk;
  rtpcs: RtpcCurve[];
}

export interface BankSource {
  pluginId: number;
  /** 0 in-memory (data), 1 prefetch, 2 streamed. */
  streamType: number;
  sourceId: number;
  /** v154: first 4 bytes (LE) of the WEM `hash` chunk — key for streamed/prefetch media. */
  cacheId: number;
  inMemSize: number;
  sourceBits: number;
  /** Inline plugin params (source plugins, `pluginType == 2`). */
  params?: { offset: number; size: number };
}

interface Base {
  type: number;
  id: number;
  /** Offset of the id field in the bank bytes (start of the declared section). */
  offset: number;
  size: number;
}

export interface SoundObject extends Base {
  type: 0x02;
  source: BankSource;
  node: NodeBase;
}

export interface EventObject extends Base {
  type: 0x04;
  actions: number[];
}

export interface ActionObject extends Base {
  type: 0x03;
  actionType: number;
  /** Target (object, bus, state group, game parameter… depending on the action). */
  targetId: number;
  targetBits: number;
  props: PropBundle;
  ranged: RangedBundle;
  fadeCurve?: number;
  /** Play / PlayAndContinue: bank holding the target. */
  bankId?: number;
  bankType?: number;
  /** SetState / SetSwitch. */
  groupId?: number;
  stateId?: number;
  /** SetAkProp / SetGameParameter / Seek: value (base) and randomizer range. */
  value?: { meaning: number; base: number; min: number; max: number };
  exceptions?: { id: number; isBus: number }[];
  bits?: number;
}

export interface RanSeqObject extends Base {
  type: 0x05;
  node: NodeBase;
  loopCount: number;
  loopModMin: number;
  loopModMax: number;
  transitionTime: number;
  transitionTimeModMin: number;
  transitionTimeModMax: number;
  avoidRepeatCount: number;
  transitionMode: number;
  /** 0 normal, 1 shuffle. */
  randomMode: number;
  /**
   * 0 random, 1 sequence (measured: shuffle is set on 10,079/15,546 mode-0 containers, 8/448 mode-1).
   * Use `RANSEQ_MODE`.
   */
  mode: number;
  /** bit0 using weight, bit1 reset playlist each play, bit2 restart backward, bit3 continuous, bit4 global. */
  bits: number;
  children: number[];
  playlist: { id: number; weight: number }[];
}

export const RANSEQ_MODE = { Random: 0, Sequence: 1 } as const;
/** RanSeq `bits`: continuous playback (with `loopCount` 0 the container cycles forever). */
export const RANSEQ_CONTINUOUS = 0x08;

export interface SwitchObject extends Base {
  type: 0x06;
  node: NodeBase;
  /** 0 switch, 1 state. */
  groupType: number;
  groupId: number;
  defaultSwitch: number;
  continuousValidation: number;
  children: number[];
  packages: { switchId: number; nodes: number[] }[];
  /** Per-child switch behaviour: bits (first-only, continue playback, on-switch mode), fade times (ms). */
  params: { nodeId: number; bits: number; fadeOut: number; fadeIn: number }[];
}

export interface ActorMixerObject extends Base {
  type: 0x07;
  node: NodeBase;
  children: number[];
}

export interface LayerObject extends Base {
  type: 0x09;
  node: NodeBase;
  children: number[];
  layers: {
    layerId: number;
    rtpcs: RtpcCurve[];
    rtpcId: number;
    rtpcType: number;
    assoc: { childId: number; points: CurvePoint[] }[];
  }[];
  continuousValidation: number;
}

export interface BusObject extends Base {
  type: 0x08 | 0x12;
  /** Parent bus (0 = master bus, then `deviceShareset` names the audio device). */
  overrideBusId: number;
  deviceShareset?: number;
  props: PropBundle;
  positioning: Positioning;
  aux: AuxParams;
  bits: number;
  maxNumInstance: number;
  channelConfig: number;
  hdrBits: number;
  recoveryTime: number;
  maxDuckVolume: number;
  ducks: {
    busId: number;
    volume: number;
    fadeOut: number;
    fadeIn: number;
    fadeCurve: number;
    targetProp: number;
  }[];
  fxBypass: number;
  fx: FxSlot[];
  meta: FxSlot[];
  rtpcs: RtpcCurve[];
  states: StateChunk;
}

export interface MusicTrackObject extends Base {
  type: 0x0b;
  flags: number;
  sources: BankSource[];
  playlist: {
    trackId: number;
    sourceId: number;
    cacheId: number;
    eventId: number;
    playAt: number;
    beginTrim: number;
    endTrim: number;
    srcDuration: number;
  }[];
  numSubTrack: number;
  clipAutomation: { clipIndex: number; autoType: number; points: CurvePoint[] }[];
  node: NodeBase;
  trackType: number;
  switchParams?: {
    groupType: number;
    groupId: number;
    defaultSwitch: number;
    assoc: number[];
  };
  lookAheadTime: number;
}

/** v154 attenuation curve slots (7 classic + 12 newer). */
export const ATTENUATION_CURVE_SLOTS = 19;

export interface AttenuationCurve {
  scaling: number;
  points: CurvePoint[];
}

export interface AttenuationObject extends Base {
  type: 0x0e;
  heightSpread: number;
  cone?: { inside: number; outside: number; outsideVolume: number; loPass: number; hiPass: number };
  /**
   * Curve index per slot (−1 none, −2 unused): 0 VolumeDry, 1 VolumeWetGame, 2 VolumeWetUser, 3 LPF,
   * 4 HPF, 5 Spread, 6 Focus, then 12 newer slots (v154 has 19).
   */
  curveToUse: number[];
  curves: AttenuationCurve[];
  rtpcs: RtpcCurve[];
}

export interface FxObject extends Base {
  type: 0x10 | 0x11;
  pluginId: number;
  params: { offset: number; size: number };
  media: { index: number; mediaId: number }[];
  rtpcs: RtpcCurve[];
  states: StateChunk;
  propValues: { propId: number; accum: number; value: number }[];
  /** Ubisoft gunfire plugin: the wav name embedded in the params. */
  wavName?: string;
}

export interface MusicMeter {
  gridPeriod: number;
  gridOffset: number;
  tempo: number;
  beatsPerBar: number;
  beatValue: number;
}

export interface MusicStinger {
  triggerId: number;
  segmentId: number;
  syncPlayAt: number;
  cueFilterHash: number;
  dontRepeatTime: number;
  segmentLookAhead: number;
}

/** Shared head of MusicSegment / MusicSwitch / MusicRanSeq. */
export interface MusicNode {
  flags: number;
  node: NodeBase;
  children: number[];
  meter: MusicMeter;
  meterFlag: number;
  stingers: MusicStinger[];
}

export interface MusicTransitionRule {
  srcIds: number[];
  dstIds: number[];
  src: {
    transitionTime: number;
    fadeCurve: number;
    fadeOffset: number;
    syncType: number;
    cueFilterHash: number;
    playPostExit: number;
  };
  dst: {
    transitionTime: number;
    fadeCurve: number;
    fadeOffset: number;
    cueFilterHash: number;
    jumpToId: number;
    jumpToType: number;
    entryType: number;
    playPreEntry: number;
    destMatchSourceCueName: number;
  };
  transitionObject?: { segmentId: number; playPreEntry: number; playPostExit: number };
}

export interface MusicSegmentObject extends Base, MusicNode {
  type: 0x0a;
  duration: number;
  markers: { id: number; position: number; name: string }[];
}

export interface MusicSwitchObject extends Base, MusicNode {
  type: 0x0c;
  rules: MusicTransitionRule[];
  continuePlayback: number;
  /** Argument (switch/state group) per tree level. */
  arguments: { groupId: number; groupType: number }[];
  treeMode: number;
  /** Decision tree nodes (12 B each): key, then child range or audio node id, weight, probability. */
  tree: { key: number; nodeOrChildren: number; weight: number; probability: number }[];
}

export interface MusicPlaylistItem {
  segmentId: number;
  itemId: number;
  /** 0 sequence-continuous, 1 sequence-step, 2 random-continuous, 3 random-step; −1 (0xFFFFFFFF) leaf. */
  rsType: number;
  loop: number;
  loopMin: number;
  loopMax: number;
  weight: number;
  avoidRepeatCount: number;
  usingWeight: number;
  shuffle: number;
  children: MusicPlaylistItem[];
}

export interface MusicRanSeqObject extends Base, MusicNode {
  type: 0x0d;
  rules: MusicTransitionRule[];
  playlist: MusicPlaylistItem[];
}

/** LFO / Envelope / TimeMod modulators: props + ranged props + RTPCs. */
export interface ModulatorObject extends Base {
  type: 0x13 | 0x14 | 0x16;
  props: PropBundle;
  ranged: RangedBundle;
  rtpcs: RtpcCurve[];
}

/** Object types parsed only by size (counted, not interpreted). */
export interface OpaqueObject extends Base {
  opaque: true;
}

export type HircObject =
  | SoundObject
  | EventObject
  | ActionObject
  | RanSeqObject
  | SwitchObject
  | ActorMixerObject
  | LayerObject
  | BusObject
  | MusicTrackObject
  | MusicSegmentObject
  | MusicSwitchObject
  | MusicRanSeqObject
  | AttenuationObject
  | FxObject
  | ModulatorObject
  | OpaqueObject;

// ─────────────── shared sub-structures ───────────────

export function readPropBundle(r: BinReader): PropBundle {
  const n = r.u8();
  const ids = r.list(n, 1, () => r.u8());
  const out: PropBundle = {};
  for (const id of ids) out[id] = r.u32();
  return out;
}

export function readRangedBundle(r: BinReader): RangedBundle {
  const n = r.u8();
  const ids = r.list(n, 1, () => r.u8());
  const out: RangedBundle = {};
  for (const id of ids) out[id] = [r.f32(), r.f32()];
  return out;
}

function readFxSlots(r: BinReader, n: number): FxSlot[] {
  return r.list(n, 6, () => ({ index: r.u8(), fxId: r.u32(), bits: r.u8() }));
}

export function readPositioning(r: BinReader): Positioning {
  const bits = r.u8();
  const p: Positioning = {
    bits,
    overrideParent: (bits & 1) !== 0,
    hasListenerRelativeRouting: (bits & 2) !== 0,
    pannerType: (bits >> 2) & 3,
    positionType: (bits >> 5) & 3,
  };
  if (p.hasListenerRelativeRouting) {
    const b3 = r.u8();
    p.bits3d = b3;
    p.spatializationMode = b3 & 3;
    p.attenuationEnabled = (b3 & 8) !== 0;
    if (p.positionType !== 0) {
      const pathMode = r.u8();
      const transitionTime = r.s32();
      const vertices = r.u32();
      r.list(vertices, 16, () => r.skip(16));
      const playlistItems = r.u32();
      r.list(playlistItems, 8, () => r.skip(8));
      r.list(playlistItems, 12, () => r.skip(12));
      p.automation = { pathMode, transitionTime, vertices, playlistItems };
    }
  }
  return p;
}

export function readAux(r: BinReader): AuxParams {
  const bits = r.u8();
  const a: AuxParams = { bits, reflectionsAuxBus: 0 };
  if (bits & 0x08) a.auxIds = [r.u32(), r.u32(), r.u32(), r.u32()];
  a.reflectionsAuxBus = r.u32();
  return a;
}

export function readAdv(r: BinReader): AdvSettings {
  return {
    bits: r.u8(),
    virtualQueueBehavior: r.u8(),
    maxNumInstance: r.u16(),
    belowThresholdBehavior: r.u8(),
    bits2: r.u8(),
  };
}

export function readStateChunk(r: BinReader): StateChunk {
  const np = r.var();
  const props = r.list(np, 3, () => ({ propId: r.var(), accumType: r.u8(), inDb: r.u8() }));
  const ng = r.var();
  const groups = r.list(ng, 6, () => {
    const groupId = r.u32();
    const syncType = r.u8();
    const ns = r.var();
    const states = r.list(ns, 6, () => {
      const stateId = r.u32();
      const n = r.u16();
      const ids = r.list(n, 2, () => r.u16());
      const props: Record<number, number> = {};
      for (const id of ids) props[id] = r.f32();
      return { stateId, props };
    });
    return { groupId, syncType, states };
  });
  return { props, groups };
}

function readCurvePoints(r: BinReader, n: number): CurvePoint[] {
  return r.list(n, 12, () => ({ from: r.f32(), to: r.f32(), interp: r.u32() }));
}

export function readRtpcs(r: BinReader): RtpcCurve[] {
  const n = r.u16();
  return r.list(n, 14, () => {
    const rtpcId = r.u32();
    const rtpcType = r.u8();
    const accum = r.u8();
    const paramId = r.var();
    const curveId = r.u32();
    const scaling = r.u8();
    const np = r.u16();
    return { rtpcId, rtpcType, accum, paramId, curveId, scaling, points: readCurvePoints(r, np) };
  });
}

export function readNodeBase(r: BinReader): NodeBase {
  const overrideFx = r.u8() !== 0;
  const nFx = r.u8();
  const fxBypass = nFx > 0 ? r.u8() : 0;
  const fx = readFxSlots(r, nFx);
  const overrideMeta = r.u8() !== 0;
  const nMeta = r.u8();
  const meta = readFxSlots(r, nMeta);
  const busId = r.u32();
  const parentId = r.u32();
  const bits = r.u8();
  const props = readPropBundle(r);
  const ranged = readRangedBundle(r);
  const positioning = readPositioning(r);
  const aux = readAux(r);
  const adv = readAdv(r);
  const states = readStateChunk(r);
  const rtpcs = readRtpcs(r);
  return {
    overrideFx,
    fxBypass,
    fx,
    overrideMeta,
    meta,
    busId,
    parentId,
    bits,
    props,
    ranged,
    positioning,
    aux,
    adv,
    states,
    rtpcs,
  };
}

export function readBankSource(r: BinReader): BankSource {
  const pluginId = r.u32();
  const streamType = r.u8();
  const sourceId = r.u32();
  const cacheId = r.u32();
  const inMemSize = r.u32();
  const sourceBits = r.u8();
  const s: BankSource = { pluginId, streamType, sourceId, cacheId, inMemSize, sourceBits };
  if (pluginType(pluginId) === 2) {
    const size = r.u32();
    s.params = { offset: r.pos, size };
    r.skip(size);
  }
  return s;
}

function readChildren(r: BinReader): number[] {
  const n = r.u32();
  return r.list(n, 4, () => r.u32());
}

// ─────────────── per-type bodies (reader positioned after the id) ───────────────

function parseSound(r: BinReader, b: Base): SoundObject {
  const source = readBankSource(r);
  const node = readNodeBase(r);
  return { ...b, type: 0x02, source, node };
}

function parseEvent(r: BinReader, b: Base): EventObject {
  const n = r.var();
  return { ...b, type: 0x04, actions: r.list(n, 4, () => r.u32()) };
}

function readExceptions(r: BinReader): { id: number; isBus: number }[] {
  const n = r.var();
  return r.list(n, 5, () => ({ id: r.u32(), isBus: r.u8() }));
}

function readRandomizer(
  r: BinReader,
  meaning: number,
): { meaning: number; base: number; min: number; max: number } {
  return { meaning, base: r.f32(), min: r.f32(), max: r.f32() };
}

/** Action type (high byte of `actionType`). */
export const ACTION = {
  Stop: 0x01,
  Pause: 0x02,
  Resume: 0x03,
  Play: 0x04,
  PlayAndContinue: 0x05,
  Mute: 0x06,
  Unmute: 0x07,
  SetPitch: 0x08,
  ResetPitch: 0x09,
  SetVolume: 0x0a,
  ResetVolume: 0x0b,
  SetBusVolume: 0x0c,
  ResetBusVolume: 0x0d,
  SetLPF: 0x0e,
  ResetLPF: 0x0f,
  UseState: 0x10,
  UnuseState: 0x11,
  SetState: 0x12,
  SetGameParameter: 0x13,
  ResetGameParameter: 0x14,
  SetSwitch: 0x19,
  BypassFX: 0x1a,
  ResetBypassFX: 0x1b,
  Break: 0x1c,
  Trigger: 0x1d,
  Seek: 0x1e,
  Release: 0x1f,
  SetHPF: 0x20,
  PlayEvent: 0x21,
  ResetPlaylist: 0x22,
  ResetHPF: 0x30,
  SetFX: 0x31,
  ResetSetFX: 0x32,
} as const;

function parseAction(r: BinReader, b: Base): ActionObject {
  const actionType = r.u16();
  const targetId = r.u32();
  const targetBits = r.u8();
  const props = readPropBundle(r);
  const ranged = readRangedBundle(r);
  const a: ActionObject = { ...b, type: 0x03, actionType, targetId, targetBits, props, ranged };
  const kind = actionType >> 8;
  switch (kind) {
    case ACTION.Stop:
    case ACTION.Pause:
    case ACTION.Resume:
      a.fadeCurve = r.u8();
      a.bits = r.u8();
      a.exceptions = readExceptions(r);
      break;
    case ACTION.Play:
    case ACTION.PlayAndContinue:
      a.fadeCurve = r.u8();
      a.bankId = r.u32();
      a.bankType = r.u32();
      break;
    case ACTION.Mute:
    case ACTION.Unmute:
      a.fadeCurve = r.u8();
      a.exceptions = readExceptions(r);
      break;
    case ACTION.SetPitch:
    case ACTION.ResetPitch:
    case ACTION.SetVolume:
    case ACTION.ResetVolume:
    case ACTION.SetBusVolume:
    case ACTION.ResetBusVolume:
    case ACTION.SetLPF:
    case ACTION.ResetLPF:
    case ACTION.SetHPF:
    case ACTION.ResetHPF:
      a.fadeCurve = r.u8();
      a.value = readRandomizer(r, r.u8());
      a.exceptions = readExceptions(r);
      break;
    case ACTION.SetState:
      a.groupId = r.u32();
      a.stateId = r.u32();
      break;
    case ACTION.SetSwitch:
      a.groupId = r.u32();
      a.stateId = r.u32();
      break;
    case ACTION.SetGameParameter:
    case ACTION.ResetGameParameter:
      a.fadeCurve = r.u8();
      a.bits = r.u8();
      a.value = readRandomizer(r, r.u8());
      a.exceptions = readExceptions(r);
      break;
    case ACTION.BypassFX:
    case ACTION.ResetBypassFX:
      // v154: no specific params (bypass state lives in the props); 12/12 observed are 13 B
      break;
    case ACTION.Seek: {
      const relative = r.u8();
      a.value = readRandomizer(r, relative);
      a.bits = r.u8();
      a.exceptions = readExceptions(r);
      break;
    }
    case ACTION.UseState:
    case ACTION.UnuseState:
    case ACTION.Break:
    case ACTION.Trigger:
    case ACTION.Release:
    case ACTION.PlayEvent:
      break;
    default:
      // unknown subtype: leave the reader where it is; strict check reports it
      break;
  }
  return a;
}

function parseRanSeq(r: BinReader, b: Base): RanSeqObject {
  const node = readNodeBase(r);
  const loopCount = r.u16();
  const loopModMin = r.u16();
  const loopModMax = r.u16();
  const transitionTime = r.f32();
  const transitionTimeModMin = r.f32();
  const transitionTimeModMax = r.f32();
  const avoidRepeatCount = r.u16();
  const transitionMode = r.u8();
  const randomMode = r.u8();
  const mode = r.u8();
  const bits = r.u8();
  const children = readChildren(r);
  const np = r.u16();
  const playlist = r.list(np, 8, () => ({ id: r.u32(), weight: r.s32() }));
  return {
    ...b,
    type: 0x05,
    node,
    loopCount,
    loopModMin,
    loopModMax,
    transitionTime,
    transitionTimeModMin,
    transitionTimeModMax,
    avoidRepeatCount,
    transitionMode,
    randomMode,
    mode,
    bits,
    children,
    playlist,
  };
}

function parseSwitch(r: BinReader, b: Base): SwitchObject {
  const node = readNodeBase(r);
  const groupType = r.u8();
  const groupId = r.u32();
  const defaultSwitch = r.u32();
  const continuousValidation = r.u8();
  const children = readChildren(r);
  const ng = r.u32();
  const packages = r.list(ng, 8, () => {
    const switchId = r.u32();
    const n = r.u32();
    return { switchId, nodes: r.list(n, 4, () => r.u32()) };
  });
  const np = r.u32();
  const params = r.list(np, 13, () => ({
    nodeId: r.u32(),
    bits: r.u8(),
    fadeOut: r.s32(),
    fadeIn: r.s32(),
  }));
  return {
    ...b,
    type: 0x06,
    node,
    groupType,
    groupId,
    defaultSwitch,
    continuousValidation,
    children,
    packages,
    params,
  };
}

function parseActorMixer(r: BinReader, b: Base): ActorMixerObject {
  const node = readNodeBase(r);
  return { ...b, type: 0x07, node, children: readChildren(r) };
}

function parseLayer(r: BinReader, b: Base): LayerObject {
  const node = readNodeBase(r);
  const children = readChildren(r);
  const nl = r.u32();
  const layers = r.list(nl, 15, () => {
    const layerId = r.u32();
    const rtpcs = readRtpcs(r);
    const rtpcId = r.u32();
    const rtpcType = r.u8();
    const na = r.u32();
    const assoc = r.list(na, 8, () => {
      const childId = r.u32();
      const np = r.u32();
      return { childId, points: readCurvePoints(r, np) };
    });
    return { layerId, rtpcs, rtpcId, rtpcType, assoc };
  });
  const continuousValidation = r.u8();
  return { ...b, type: 0x09, node, children, layers, continuousValidation };
}

function parseBus(r: BinReader, b: Base, type: 0x08 | 0x12): BusObject {
  const overrideBusId = r.u32();
  const deviceShareset = overrideBusId === 0 ? r.u32() : undefined;
  const props = readPropBundle(r);
  const positioning = readPositioning(r);
  const aux = readAux(r);
  const bits = r.u8();
  const maxNumInstance = r.u16();
  const channelConfig = r.u32();
  const hdrBits = r.u8();
  const recoveryTime = r.s32();
  const maxDuckVolume = r.f32();
  const nd = r.u32();
  const ducks = r.list(nd, 18, () => ({
    busId: r.u32(),
    volume: r.f32(),
    fadeOut: r.s32(),
    fadeIn: r.s32(),
    fadeCurve: r.u8(),
    targetProp: r.u8(),
  }));
  const nFx = r.u8();
  const fxBypass = nFx > 0 ? r.u8() : 0;
  const fx = readFxSlots(r, nFx);
  const nMeta = r.u8();
  const meta = readFxSlots(r, nMeta);
  const rtpcs = readRtpcs(r);
  const states = readStateChunk(r);
  return {
    ...b,
    type,
    overrideBusId,
    deviceShareset,
    props,
    positioning,
    aux,
    bits,
    maxNumInstance,
    channelConfig,
    hdrBits,
    recoveryTime,
    maxDuckVolume,
    ducks,
    fxBypass,
    fx,
    meta,
    rtpcs,
    states,
  };
}

function parseMusicTrack(r: BinReader, b: Base): MusicTrackObject {
  const ns = r.u32();
  const sources = r.list(ns, 18, () => readBankSource(r));
  // v154: one flags byte between the sources and the playlist (observed 0)
  const flags = r.u8();
  const np = r.u32();
  const playlist = r.list(np, 48, () => ({
    trackId: r.u32(),
    sourceId: r.u32(),
    cacheId: r.u32(),
    eventId: r.u32(),
    playAt: r.f64(),
    beginTrim: r.f64(),
    endTrim: r.f64(),
    srcDuration: r.f64(),
  }));
  const numSubTrack = np > 0 ? r.u32() : 0;
  const nc = r.u32();
  const clipAutomation = r.list(nc, 12, () => {
    const clipIndex = r.u32();
    const autoType = r.u32();
    const n = r.u32();
    return { clipIndex, autoType, points: readCurvePoints(r, n) };
  });
  const node = readNodeBase(r);
  const trackType = r.u8();
  const t: MusicTrackObject = {
    ...b,
    type: 0x0b,
    flags,
    sources,
    playlist,
    numSubTrack,
    clipAutomation,
    node,
    trackType,
    lookAheadTime: 0,
  };
  if (trackType === 3) {
    const groupType = r.u8();
    const groupId = r.u32();
    const defaultSwitch = r.u32();
    const na = r.u32();
    const assoc = r.list(na, 4, () => r.u32());
    t.switchParams = { groupType, groupId, defaultSwitch, assoc };
    // TransParams: src fade (s32 time, u32 curve, s32 offset), u32 sync, u32 cue filter, dst fade
    r.skip(12 + 4 + 4 + 12);
  }
  t.lookAheadTime = r.s32();
  return t;
}

function readMusicNode(r: BinReader): MusicNode {
  const flags = r.u8();
  const node = readNodeBase(r);
  const children = readChildren(r);
  const meter: MusicMeter = {
    gridPeriod: r.f64(),
    gridOffset: r.f64(),
    tempo: r.f32(),
    beatsPerBar: r.u8(),
    beatValue: r.u8(),
  };
  const meterFlag = r.u8();
  const ns = r.u32();
  const stingers = r.list(ns, 24, () => ({
    triggerId: r.u32(),
    segmentId: r.u32(),
    syncPlayAt: r.u32(),
    cueFilterHash: r.u32(),
    dontRepeatTime: r.s32(),
    segmentLookAhead: r.u32(),
  }));
  return { flags, node, children, meter, meterFlag, stingers };
}

function readTransitionRules(r: BinReader): MusicTransitionRule[] {
  const n = r.u32();
  return r.list(n, 56, () => {
    const nSrc = r.u32();
    const srcIds = r.list(nSrc, 4, () => r.s32());
    const nDst = r.u32();
    const dstIds = r.list(nDst, 4, () => r.s32());
    const src = {
      transitionTime: r.s32(),
      fadeCurve: r.u32(),
      fadeOffset: r.s32(),
      syncType: r.u32(),
      cueFilterHash: r.u32(),
      playPostExit: r.u8(),
    };
    const dst = {
      transitionTime: r.s32(),
      fadeCurve: r.u32(),
      fadeOffset: r.s32(),
      cueFilterHash: r.u32(),
      jumpToId: r.u32(),
      jumpToType: r.u16(),
      entryType: r.u16(),
      playPreEntry: r.u8(),
      destMatchSourceCueName: r.u8(),
    };
    const rule: MusicTransitionRule = { srcIds, dstIds, src, dst };
    if (r.u8()) {
      const segmentId = r.u32();
      r.skip(12 + 12); // fade-in, fade-out (s32 time, u32 curve, s32 offset)
      rule.transitionObject = { segmentId, playPreEntry: r.u8(), playPostExit: r.u8() };
    }
    return rule;
  });
}

function parseMusicSegment(r: BinReader, b: Base): MusicSegmentObject {
  const m = readMusicNode(r);
  const duration = r.f64();
  const nm = r.u32();
  const markers = r.list(nm, 13, () => ({ id: r.u32(), position: r.f64(), name: r.cstr() }));
  return { ...b, ...m, type: 0x0a, duration, markers };
}

function parseMusicSwitch(r: BinReader, b: Base): MusicSwitchObject {
  const m = readMusicNode(r);
  const rules = readTransitionRules(r);
  const continuePlayback = r.u8();
  const depth = r.u32();
  const groups = r.list(depth, 4, () => r.u32());
  const types = r.list(depth, 1, () => r.u8());
  const treeSize = r.u32();
  const treeMode = r.u8();
  const tr = new BinReader(r.bytes, r.pos, r.pos + treeSize);
  r.skip(treeSize);
  const tree = tr.list(Math.floor(treeSize / 12), 12, () => ({
    key: tr.u32(),
    nodeOrChildren: tr.u32(),
    weight: tr.u16(),
    probability: tr.u16(),
  }));
  return {
    ...b,
    ...m,
    type: 0x0c,
    rules,
    continuePlayback,
    arguments: groups.map((groupId, i) => ({ groupId, groupType: types[i] })),
    treeMode,
    tree,
  };
}

function readPlaylistItem(r: BinReader, budget: { left: number }): MusicPlaylistItem {
  if (budget.left-- <= 0) throw new RangeError('music playlist has more items than declared');
  const segmentId = r.u32();
  const itemId = r.u32();
  const nChildren = r.u32();
  const item: MusicPlaylistItem = {
    segmentId,
    itemId,
    rsType: r.s32(),
    loop: r.s16(),
    loopMin: r.s16(),
    loopMax: r.s16(),
    weight: r.u32(),
    avoidRepeatCount: r.u16(),
    usingWeight: r.u8(),
    shuffle: r.u8(),
    children: [],
  };
  if (nChildren * 30 > r.remaining) throw new RangeError(`music playlist item claims ${nChildren} children`);
  for (let i = 0; i < nChildren; i++) item.children.push(readPlaylistItem(r, budget));
  return item;
}

function parseMusicRanSeq(r: BinReader, b: Base): MusicRanSeqObject {
  const m = readMusicNode(r);
  const rules = readTransitionRules(r);
  const total = r.u32();
  const budget = { left: total };
  const playlist: MusicPlaylistItem[] = [];
  while (budget.left > 0) playlist.push(readPlaylistItem(r, budget));
  return { ...b, ...m, type: 0x0d, rules, playlist };
}

function parseModulator(r: BinReader, b: Base, type: 0x13 | 0x14 | 0x16): ModulatorObject {
  return { ...b, type, props: readPropBundle(r), ranged: readRangedBundle(r), rtpcs: readRtpcs(r) };
}

function parseAttenuation(r: BinReader, b: Base): AttenuationObject {
  const heightSpread = r.u8();
  const coneOn = r.u8();
  const a: AttenuationObject = {
    ...b,
    type: 0x0e,
    heightSpread,
    curveToUse: [],
    curves: [],
    rtpcs: [],
  };
  if (coneOn & 1)
    a.cone = { inside: r.f32(), outside: r.f32(), outsideVolume: r.f32(), loPass: r.f32(), hiPass: r.f32() };
  for (let i = 0; i < ATTENUATION_CURVE_SLOTS; i++) a.curveToUse.push(r.s8());
  const nc = r.u8();
  a.curves = r.list(nc, 3, () => {
    const scaling = r.u8();
    const n = r.u16();
    return { scaling, points: readCurvePoints(r, n) };
  });
  a.rtpcs = readRtpcs(r);
  return a;
}

/** Ubisoft gunfire plugin params: f32 …, then a NUL-terminated `.wav` name. */
export function gunfireWavName(params: Uint8Array): string | undefined {
  let best: string | undefined;
  let start = -1;
  for (let i = 0; i <= params.length; i++) {
    const c = i < params.length ? params[i] : 0;
    const printable = c >= 0x20 && c < 0x7f;
    if (printable) {
      if (start < 0) start = i;
      continue;
    }
    if (start >= 0 && i - start >= 5) {
      const s = String.fromCharCode(...params.subarray(start, i));
      if (/\.wav$/i.test(s) && (!best || s.length > best.length)) best = s;
    }
    start = -1;
  }
  return best;
}

function parseFx(r: BinReader, b: Base, type: 0x10 | 0x11): FxObject {
  const pluginId = r.u32();
  const size = r.u32();
  const params = { offset: r.pos, size };
  r.skip(size);
  const nm = r.u8();
  const media = r.list(nm, 5, () => ({ index: r.u8(), mediaId: r.u32() }));
  const rtpcs = readRtpcs(r);
  const states = readStateChunk(r);
  const nv = r.u16();
  const propValues = r.list(nv, 6, () => ({ propId: r.var(), accum: r.u8(), value: r.f32() }));
  const fx: FxObject = { ...b, type, pluginId, params, media, rtpcs, states, propValues };
  if (pluginId === PLUGIN.UbiGunfire)
    fx.wavName = gunfireWavName(r.bytes.subarray(params.offset, params.offset + size));
  return fx;
}

// ─────────────── dispatch ───────────────

/** Types with a full (strict) body parser. Everything else is skipped by size and counted. */
export const PARSED_TYPES = new Set<number>([
  HIRC.Sound,
  HIRC.Action,
  HIRC.Event,
  HIRC.RanSeqCntr,
  HIRC.SwitchCntr,
  HIRC.ActorMixer,
  HIRC.Bus,
  HIRC.LayerCntr,
  HIRC.MusicSegment,
  HIRC.MusicTrack,
  HIRC.MusicSwitch,
  HIRC.MusicRanSeq,
  HIRC.Attenuation,
  HIRC.FxShareSet,
  HIRC.FxCustom,
  HIRC.AuxBus,
  HIRC.Lfo,
  HIRC.Envelope,
  HIRC.TimeMod,
]);

export class HircSizeError extends Error {
  constructor(
    readonly type: number,
    readonly id: number,
    readonly declared: number,
    readonly consumed: number,
    cause?: unknown,
  ) {
    super(
      `${hircTypeName(type)} ${id}: parsed ${consumed} of ${declared} B${cause instanceof Error ? ` (${cause.message})` : ''}`,
    );
  }
}

/**
 * Parse one HIRC object. `offset` points at the object's id (start of the declared section), `size`
 * is the declared section size. Strict (default): throws `HircSizeError` unless the body parse
 * consumes exactly `size` bytes.
 */
export function parseHircObject(
  bytes: Uint8Array,
  type: number,
  offset: number,
  size: number,
  strict = true,
): HircObject {
  const r = new BinReader(bytes, offset, offset + size);
  const id = r.u32();
  const b: Base = { type, id, offset, size };
  if (!PARSED_TYPES.has(type)) return { ...b, opaque: true };
  let obj: HircObject;
  try {
    switch (type) {
      case HIRC.Sound:
        obj = parseSound(r, b);
        break;
      case HIRC.Action:
        obj = parseAction(r, b);
        break;
      case HIRC.Event:
        obj = parseEvent(r, b);
        break;
      case HIRC.RanSeqCntr:
        obj = parseRanSeq(r, b);
        break;
      case HIRC.SwitchCntr:
        obj = parseSwitch(r, b);
        break;
      case HIRC.ActorMixer:
        obj = parseActorMixer(r, b);
        break;
      case HIRC.Bus:
      case HIRC.AuxBus:
        obj = parseBus(r, b, type);
        break;
      case HIRC.LayerCntr:
        obj = parseLayer(r, b);
        break;
      case HIRC.MusicSegment:
        obj = parseMusicSegment(r, b);
        break;
      case HIRC.MusicTrack:
        obj = parseMusicTrack(r, b);
        break;
      case HIRC.MusicSwitch:
        obj = parseMusicSwitch(r, b);
        break;
      case HIRC.MusicRanSeq:
        obj = parseMusicRanSeq(r, b);
        break;
      case HIRC.Attenuation:
        obj = parseAttenuation(r, b);
        break;
      case HIRC.Lfo:
      case HIRC.Envelope:
      case HIRC.TimeMod:
        obj = parseModulator(r, b, type);
        break;
      default:
        obj = parseFx(r, b, type as 0x10 | 0x11);
        break;
    }
  } catch (e) {
    if (strict) throw new HircSizeError(type, id, size, r.pos - offset, e);
    return { ...b, opaque: true };
  }
  if (strict && r.pos !== offset + size) throw new HircSizeError(type, id, size, r.pos - offset);
  return obj;
}

// ─────────────── prop helpers ───────────────

const cvtU = new Uint32Array(1);
const cvtF = new Float32Array(cvtU.buffer);

export function u32ToF32(v: number): number {
  cvtU[0] = v;
  return cvtF[0];
}

export function f32ToU32(v: number): number {
  cvtF[0] = v;
  return cvtU[0];
}

export function propF32(props: PropBundle, id: number): number | undefined {
  const v = props[id];
  return v === undefined ? undefined : u32ToF32(v);
}

export function propU32(props: PropBundle, id: number): number | undefined {
  return props[id];
}

export type NodeObject =
  | SoundObject
  | RanSeqObject
  | SwitchObject
  | ActorMixerObject
  | LayerObject
  | MusicTrackObject
  | MusicSegmentObject
  | MusicSwitchObject
  | MusicRanSeqObject;

export function isNodeObject(o: HircObject): o is NodeObject {
  return 'node' in o;
}
