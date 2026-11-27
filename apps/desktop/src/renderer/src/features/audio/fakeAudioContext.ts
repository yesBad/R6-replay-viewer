/**
 * Minimal fake WebAudio for unit tests (happy-dom has no AudioContext). Records the graph and every
 * source start/stop so tests can assert scheduling; `advance(dt)` moves the audio clock and fires
 * `ended` on sources whose end time passed. decodeAudioData parses real WAV headers (e.g. the
 * @r6/shared mock media) into silent buffers of the right length. Test-only: never imported by the app.
 */

export class FakeParam {
  value: number;
  readonly events: { type: string; v: number; t: number; tau?: number }[] = [];
  constructor(v: number) {
    this.value = v;
  }
  setValueAtTime(v: number, t: number): this {
    this.value = v;
    this.events.push({ type: 'set', v, t });
    return this;
  }
  linearRampToValueAtTime(v: number, t: number): this {
    this.value = v;
    this.events.push({ type: 'linear', v, t });
    return this;
  }
  exponentialRampToValueAtTime(v: number, t: number): this {
    this.value = v;
    this.events.push({ type: 'exp', v, t });
    return this;
  }
  setTargetAtTime(v: number, t: number, tau: number): this {
    this.value = v;
    this.events.push({ type: 'target', v, t, tau });
    return this;
  }
  cancelScheduledValues(t: number): this {
    this.events.push({ type: 'cancel', v: this.value, t });
    return this;
  }
  cancelAndHoldAtTime(t: number): this {
    this.events.push({ type: 'hold', v: this.value, t });
    return this;
  }
}

export class FakeNode {
  readonly outputs = new Set<unknown>();
  channelCount = 2;
  channelCountMode = 'max';
  channelInterpretation = 'speakers';
  disconnected = false;
  constructor(
    readonly context: FakeAudioContext,
    readonly kind: string,
  ) {}
  connect<T>(dest: T): T {
    this.outputs.add(dest);
    return dest;
  }
  disconnect(): void {
    this.outputs.clear();
    this.disconnected = true;
  }
}

export class FakeGain extends FakeNode {
  readonly gain = new FakeParam(1);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'gain');
  }
}

export class FakeBiquad extends FakeNode {
  type = 'lowpass';
  readonly frequency = new FakeParam(350);
  readonly Q = new FakeParam(1);
  readonly gain = new FakeParam(0);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'biquad');
  }
}

export class FakePanner extends FakeNode {
  panningModel = 'equalpower';
  distanceModel = 'inverse';
  refDistance = 1;
  maxDistance = 10000;
  rolloffFactor = 1;
  coneInnerAngle = 360;
  coneOuterAngle = 360;
  coneOuterGain = 0;
  readonly positionX = new FakeParam(0);
  readonly positionY = new FakeParam(0);
  readonly positionZ = new FakeParam(0);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'panner');
  }
}

export class FakeCompressor extends FakeNode {
  readonly threshold = new FakeParam(-24);
  readonly knee = new FakeParam(30);
  readonly ratio = new FakeParam(12);
  readonly attack = new FakeParam(0.003);
  readonly release = new FakeParam(0.25);
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'compressor');
  }
}

export class FakeAudioBuffer {
  readonly duration: number;
  private data: Float32Array[];
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.duration = length / sampleRate;
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  getChannelData(c: number): Float32Array {
    return this.data[c];
  }
}

export class FakeBufferSource extends FakeNode {
  buffer: FakeAudioBuffer | null = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  readonly playbackRate = new FakeParam(1);
  readonly detune = new FakeParam(0);
  onended: (() => void) | null = null;
  startArgs?: { when: number; offset: number; duration?: number };
  stopAt?: number;
  ended = false;
  constructor(ctx: FakeAudioContext) {
    super(ctx, 'source');
  }
  start(when = 0, offset = 0, duration?: number): void {
    if (this.startArgs) throw new Error('InvalidStateError: start called twice');
    this.startArgs = { when, offset, duration };
    this.context.sources.push(this);
  }
  stop(when = 0): void {
    if (!this.startArgs) throw new Error('InvalidStateError: stop before start');
    this.stopAt = this.stopAt === undefined ? when : Math.min(this.stopAt, when);
  }
  /** Context time at which this source ends. */
  endTime(): number {
    const s = this.startArgs;
    if (!s) return Number.POSITIVE_INFINITY;
    const rate = this.playbackRate.value || 1;
    const natural = this.loop
      ? Number.POSITIVE_INFINITY
      : s.when + (s.duration ?? (this.buffer?.duration ?? 0) - s.offset) / rate;
    return this.stopAt === undefined ? natural : Math.min(natural, Math.max(this.stopAt, 0));
  }
}

