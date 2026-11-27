/**
 * Marker textures drawn on 2D canvases: operator discs (extracted operator icon when the asset manifest
 * has one, else initials), death X, defuser, drone, camera and rings. Without a 2D context (tests) a
 * 1×1 white texture is returned so the scene graph still works.
 */
import * as THREE from 'three';

const SIZE = 128;

function canvas2d(size = SIZE): { c: HTMLCanvasElement; g: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  let g: CanvasRenderingContext2D | null = null;
  try {
    g = c.getContext('2d');
  } catch {
    g = null;
  }
  return g ? { c, g } : null;
}

function blank(): THREE.Texture {
  const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, THREE.RGBAFormat);
  t.needsUpdate = true;
  return t;
}

function finish(c: HTMLCanvasElement): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  t.needsUpdate = true;
  return t;
}

const FONT = "700 {px}px 'ScoutCond', 'Barlow Condensed', 'Roboto Condensed', sans-serif";

/** Initials for an operator name ("THERMITE" → "TH", "JÄGER" → "JÄ"). */
export function initials(name: string | undefined, n = 2): string {
  const s = (name ?? '?').trim().replace(/\s+/g, '');
  return (s.slice(0, n) || '?').toUpperCase();
}

/** Disc labels for a round's operators: two letters, three where two operators would collide. */
export function operatorLabels(names: readonly (string | undefined)[]): string[] {
  const two = names.map((n) => initials(n));
  const count = new Map<string, number>();
  for (const l of two) count.set(l, (count.get(l) ?? 0) + 1);
  return names.map((n, i) => ((count.get(two[i]) ?? 0) > 1 ? initials(n, 3) : two[i]));
}

export interface DiscOptions {
  label: string;
  color: string;
  image?: CanvasImageSource | null;
}

/** Draw an operator disc into a canvas texture (redrawn in place when the icon image arrives). */
export function drawDisc(tex: THREE.Texture, o: DiscOptions): void {
  const c = tex.image as HTMLCanvasElement | undefined;
  const g = c?.getContext?.('2d');
  if (!c || !g) return;
  const r = SIZE / 2;
  g.clearRect(0, 0, SIZE, SIZE);
  // dark drop shadow ring for contrast on bright floors
  g.beginPath();
  g.arc(r, r, r - 2, 0, Math.PI * 2);
  g.fillStyle = 'rgba(5,7,12,0.85)';
  g.fill();
  g.beginPath();
  g.arc(r, r, r - 8, 0, Math.PI * 2);
  g.fillStyle = o.color;
  g.fill();
  g.beginPath();
  g.arc(r, r, r - 20, 0, Math.PI * 2);
  g.fillStyle = '#0c0f16';
  g.fill();
  if (o.image) {
    g.save();
    g.beginPath();
    g.arc(r, r, r - 22, 0, Math.PI * 2);
    g.clip();
    g.drawImage(o.image, 22, 22, SIZE - 44, SIZE - 44);
    g.restore();
  } else {
    g.fillStyle = '#ffffff';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.font = FONT.replace('{px}', o.label.length > 2 ? '42' : '50');
    g.fillText(o.label, r, r + 3, SIZE - 46);
  }
  tex.needsUpdate = true;
}

export function discTexture(o: DiscOptions): THREE.Texture {
  const cv = canvas2d();
  if (!cv) return blank();
  const tex = finish(cv.c);
  drawDisc(tex, o);
  return tex;
}

/** Thin white ring (tinted via the sprite material colour). */
export function ringTexture(): THREE.Texture {
  const cv = canvas2d();
  if (!cv) return blank();
  const { g } = cv;
  g.beginPath();
  g.arc(SIZE / 2, SIZE / 2, SIZE / 2 - 7, 0, Math.PI * 2);
  g.lineWidth = 9;
  g.strokeStyle = '#ffffff';
  g.stroke();
  return finish(cv.c);
}

