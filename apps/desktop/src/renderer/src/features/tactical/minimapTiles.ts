/**
 * Minimap tile cache. Unit 46 found the minimap was the largest per-frame cost in first and third person: every
 * refresh (15 Hz) drew the whole map a second time, 3,900–4,400 draws and 33–39 ms per render on real maps.
 *
 * The floor-clipped top-down map hardly changes, so it is rendered once per floor into world-aligned square
 * tiles (linear HDR, north-up, `TILE_M` metres each), and a minimap frame only draws the few tiles around the
 * followed player as textured quads (still rotated with the heading, tone mapped and overlaid with the live
 * markers as before). Tiles are rendered lazily (missing ones first, a few per refresh) and re-rendered
 * one at a time when the map changes visibly (destruction, a seek, the map streaming in).
 *
 * Tiles hold the static scene only: the map, the section caps and objects flagged `userData.minimapStatic`.
 * Characters, gadgets, effects and decals are hidden while a tile renders and drawn live on top of the
 * tiles each refresh (the scene with the map hidden: a few draws), under the markers.
 */
import * as THREE from 'three';

/** Tile edge in metres (replay frame). */
export const TILE_M = 48;
/** Most tiles kept (LRU); at 256 px a tile is 0.5 MB (RGBA half float). */
export const MAX_TILES = 64;
/** Most tiles rendered for one minimap refresh (missing ones; then at most one stale one). */
export const MAX_NEW_PER_FRAME = 2;
/** A stale tile is re-rendered at most this often (ms). */
export const STALE_REFRESH_MS = 200;

export interface TileIndex {
  ix: number;
  iy: number;
}

/** Tiles whose square touches the disc of `radius` around (cx, cy), nearest first. */
export function tilesAround(cx: number, cy: number, radius: number, tileM = TILE_M): TileIndex[] {
  const out: (TileIndex & { d: number })[] = [];
  const x0 = Math.floor((cx - radius) / tileM);
  const x1 = Math.floor((cx + radius) / tileM);
  const y0 = Math.floor((cy - radius) / tileM);
  const y1 = Math.floor((cy + radius) / tileM);
  for (let ix = x0; ix <= x1; ix++)
    for (let iy = y0; iy <= y1; iy++) {
      // distance from the centre to the tile square
      const dx = Math.max(ix * tileM - cx, 0, cx - (ix + 1) * tileM);
      const dy = Math.max(iy * tileM - cy, 0, cy - (iy + 1) * tileM);
      const d = Math.hypot(dx, dy);
      if (d <= radius) out.push({ ix, iy, d });
    }
  return out.sort((a, b) => a.d - b.d).map(({ ix, iy }) => ({ ix, iy }));
}

/** Tile texture size (px) for a minimap of `pxPerMetre`: the next power of two (1–2× oversampled), 64–512. */
export function tilePixels(pxPerMetre: number, tileM = TILE_M): number {
  const want = Math.ceil(tileM * Math.max(0.1, pxPerMetre));
  let p = 64;
  while (p < want && p < 512) p *= 2;
  return p;
}

interface Tile {
  ix: number;
  iy: number;
  rt: THREE.WebGLRenderTarget;
  quad: THREE.Mesh<THREE.PlaneGeometry, THREE.ShaderMaterial>;
  /** Scene epoch it was rendered at. */
  epoch: number;
  used: number;
}

/** What a tile render needs from the tactical system. */
export interface TileFrame {
  /** Cache identity: map, round, floor, clip height, tile resolution. A change drops every tile. */
  key: string;
  /** Bumped when what the tiles show changes (destruction, seek, streaming); tiles re-render lazily. */
  epoch: number;
  /**
   * Per-tile part of the epoch (added to `epoch`): what changed in one tile only (a gadget placed in it), so
   * only that tile re-renders.
   */
  tileEpoch?(ix: number, iy: number): number;
  /** Tile resolution (px). */
  px: number;
  /** Render the static scene top-down over replay square [x0, x0+size] × [y0, y0+size] into `target`. */
  renderTile(target: THREE.WebGLRenderTarget, x0: number, y0: number, size: number): void;
  /** Place a top-down camera at replay (cx, cy, eyeZ), north up, covering `half` metres. */
  placeCamera(cam: THREE.OrthographicCamera, cx: number, cy: number, half: number): void;
  /** Replay height of the tile cameras. */
  eyeZ: number;
  /** Replay height of the tile quads (inside the minimap camera's depth range). */
  quadZ: number;
}

const VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const FRAG = /* glsl */ `
uniform sampler2D tTile;
varying vec2 vUv;
void main() {
  gl_FragColor = texture2D(tTile, vUv);
}`;

/**
 * One material for every tile quad of a cache: per-tile materials released the shader program whenever the
 * last old tile was dropped (every follow switch), and the next tile compiled it again (0.27–0.58 s,
 * docs/units/46-frame-cost.md, "CPU frame time and hitches"). Each quad sets its texture before drawing.
 */
function quadMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { tTile: { value: null } },
    vertexShader: VERT,
    fragmentShader: FRAG,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
}

function epochOf(f: TileFrame, ix: number, iy: number): number {
  return f.tileEpoch ? f.epoch + f.tileEpoch(ix, iy) : f.epoch;
}

const _cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 2000);
const _off = new THREE.Matrix4();
const _scale = new THREE.Matrix4();

export class MinimapTileCache {
  /** Composition scene: one quad per cached tile, shown only for the tiles in view. */
  readonly scene = new THREE.Scene();
  private tiles = new Map<string, Tile>();
  private key = '';
  private geometry = new THREE.PlaneGeometry(1, 1);
  private material = quadMaterial();
  private lastStale = Number.NEGATIVE_INFINITY;
  private tick = 0;
  /** Tile renders so far (e2e / profiling). */
  rendered = 0;

  get size(): number {
    return this.tiles.size;
  }

  /**
   * Make the tiles around (cx, cy) current (within the per-refresh budget) and show only those quads.
   * Returns how many tiles were rendered now.
   */
  prepare(f: TileFrame, cx: number, cy: number, radius: number, now: number): number {
    if (f.key !== this.key) {
      this.clear();
      this.key = f.key;
    }
    this.tick++;
    const want = tilesAround(cx, cy, radius);
    for (const t of this.tiles.values()) t.quad.visible = false;
    let budget = MAX_NEW_PER_FRAME;
    let renderedNow = 0;
    const stale: Tile[] = [];
    for (const w of want) {
      const id = `${w.ix},${w.iy}`;
      let t = this.tiles.get(id);
      if (!t) {
        if (budget <= 0) continue; // drawn on a later refresh
        budget--;
        t = this.create(f, w.ix, w.iy);
        this.draw(f, t);
        renderedNow++;
      } else if (t.epoch !== epochOf(f, t.ix, t.iy)) stale.push(t);
      t.used = this.tick;
      t.quad.visible = true;
    }
    // one stale tile per STALE_REFRESH_MS (nearest first), and only when no new tile took the time
    if (stale.length && renderedNow === 0 && now - this.lastStale >= STALE_REFRESH_MS) {
      this.draw(f, stale[0]);
      this.lastStale = now;
      renderedNow++;
    }
    this.evict();
    return renderedNow;
  }

  private create(f: TileFrame, ix: number, iy: number): Tile {
    const rt = new THREE.WebGLRenderTarget(f.px, f.px, {
      type: THREE.HalfFloatType,
      depthBuffer: false,
      generateMipmaps: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    const material = this.material;
    const quad = new THREE.Mesh(this.geometry, material);
    // consecutive quads share the material, so three would skip the uniform upload: flag it per quad
    quad.onBeforeRender = () => {
      material.uniforms.tTile.value = rt.texture;
      material.uniformsNeedUpdate = true;
    };
    quad.frustumCulled = false;
    quad.matrixAutoUpdate = false;
    // The quad covers the tile exactly as the tile camera saw it: in that camera's space (x right, y north,
    // looking down −z), a T × T square pushed down to the quad height. Built in world space, so a mirrored
    // world root needs no special case.
    f.placeCamera(_cam, (ix + 0.5) * TILE_M, (iy + 0.5) * TILE_M, TILE_M / 2);
    _off.makeTranslation(0, 0, -Math.max(0.01, f.eyeZ - f.quadZ));
    quad.matrix
      .copy(_cam.matrixWorld)
      .multiply(_off)
      .multiply(_scale.makeScale(TILE_M, TILE_M, 1));
    quad.matrixWorld.copy(quad.matrix);
    const t: Tile = { ix, iy, rt, quad, epoch: Number.NaN, used: this.tick };
    this.tiles.set(`${ix},${iy}`, t);
    this.scene.add(quad);
    return t;
  }

  private draw(f: TileFrame, t: Tile): void {
    f.renderTile(t.rt, t.ix * TILE_M, t.iy * TILE_M, TILE_M);
    t.epoch = epochOf(f, t.ix, t.iy);
    this.rendered++;
  }

  private evict(): void {
    if (this.tiles.size <= MAX_TILES) return;
    const old = [...this.tiles.entries()].sort((a, b) => a[1].used - b[1].used);
    for (const [id, t] of old.slice(0, this.tiles.size - MAX_TILES)) {
      if (t.used === this.tick) continue;
      this.drop(id, t);
    }
  }

  private drop(id: string, t: Tile): void {
    this.scene.remove(t.quad);
    t.rt.dispose();
    this.tiles.delete(id);
  }

  clear(): void {
    for (const [id, t] of [...this.tiles]) this.drop(id, t);
    this.key = '';
  }

  dispose(): void {
    this.clear();
    this.geometry.dispose();
    this.material.dispose();
  }
}
