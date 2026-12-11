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
/** Most tiles kept (LRU); at 256 px a tile is 0.5 MB (RGBA half float), plus 0.25 MB split (unit 149, sRGB 8-bit). */
export const MAX_TILES = 64;
/** Most tiles rendered for one minimap refresh before unit 115 (missing ones; then at most one stale one). */
export const MAX_NEW_PER_FRAME = 2;
/** A stale tile is re-rendered at most this often (ms). */
export const STALE_REFRESH_MS = 200;
/** Unit 115: a tile drawn at another adaptation is rescaled up to this many stops before it is drawn again. */
export const RESCALE_STOPS = 2;

/**
 * Unit 115 switches (`engine.experiment({ tilePace, tileRescale })`, docs/units/115-follow-seek-ui.md):
 * - `layers` (`tilePace`): the floor / clip / resolution part of the frame (`TileFrame.layer`) no longer drops the
 *   cache when it changes: each layer keeps its tiles (one LRU over all), so a follow switch to a player on
 *   another floor, and back, finds the tiles it drew before. Off: a new layer drops every tile, as before.
 * - `maxNew` (`tilePace`): missing tiles rendered per refresh (each is a top-down render of the whole map,
 *   60–150 ms on the dev VM): 1 instead of `MAX_NEW_PER_FRAME`, so a follow switch spreads its tiles over more,
 *   shorter frames.
 * - `rescaleStops` (`tileRescale`; 0 = off, the default): a tile keeps the adaptation it was lit at and its quad
 *   rescales it to the current one, so tiles are drawn again only when it moved more than this many stops, not at
 *   every quarter stop (`minimapTuning.tileAdapt`). Off by default: the lit scene scales with the adaptation, but
 *   the half-float tile saturates (an exterior drawn at an interior adaptation) and display-referred surfaces do
 *   not scale, so a rescaled tile differs visibly from a re-drawn one (spec 82: 7 stops, mean 13 levels).
 */
export const TILE_TUNING = { layers: true, maxNew: 1, rescaleStops: 0, settleMs: 1500, split: true } as const;
export const tileTuning: {
  layers: boolean;
  maxNew: number;
  rescaleStops: number;
  settleMs: number;
  split: boolean;
} = {
  ...TILE_TUNING,
};

/**
 * Unit 149 (`tileSplit`, `tileTuning.split`; on): a tile keeps the unlit part of its image apart. The lit scene
 * scales with the adaptation (the rig folds it into every light), but the section caps, the under-floor dimmer and
 * the exterior sheet are unlit (display-referred): a rescaled tile showed them at the brightness of the adaptation
 * the tile was drawn at, until the tile was drawn again (unit 133: up to about 2 s behind the main view, tile by
 * tile). Each tile render now also draws those objects alone over the tile's depth into a second, sRGB 8-bit
 * texture (`MinimapRenderer.renderTile` `display`), and the quad shows (tile − unlit) × the rescale + unlit: the
 * same image as a tile drawn at the current adaptation. A split tile is drawn again for the adaptation only past
 * `rescaleLimit()` stops (half-float range), not at every settled quarter stop.
 */
export function tilesSplit(): boolean {
  return tileTuning.split && tilesRescale();
}

/**
 * Unit 133 (`tileSettle`, `tileTuning.settleMs`; 0 = off): while the main view's adaptation moves (the free camera
 * flying in and out of a building, a player walking out), tiles are not drawn again at every quarter stop (one
 * whole-map tile render per 200 ms, a 30–80 ms frame each on a slow CPU: a stutter several times a second). They
 * keep the adaptation they were lit at and their quads rescale it to the current one, which is exact for the lit
 * scene (the rig folds the adaptation into every light). Once the adaptation has held its quarter stop for
 * `settleMs`, the tiles off by a quarter stop are drawn again at `SETTLED_REFRESH_MS`, so a settled minimap is the
 * same image as before; a tile more than `SETTLE_RESCALE_STOPS` off is drawn again at once (the half-float tile and
 * display-referred surfaces do not rescale that far).
 */
export const SETTLED_REFRESH_MS = 500;
export const SETTLE_RESCALE_STOPS = 3;