/** Death cross in team colour with a dark outline. */
export function deathTexture(color: string): THREE.Texture {
  const cv = canvas2d();
  if (!cv) return blank();
  const { g } = cv;
  const a = 30;
  const b = SIZE - 30;
  const cross = () => {
    g.beginPath();
    g.moveTo(a, a);
    g.lineTo(b, b);
    g.moveTo(b, a);
    g.lineTo(a, b);
  };
  g.lineCap = 'square';
  cross();
  g.lineWidth = 30;
  g.strokeStyle = 'rgba(5,7,12,0.9)';
  g.stroke();
  cross();
  g.lineWidth = 16;
  g.strokeStyle = color;
  g.stroke();
  return finish(cv.c);
}

/** Defuser: yellow diamond with a dark core. */
export function defuserTexture(): THREE.Texture {
  const cv = canvas2d();
  if (!cv) return blank();
  const { g } = cv;
  const r = SIZE / 2;
  const diamond = (s: number) => {
    g.beginPath();
    g.moveTo(r, r - s);
    g.lineTo(r + s, r);
    g.lineTo(r, r + s);
    g.lineTo(r - s, r);
    g.closePath();
  };
  diamond(60);
  g.fillStyle = 'rgba(5,7,12,0.9)';
  g.fill();
  diamond(50);
  g.fillStyle = '#FFC113';
  g.fill();
  diamond(22);
  g.fillStyle = '#0c0f16';
  g.fill();
  return finish(cv.c);
}

/** Drone: rounded body with two wheels, in team colour. */
export function droneTexture(color: string): THREE.Texture {
  const cv = canvas2d();
  if (!cv) return blank();
  const { g } = cv;
  const r = SIZE / 2;
  g.beginPath();
  g.arc(r, r, r - 6, 0, Math.PI * 2);
  g.fillStyle = 'rgba(5,7,12,0.85)';
  g.fill();
  g.fillStyle = color;
  g.fillRect(r - 42, r - 30, 18, 60);
  g.fillRect(r + 24, r - 30, 18, 60);
  g.fillRect(r - 24, r - 12, 48, 24);
  g.beginPath();
  g.arc(r, r, 10, 0, Math.PI * 2);
  g.fillStyle = '#ffffff';
  g.fill();
  return finish(cv.c);
}

/** Security camera: square housing with a lens, in team colour. */
export function cameraTexture(color: string): THREE.Texture {
  const cv = canvas2d();
  if (!cv) return blank();
  const { g } = cv;
  const r = SIZE / 2;
  g.fillStyle = 'rgba(5,7,12,0.85)';
  g.fillRect(12, 12, SIZE - 24, SIZE - 24);
  g.fillStyle = color;
  g.fillRect(22, 22, SIZE - 44, SIZE - 44);
  g.beginPath();
  g.arc(r, r, 18, 0, Math.PI * 2);
  g.fillStyle = '#0c0f16';
  g.fill();
  g.beginPath();
  g.arc(r, r, 8, 0, Math.PI * 2);
  g.fillStyle = '#ffffff';
  g.fill();
  return finish(cv.c);
}

/** Small round dot (projectiles). */
export function dotTexture(): THREE.Texture {
  const cv = canvas2d();
  if (!cv) return blank();
  const { g } = cv;
  g.beginPath();
  g.arc(SIZE / 2, SIZE / 2, SIZE / 2 - 10, 0, Math.PI * 2);
  g.fillStyle = 'rgba(5,7,12,0.9)';
  g.fill();
  g.beginPath();
  g.arc(SIZE / 2, SIZE / 2, SIZE / 2 - 30, 0, Math.PI * 2);
  g.fillStyle = '#ffffff';
  g.fill();
  return finish(cv.c);
}

/** Load an image URL (r6asset://) for an operator icon; resolves null on failure. */
export function loadImage(url: string): Promise<HTMLImageElement | null> {
  if (typeof Image === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}
