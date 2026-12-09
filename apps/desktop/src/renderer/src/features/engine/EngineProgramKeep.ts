/**
 * Program keep-alive (unit 46, hitches). three destroys a program as soon as the last material using it is
 * disposed, and builds it again the next time a material needs that key. Characters swap weapons and
 * gadgets by disposing the holder's cloned materials (character.ts WeaponHolder.clear), so a player
 * switching primary ↔ secondary rebuilt the same lit programs again and again: real Chalet R04 (spec 46
 * hitches) compiled the same weapon / gadget programs 6–10 times in one round, each holding the GPU
 * process 20–700 ms while ANGLE translated it (D3D/FXC), and the program gate held the item back meanwhile.
 *
 * Every program three creates gets one extra reference here (a keeper material that lists it, released
 * through three's own material dispose path), so it outlives its materials and the next material with the
 * same key gets it at once. Programs only this keeper still holds are released oldest-idle first once more
 * than `maxIdle` of them are kept (a map switch leaves the old map's programs idle).
 *
 * Switch: `engine.experiment({ programKeep: false })` (releases everything kept).
 */
import * as THREE from 'three';

interface ProgramLike {
  id: number;
  cacheKey: string;
  usedTimes: number;
}

interface Kept {
  program: ProgramLike;
  keeper: THREE.Material;
  /** Last check at which a material other than the keeper used it (frame number). */
  usedAt: number;
  /** Only the keeper held it at the last check. */
  idle: boolean;
}

/** Idle programs kept at most (each is a linked GL program: tens of KB of driver memory). */
export const PROGRAM_KEEP_MAX_IDLE = 160;
/** Frames between idle sweeps. */
const SWEEP_FRAMES = 30;

export class ProgramKeep {
  enabled = true;
  private readonly kept = new Map<ProgramLike, Kept>();
  private lastId = -1;
  private frameNo = 0;
  /** three's material dispose listener (WebGLRenderer onMaterialDispose): releases a material's programs. */
  private release: ((e: { target: THREE.Material }) => void) | null = null;
  readonly stats = { kept: 0, idle: 0, released: 0, reused: 0 };

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    readonly maxIdle = PROGRAM_KEEP_MAX_IDLE,
  ) {}

  /** Find three's dispose listener: compile a throwaway material and take the listener three added to it. */
  private releaser(): ((e: { target: THREE.Material }) => void) | null {
    if (this.release) return this.release;
    const m = new THREE.MeshBasicMaterial();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), m);
    try {
      this.renderer.compile(mesh, new THREE.Camera());
    } catch {
      return null;
    }
    const l = (m as unknown as { _listeners?: Record<string, ((e: unknown) => void)[]> })._listeners?.dispose;
    const fn = l?.length === 1 ? l[0] : null;
    if (fn) this.release = fn as (e: { target: THREE.Material }) => void;
    m.dispose();
    mesh.geometry.dispose();
    return this.release;
  }

  private programs(): ProgramLike[] {
    return (this.renderer.info.programs ?? []) as unknown as ProgramLike[];
  }

  /** After a frame: keep the programs created since the last call; every few frames, release old idle ones. */
  tick(): void {
    this.frameNo++;
    if (!this.enabled) return;
    const list = this.programs();
    let max = this.lastId;
    for (const p of list) {
      if (p.id <= this.lastId) continue;
      if (p.id > max) max = p.id;
      this.keep(p);
    }
    this.lastId = max;
    if (this.frameNo % SWEEP_FRAMES === 0) this.sweep();
  }

  private keep(p: ProgramLike): void {
    if (this.kept.has(p)) return;
    const release = this.releaser();
    if (!release) return;
    const keeper = new THREE.Material();
    keeper.name = 'program-keep';
    const props = this.renderer.properties.get(keeper) as { programs?: Map<string, ProgramLike> };
    props.programs = new Map([[p.cacheKey, p]]);
    keeper.addEventListener(
      'dispose',
      release as unknown as THREE.EventListener<object, 'dispose', THREE.Material>,
    );
    p.usedTimes++;
    this.kept.set(p, { program: p, keeper, usedAt: this.frameNo, idle: false });
  }

  /** Release the oldest idle programs beyond `maxIdle`. */
  private sweep(): void {
    const idle: Kept[] = [];
    for (const k of this.kept.values()) {
      if (k.program.usedTimes > 1) {
        if (k.idle) this.stats.reused++;
        k.idle = false;
        k.usedAt = this.frameNo;
      } else {
        k.idle = true;
        idle.push(k);
      }
    }
    this.stats.kept = this.kept.size;
    this.stats.idle = idle.length;
    if (idle.length <= this.maxIdle) return;
    idle.sort((a, b) => a.usedAt - b.usedAt);
    for (const k of idle.slice(0, idle.length - this.maxIdle)) this.drop(k);
    this.stats.kept = this.kept.size;
    this.stats.idle = this.maxIdle;
  }

  private drop(k: Kept): void {
    this.kept.delete(k.program);
    k.keeper.dispose(); // three: releaseProgram (destroyed once nothing else uses it)
    this.stats.released++;
  }

  /** Switch off: release everything kept. */
  setEnabled(on: boolean): void {
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) {
      // programs created while off are not kept (lastId moves on): only new ones from here
      let max = this.lastId;
      for (const p of this.programs()) if (p.id > max) max = p.id;
      this.lastId = max;
      return;
    }
    for (const k of [...this.kept.values()]) this.drop(k);
    this.stats.kept = 0;
    this.stats.idle = 0;
  }

  dispose(): void {
    this.setEnabled(false);
  }
}
