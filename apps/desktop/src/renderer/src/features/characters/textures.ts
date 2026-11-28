/**
 * Procedural canvas textures (muzzle flash star, soft dot, name tags). Canvas-less environments (unit
 * tests) get a 1×1 white DataTexture.
 */
import * as THREE from 'three';

function canvas(w: number, h: number): { c: HTMLCanvasElement; g: CanvasRenderingContext2D } | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  let g: CanvasRenderingContext2D | null = null;
  try {
    g = c.getContext('2d');
  } catch {
    g = null;
  }
  return g ? { c, g } : null;
}

function white(): THREE.Texture {
  const t = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  t.needsUpdate = true;
  return t;
}

let flash: THREE.Texture | null = null;
let dot: THREE.Texture | null = null;

/** Muzzle flash: hot core + 6 tapered spikes, additive. */
export function flashTexture(): THREE.Texture {
  if (flash) return flash;
  const cv = canvas(128, 128);
  if (!cv) {
    flash = white();
    return flash;
  }
  const { c, g } = cv;
  g.translate(64, 64);
  g.globalCompositeOperation = 'lighter';
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + (i % 2 ? 0.2 : 0);
    const len = i % 2 ? 44 : 62;
    const grad = g.createLinearGradient(0, 0, Math.cos(a) * len, Math.sin(a) * len);
    grad.addColorStop(0, 'rgba(255,240,200,0.95)');
    grad.addColorStop(0.5, 'rgba(255,170,60,0.55)');
    grad.addColorStop(1, 'rgba(255,90,20,0)');
    g.fillStyle = grad;
    g.beginPath();
    const w = i % 2 ? 0.16 : 0.11;
    g.moveTo(Math.cos(a - w) * 8, Math.sin(a - w) * 8);
    g.lineTo(Math.cos(a) * len, Math.sin(a) * len);
    g.lineTo(Math.cos(a + w) * 8, Math.sin(a + w) * 8);
    g.closePath();
    g.fill();
  }
  const core = g.createRadialGradient(0, 0, 0, 0, 0, 34);
  core.addColorStop(0, 'rgba(255,255,240,1)');
  core.addColorStop(0.35, 'rgba(255,215,120,0.9)');
  core.addColorStop(0.7, 'rgba(255,140,40,0.35)');
  core.addColorStop(1, 'rgba(255,100,20,0)');
  g.fillStyle = core;
  g.beginPath();
  g.arc(0, 0, 34, 0, Math.PI * 2);
  g.fill();
  flash = new THREE.CanvasTexture(c);
  flash.colorSpace = THREE.SRGBColorSpace;
  return flash;
}

/** Soft round dot with a bright rim (aim hit point). */
export function dotTexture(): THREE.Texture {
  if (dot) return dot;
  const cv = canvas(64, 64);
  if (!cv) {
    dot = white();
    return dot;
  }
  const { c, g } = cv;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 30);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.45, 'rgba(255,255,255,0.95)');
  grad.addColorStop(0.6, 'rgba(255,255,255,0.35)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.beginPath();
  g.arc(32, 32, 30, 0, Math.PI * 2);
  g.fill();
  dot = new THREE.CanvasTexture(c);
  dot.colorSpace = THREE.SRGBColorSpace;
  return dot;
}

export const TAG_W = 512;
export const TAG_H = 112;
const FONT = '"ScoutCond", "Barlow Condensed", "Roboto Condensed", sans-serif';

export interface TagContent {
  name: string;
  operator?: string;
  color: string;
  state: 'alive' | 'dbno' | 'dead';
}

/** Draw a name tag (team bar, name, operator line) into a canvas texture; null without canvas. */
export function drawTag(tex: THREE.CanvasTexture | null, t: TagContent): THREE.CanvasTexture | null {
  const c = (tex?.image as HTMLCanvasElement | undefined) ?? canvas(TAG_W, TAG_H)?.c;
  const g = c?.getContext('2d');
  if (!c || !g) return null;
  g.clearRect(0, 0, TAG_W, TAG_H);
  const name = t.name.toUpperCase();
  g.font = `700 50px ${FONT}`;
  const nameW = Math.min(TAG_W - 40, g.measureText(name).width);
  const x0 = (TAG_W - nameW) / 2;
  // backing plate
  g.fillStyle = 'rgba(12,15,22,0.62)';
  g.fillRect(x0 - 14, 8, nameW + 28, 58);
  g.fillStyle = t.state === 'dbno' ? '#FF3D2C' : t.color;
  g.fillRect(x0 - 14, 62, nameW + 28, 5);
  g.fillStyle = t.state === 'dead' ? 'rgba(176,186,198,0.6)' : '#FFFFFF';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(name, TAG_W / 2, 38, TAG_W - 40);
  const sub = t.state === 'dbno' ? 'DOWN' : t.operator?.toUpperCase();
  if (sub) {
    g.font = `600 30px ${FONT}`;
    g.lineWidth = 5;
    g.strokeStyle = 'rgba(12,15,22,0.85)';
    g.strokeText(sub, TAG_W / 2, 90, TAG_W - 40);
    g.fillStyle = t.state === 'dbno' ? '#FF3D2C' : '#B0BAC6';
    g.fillText(sub, TAG_W / 2, 90, TAG_W - 40);
  }
  const out = tex ?? new THREE.CanvasTexture(c);
  out.colorSpace = THREE.SRGBColorSpace;
  out.needsUpdate = true;
  return out;
}

export function disposeSharedTextures(): void {
  flash?.dispose();
  dot?.dispose();
  flash = null;
  dot = null;
}