/** Unit 133: tiles keep their adaptation and rescale it (`tileTuning.settleMs` or `rescaleStops`). */
export function tilesRescale(): boolean {
  return tileTuning.settleMs > 0 || tileTuning.rescaleStops > 0;
}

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
  /** Unit 115: the global part of it (`TileFrame.epoch`), to tell why a tile went stale (`staleWhy`). */
  base: number;
  /** Unit 115: the adaptation it was lit at (`TileFrame.adapt`; NaN: none given). */
  adapt: number;
  /** Unit 149: the texture of its unlit part (`tilesSplit`). */
  disp: THREE.WebGLRenderTarget | null;
  /** Unit 149: `disp` holds the unlit part of the tile as last drawn. */
  hasDisp: boolean;
  /**
   * Unit 149: its rescale is exact (drawn with its unlit part, and nothing else display-referred: no map emissive),
   * so it is not drawn again at a settled quarter stop.
   */
  split: boolean;
  used: number;
}

/** Unit 149: what a tile render did (`TileFrame.renderTile`). */
export interface TileRenderInfo {
  /** The unlit part was drawn into `display`. */
  display: boolean;
  /**
   * The lit image holds display-referred light the unlit part does not (map emissive: its exposure-compensated
   * term does not follow the adaptation): its rescale is not exact.
   */
  residual: boolean;
}

