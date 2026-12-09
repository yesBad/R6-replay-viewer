/**
 * Which programs each frame created, and how long that frame took (`engine.compileLog`): what the first-use
 * stalls after a map load or a seek are made of. A program three creates inside a render is compiled and
 * linked there, and its first use blocks until the link is done (seconds per frame on a fresh map); one
 * created by `compileAsync` ahead of time shows up in the frame that submitted it, and costs nothing when drawn.
 */
import type * as THREE from 'three';

export interface CompileLogEntry {
  /** performance.now() at the end of the frame. */
  at: number;
  /** Frame wall time (ms, systems + render); -1: created between frames (compileAsync ahead of time). */
  ms: number;
  /** New programs: name, tagged `depth` / `distance` (shadow passes) and `lit` (lighting hook). */
  programs: string[];
  /** How many of them had been built before (same cache key: destroyed with their last material, rebuilt). */
  again?: number;
}

const MAX = 400;

interface ProgramLike {
  id: number;
  name: string;
  cacheKey: string;
  isReady?(): boolean;
  getUniforms?(): unknown;
  fragmentShader?: WebGLShader;
}

/** An unnamed program's fragment `main` (first characters): which shader it is. */
function mainOf(gl: WebGL2RenderingContext | null, p: ProgramLike): string {
  const src = gl && p.fragmentShader ? (gl.getShaderSource(p.fragmentShader) ?? '') : '';
  const i = src.lastIndexOf('void main');
  return i < 0 ? '' : `:${src.slice(i + 9, i + 70).replace(/\s+/g, ' ')}`;
}

/** A first use of a program that blocked (three links / checks a program on its first draw). */
export interface FirstUseEntry {
  at: number;
  ms: number;
  program: string;
  /** Linked already when first used (the wait was for the GPU process, not this link). */
  linked: boolean;
}

/** First uses slower than this are logged. */
const FIRST_USE_MS = 50;

/** Short label of a program for the log. */
export function programLabel(p: ProgramLike, gl: WebGL2RenderingContext | null = null): string {
  const k = p.cacheKey;
  const tags: string[] = [];
  if (/MeshDepthMaterial|depth/i.test(p.name)) tags.push('depth');
  if (/MeshDistanceMaterial/i.test(p.name)) tags.push('distance');
  if (/r6lit/.test(k)) tags.push('lit');
  // unnamed material: its shader id (built-in type, or a custom shader's id) and its own cache key part
  const parts = k.split(',');
  const name = p.name || `?:${parts[0]}${mainOf(gl, p)}`;
  return `${name}${tags.length ? `[${tags.join(',')}]` : ''}`;
}

export class CompileLog {
  private lastId = -1;
  readonly entries: CompileLogEntry[] = [];
  readonly firstUses: FirstUseEntry[] = [];
  /** Programs seen created since the log began (all frames, also outside renders). */
  created = 0;
  /** Of those, rebuilt with a cache key built before. */
  rebuilt = 0;
  private readonly keys = new Set<string>();

  constructor(private readonly renderer: THREE.WebGLRenderer) {}

  private gl(): WebGL2RenderingContext | null {
    return (this.renderer.getContext?.() as WebGL2RenderingContext | undefined) ?? null;
  }

  /**
   * Record the programs created since the last call: after a frame (`ms` its wall time; frames over
   * `longMs` are logged even without new programs) or before one (`ms` -1).
   */
  frame(at: number, ms: number, longMs = 100): void {
    const list = (this.renderer.info.programs ?? []) as unknown as ProgramLike[];
    const fresh: ProgramLike[] = [];
    let max = this.lastId;
    for (const p of list) {
      if (p.id > this.lastId) {
        fresh.push(p);
        this.watchFirstUse(p);
        if (p.id > max) max = p.id;
      }
    }
    this.lastId = max;
    if (!fresh.length && !(ms > longMs)) return;
    this.created += fresh.length;
    let again = 0;
    for (const p of fresh) {
      if (this.keys.has(p.cacheKey)) again++;
      else this.keys.add(p.cacheKey);
    }
    this.rebuilt += again;
    const e: CompileLogEntry = {
      at: Math.round(at),
      ms: Math.round(ms),
      programs: fresh.map((p) => programLabel(p, this.gl())),
    };
    if (again) e.again = again;
    this.entries.push(e);
    if (this.entries.length > MAX) this.entries.splice(0, this.entries.length - MAX);
  }

  /** Time the program's first `getUniforms` (three's first-use link check), logging slow ones. */
  private watchFirstUse(p: ProgramLike): void {
    const get = p.getUniforms;
    if (typeof get !== 'function' || typeof p.isReady !== 'function') return;
    const log = this.firstUses;
    const gl = this.gl();
    p.getUniforms = function (this: ProgramLike) {
      p.getUniforms = get; // once
      const t0 = performance.now();
      const linked = p.isReady?.() ?? true;
      const out = get.call(this);
      const ms = performance.now() - t0;
      if (ms > FIRST_USE_MS) {
        log.push({ at: Math.round(t0), ms: Math.round(ms), program: programLabel(p, gl), linked });
        if (log.length > MAX) log.splice(0, log.length - MAX);
      }
      return out;
    };
  }

  /** Entries since `since` (performance.now clock). */
  since(since = Number.NEGATIVE_INFINITY): CompileLogEntry[] {
    return this.entries.filter((e) => e.at >= since);
  }
}