export class FakeListener {
  readonly positionX = new FakeParam(0);
  readonly positionY = new FakeParam(0);
  readonly positionZ = new FakeParam(0);
  readonly forwardX = new FakeParam(0);
  readonly forwardY = new FakeParam(0);
  readonly forwardZ = new FakeParam(-1);
  readonly upX = new FakeParam(0);
  readonly upY = new FakeParam(1);
  readonly upZ = new FakeParam(0);
}

function wavInfo(ab: ArrayBuffer): { channels: number; rate: number; frames: number } | undefined {
  if (ab.byteLength < 44) return undefined;
  const dv = new DataView(ab);
  const tag = (o: number) =>
    String.fromCharCode(dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3));
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return undefined;
  let channels = 1;
  let rate = 48000;
  let bits = 16;
  let o = 12;
  while (o + 8 <= ab.byteLength) {
    const id = tag(o);
    const size = dv.getUint32(o + 4, true);
    if (id === 'fmt ') {
      channels = dv.getUint16(o + 10, true);
      rate = dv.getUint32(o + 12, true);
      bits = dv.getUint16(o + 22, true);
    } else if (id === 'data') {
      return { channels, rate, frames: Math.floor(size / (channels * (bits / 8))) };
    }
    o += 8 + size + (size & 1);
  }
  return undefined;
}

export class FakeAudioContext {
  currentTime = 0;
  state: 'running' | 'suspended' | 'closed' = 'running';
  readonly sampleRate = 48000;
  baseLatency = 0.005;
  outputLatency = 0.01;
  readonly destination = new FakeNode(this, 'destination');
  readonly listener = new FakeListener();
  readonly sources: FakeBufferSource[] = [];
  readonly created: FakeNode[] = [];
  resumeCalls = 0;
  suspendCalls = 0;
  /** When set, resume() leaves the state unchanged (autoplay-blocked simulation). */
  blockResume = false;

  constructor(private readonly perfNow: () => number = () => 0) {}

  private track<T extends FakeNode>(n: T): T {
    this.created.push(n);
    return n;
  }
  createGain(): FakeGain {
    return this.track(new FakeGain(this));
  }
  createBiquadFilter(): FakeBiquad {
    return this.track(new FakeBiquad(this));
  }
  createPanner(): FakePanner {
    return this.track(new FakePanner(this));
  }
  createDynamicsCompressor(): FakeCompressor {
    return this.track(new FakeCompressor(this));
  }
  createBufferSource(): FakeBufferSource {
    return this.track(new FakeBufferSource(this));
  }
  createBuffer(channels: number, length: number, rate: number): FakeAudioBuffer {
    return new FakeAudioBuffer(channels, length, rate);
  }
  async decodeAudioData(ab: ArrayBuffer): Promise<FakeAudioBuffer> {
    const w = wavInfo(ab);
    if (!w) throw new Error('EncodingError: unable to decode');
    const frames = Math.max(1, Math.round((w.frames * this.sampleRate) / w.rate));
    return new FakeAudioBuffer(w.channels, frames, this.sampleRate);
  }
  getOutputTimestamp(): { contextTime: number; performanceTime: number } {
    return { contextTime: this.currentTime, performanceTime: this.perfNow() };
  }
  async resume(): Promise<void> {
    this.resumeCalls++;
    if (!this.blockResume && this.state !== 'closed') this.state = 'running';
  }
  async suspend(): Promise<void> {
    this.suspendCalls++;
    if (this.state !== 'closed') this.state = 'suspended';
  }
  async close(): Promise<void> {
    this.state = 'closed';
  }
  addEventListener(): void {}
  removeEventListener(): void {}

  /** Advance the audio clock by dt seconds and fire `ended` on finished sources. */
  advance(dt: number): void {
    if (this.state === 'running') this.currentTime += dt;
    for (const s of this.sources) {
      if (!s.ended && this.currentTime >= s.endTime()) {
        s.ended = true;
        s.onended?.();
      }
    }
  }

  /** Sources not yet ended. */
  live(): FakeBufferSource[] {
    return this.sources.filter((s) => !s.ended);
  }
}