/** What a tile render needs from the tactical system. */
export interface TileFrame {
  /** Cache identity: map, round, mirror. A change drops every tile. */
  key: string;
  /**
   * Unit 115: the floor, clip height and tile resolution. Tiles are kept per layer (`tileTuning.layers`; off: a
   * new layer drops every tile, like a new key).
   */
  layer?: string;
  /**
   * Unit 115: the adaptation the scene is lit at now (`tileTuning.rescaleStops`): tiles drawn at another one are
   * rescaled to it. Absent: no rescale (the epoch carries the adaptation, `minimapTuning.tileAdapt`).
   */
  adapt?: number;
  /**
   * Unit 133 (`tileTuning.settleMs`): the adaptation has held its quarter stop for that long, so tiles lit at
   * another quarter stop may be drawn again. Absent: settled.
   */
  settled?: boolean;
  /**
   * Unit 115: a timeline drag is on: the adaptation makes no tile stale (they are rescaled; the drag's held epoch,
   * unit 101, draws them again after it), as the quarter-stop epoch was held during a drag.
   */
  holdAdapt?: boolean;
  /** Bumped when what the tiles show changes (destruction, seek, streaming); tiles re-render lazily. */
  epoch: number;
  /**
   * Per-tile part of the epoch (added to `epoch`): what changed in one tile only (a gadget placed in it), so
   * only that tile re-renders.
   */
  tileEpoch?(ix: number, iy: number): number;
  /** Tile resolution (px). */
  px: number;
  /**
   * Render the static scene top-down over replay square [x0, x0+size] × [y0, y0+size] into `target`, and (unit
   * 149) its unlit objects alone into `display` when given.
   */
  renderTile(
    target: THREE.WebGLRenderTarget,
    x0: number,
    y0: number,
    size: number,
    display?: THREE.WebGLRenderTarget,
  ): TileRenderInfo | undefined;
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
uniform sampler2D tDisp;
uniform float uScale;
uniform float uSplit;
varying vec2 vUv;
void main() {
  vec4 c = texture2D(tTile, vUv);
  // unit 149: the unlit part is not rescaled
  vec3 d = uSplit > 0.5 ? texture2D(tDisp, vUv).rgb : vec3(0.0);
  gl_FragColor = vec4(max(c.rgb - d, 0.0) * uScale + d, c.a);
}`;

/**
 * One material for every tile quad of a cache: per-tile materials released the shader program whenever the
 * last old tile was dropped (every follow switch), and the next tile compiled it again (0.27–0.58 s,
 * docs/units/46-frame-cost.md, "CPU frame time and hitches"). Each quad sets its texture before drawing.
 */
function quadMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: { tTile: { value: null }, tDisp: { value: null }, uScale: { value: 1 }, uSplit: { value: 0 } },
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

/** Unit 115: the current adaptation when tiles are rescaled to it (NaN: no rescale). */
function adaptOf(f: TileFrame): number {
  const a = f.adapt;
  return tilesRescale() && a !== undefined && Number.isFinite(a) && a > 0 ? a : Number.NaN;
}

/** Unit 133: the quarter stop of an adaptation (the step at which tiles were drawn again before). */
export const quarterStop = (a: number): number => Math.round(Math.log2(a) * 4);

/** Stops the quads rescale a tile at most (beyond it the tile is drawn again). */
function rescaleLimit(): number {
  return tileTuning.rescaleStops > 0 ? tileTuning.rescaleStops : SETTLE_RESCALE_STOPS;
}

/**
 * Why tile `t` must be drawn again for frame `f`: its content (`epoch`), its adaptation (`adapt`), or not at all
 * (null).
 */
export function tileStaleWhy(
  f: TileFrame,
  t: { ix: number; iy: number; epoch: number; adapt: number; split?: boolean },
): 'epoch' | 'adapt' | null {
  if (t.epoch !== epochOf(f, t.ix, t.iy)) return 'epoch';
  const a = adaptOf(f);
  if (Number.isNaN(a) || f.holdAdapt) return null;
  // drawn without an adaptation (rescale switched on since), or further off than the rescale covers
  if (!(t.adapt > 0) || Math.abs(Math.log2(a / t.adapt)) > rescaleLimit()) return 'adapt';
  // unit 149: a split tile (drawn with its unlit part, while the split is on) rescales exactly
  if (t.split && tilesSplit()) return null;
  // drawn split but the split is off now: its quad shows it as one image, drawn again like any other
  // unit 133: once settled, at the quarter stop it would have been drawn at before
  if (tileTuning.rescaleStops <= 0 && f.settled !== false && quarterStop(a) !== quarterStop(t.adapt))
    return 'adapt';
  return null;
}

/** True when tile `t` must be drawn again for frame `f` (its content or its adaptation is out of date). */
export function tileStale(
  f: TileFrame,
  t: { ix: number; iy: number; epoch: number; adapt: number; split?: boolean },
): boolean {
  return tileStaleWhy(f, t) !== null;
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
  private lastAdaptRedraw = Number.NEGATIVE_INFINITY;
  private tick = 0;
  /** Unit 115: the adaptation of the frame being composed (NaN: tiles drawn as they are). */
  private adaptNow = Number.NaN;
  /**
   * Unit 115: the layer shown last, and how many of its stale tiles may still be drawn at the new-tile pace
   * after a switch to it (at most the tiles in view then: a map that keeps changing does not keep the pace up).
   */
  private layer: string | undefined;
  private catchUp = 0;
  /** Tile renders so far (e2e / profiling). */
  rendered = 0;
  /** Unit 115: of those, missing tiles drawn (the rest re-drew stale ones). */
  renderedNew = 0;
  /** Unit 149: of those, tiles drawn with their unlit part apart (`tilesSplit`), and of them, exact ones. */
  renderedSplit = 0;
  renderedExact = 0;
  /** Unit 115: stale tiles drawn again, by cause: the global epoch, the tile's own part, the adaptation. */
  readonly staleWhy = { global: 0, tile: 0, adapt: 0 };

  get size(): number {
    return this.tiles.size;
  }

  /**
   * Make the tiles around (cx, cy) current (within the per-refresh budget) and show only those quads.
   * Returns how many tiles were rendered now.
   */
  prepare(f: TileFrame, cx: number, cy: number, radius: number, now: number): number {
    const layered = tileTuning.layers;
    const key = layered ? f.key : `${f.key}#${f.layer ?? ''}`;
    if (key !== this.key) {
      this.clear();
      this.key = key;
    }
    const layer = layered ? (f.layer ?? '') : '';
    // back on a layer drawn before: its stale tiles (the map changed meanwhile) go at the new-tile pace, as the
    // whole layer did when a layer change dropped the cache
    const want = tilesAround(cx, cy, radius);
    if (this.layer !== undefined && layer !== this.layer) this.catchUp = want.length;
    this.layer = layer;
    this.tick++;
    this.adaptNow = adaptOf(f);
    for (const t of this.tiles.values()) t.quad.visible = false;
    let budget = Math.max(1, Math.floor(tileTuning.maxNew));
    let renderedNow = 0;
    let missing = 0;
    const stale: Tile[] = [];
    /** Unit 133: of them, the first whose content is stale (not only its adaptation). */
    let staleEpoch: Tile | undefined;
    for (const w of want) {
      const id = `${layer}#${w.ix},${w.iy}`;
      let t = this.tiles.get(id);
      if (!t) {
        if (budget <= 0) {
          missing++;
          continue; // drawn on a later refresh
        }
        budget--;
        t = this.create(f, id, w.ix, w.iy);
        this.draw(f, t);
        this.renderedNew++;
        renderedNow++;
      } else {
        const why = tileStaleWhy(f, t);
        if (why) {
          stale.push(t);
          if (why === 'epoch') staleEpoch ??= t;
        }
      }
      t.used = this.tick;
      t.quad.visible = true;
    }
    if (this.catchUp > 0) {
      let drawn = 0;
      for (const t of stale) {
        if (budget <= 0 || this.catchUp <= 0) break;
        this.draw(f, t);
        budget--;
        this.catchUp--;
        drawn++;
      }
      renderedNow += drawn;
      if (drawn === stale.length && !missing) this.catchUp = 0; // the view is current
      if (renderedNow) {
        this.evict();
        return renderedNow;
      }
    }
    // one stale tile per STALE_REFRESH_MS (nearest first), and only when no new tile took the time; unit 133: a
    // tile only a quarter stop off the settled adaptation (its quad rescales it meanwhile) per SETTLED_REFRESH_MS
    if (stale.length && renderedNow === 0 && now - this.lastStale >= STALE_REFRESH_MS) {
      const settledOnly = tileTuning.settleMs > 0 && tileTuning.rescaleStops <= 0 && !staleEpoch;
      const t = staleEpoch ?? stale[0];
      const adaptOnly = settledOnly && Math.abs(Math.log2(this.adaptNow / t.adapt)) <= rescaleLimit();
      if (!adaptOnly || now - this.lastAdaptRedraw >= SETTLED_REFRESH_MS) {
        this.draw(f, t);
        this.lastStale = now;
        if (adaptOnly) this.lastAdaptRedraw = now;
        renderedNow++;
      }
    }
    this.evict();
    return renderedNow;
  }

  private create(f: TileFrame, id: string, ix: number, iy: number): Tile {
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
      // unit 149: its unlit part (only while the split is on: off, the tile shows as one image)
      const split = t.hasDisp && t.disp !== null && tilesSplit();
      material.uniforms.tDisp.value = split ? (t.disp as THREE.WebGLRenderTarget).texture : null;
      material.uniforms.uSplit.value = split ? 1 : 0;
      // unit 115: lit at t.adapt, shown at the current adaptation (1 without a rescale)
      // (clamped to the rescale range: during a drag the adaptation makes no tile stale)
      const a = this.adaptNow;
      const lim = 2 ** rescaleLimit();
      material.uniforms.uScale.value =
        Number.isNaN(a) || !(t.adapt > 0) ? 1 : Math.min(lim, Math.max(1 / lim, a / t.adapt));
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
    const t: Tile = {
      ix,
      iy,
      rt,
      quad,
      epoch: Number.NaN,
      base: Number.NaN,
      adapt: Number.NaN,
      disp: null,
      hasDisp: false,
      split: false,
      used: this.tick,
    };
    this.tiles.set(id, t);
    this.scene.add(quad);
    return t;
  }

  private draw(f: TileFrame, t: Tile): void {
    // unit 149: the unlit part in its own texture (sRGB 8-bit: display-referred colours, at most 1)
    const split = tilesSplit() && !Number.isNaN(adaptOf(f));
    if (split && (!t.disp || t.disp.width !== t.rt.width)) {
      t.disp?.dispose();
      t.disp = new THREE.WebGLRenderTarget(t.rt.width, t.rt.height, {
        type: THREE.UnsignedByteType,
        colorSpace: THREE.SRGBColorSpace,
        depthBuffer: false,
        generateMipmaps: false,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
      });
    } else if (!split && t.disp) {
      t.disp.dispose();
      t.disp = null;
    }
    const info = f.renderTile(
      t.rt,
      t.ix * TILE_M,
      t.iy * TILE_M,
      TILE_M,
      split ? (t.disp ?? undefined) : undefined,
    );
    // the unlit part counts only when the render drew it (no caps: nothing was drawn into `disp`)
    t.hasDisp = split && info?.display === true;
    t.split = t.hasDisp && info?.residual !== true;
    if (t.hasDisp) this.renderedSplit++;
    if (t.split) this.renderedExact++;
    if (!Number.isNaN(t.base)) {
      // a stale tile drawn again: why
      if (t.base !== f.epoch) this.staleWhy.global++;
      else if (t.epoch !== epochOf(f, t.ix, t.iy)) this.staleWhy.tile++;
      else this.staleWhy.adapt++;
    }
    t.epoch = epochOf(f, t.ix, t.iy);
    t.base = f.epoch;
    t.adapt = adaptOf(f);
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
    t.disp?.dispose();
    this.tiles.delete(id);
  }

  clear(): void {
    for (const [id, t] of [...this.tiles]) this.drop(id, t);
    this.key = '';
    this.layer = undefined;
    this.catchUp = 0;
  }

  dispose(): void {
    this.clear();
    this.geometry.dispose();
    this.material.dispose();
  }
}
