/**
 * Menu sounds: plays the game's own `ui.click` / `ui.hover` / `ui.back` recipes from the SoundMap
 * (served by r6snd://) on a tiny dedicated WebAudio context, at master × ui-bus volume. Silent when the
 * SoundMap has no UI categories, WebAudio is unavailable (tests) or the ui bus is muted. The replay audio
 * engine (unit 29) is separate and unaffected.
 */
import type { SoundCategory, SoundLayer, SoundMap } from '@r6/shared';
import { invoke, on } from '../bridge';
import { getSettings } from '../data';

export type UiSound = 'click' | 'hover' | 'back';

const CATEGORY: Record<UiSound, SoundCategory> = { click: 'ui.click', hover: 'ui.hover', back: 'ui.back' };
const MIN_GAP_MS: Record<UiSound, number> = { click: 40, hover: 70, back: 40 };
/** How long a "no SoundMap / no UI sounds yet" answer is trusted before asking main again. */
const MISS_TTL_MS = 10_000;

let ctx: AudioContext | undefined;
let mapPromise: Promise<SoundMap | null> | undefined;
let mapMissAt = 0;
let statusHooked = false;
const buffers = new Map<string, Promise<AudioBuffer | null>>();
const last: Record<UiSound, number> = { click: 0, hover: 0, back: 0 };

function layerUrl(l: SoundLayer): string {
  return l.kind === 'vorbis' ? `r6snd://media/${l.mediaId}.ogg` : `r6snd://media/${l.mediaId}.wav`;
}

function hasUiSounds(map: SoundMap | null): boolean {
  return !!map && Object.values(CATEGORY).some((c) => map.categories[c]?.length);
}

/**
 * The SoundMap, cached while it has UI sounds. A missing / UI-less map (before the sound index exists)
 * is re-requested after MISS_TTL_MS, and any `assets:status` broadcast (e.g. the sound job finishing or
 * the cache being cleared) drops the cache.
 */
function soundMap(): Promise<SoundMap | null> {
  if (!statusHooked) {
    statusHooked = true;
    try {
      on('assets:status', () => {
        mapPromise = undefined;
        buffers.clear();
      });
    } catch {
      /* no bridge events (tests) */
    }
  }
  if (mapPromise && mapMissAt && performance.now() - mapMissAt > MISS_TTL_MS) mapPromise = undefined;
  if (!mapPromise) {
    mapMissAt = 0;
    mapPromise = invoke('assets:getSoundMap')
      .catch(() => null)
      .then((m) => {
        if (!hasUiSounds(m)) mapMissAt = performance.now();
        return m;
      });
  }
  return mapPromise;
}

function bufferFor(ac: AudioContext, url: string): Promise<AudioBuffer | null> {
  let p = buffers.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? r.arrayBuffer() : null))
      .then((ab) => (ab ? ac.decodeAudioData(ab) : null))
      .catch(() => null);
    buffers.set(url, p);
  }
  return p;
}

/** Linear gain for UI sounds from settings (0 = muted). */
export function uiGain(): number {
  const a = getSettings().audio;
  return Math.max(0, Math.min(1, a.master)) * Math.max(0, Math.min(1, a.buses.ui ?? 0));
}

async function play(kind: UiSound): Promise<void> {
  const gain = uiGain();
  if (gain <= 0) return;
  const map = await soundMap();
  const recipeId = map?.categories[CATEGORY[kind]]?.[0];
  const recipe = recipeId ? map?.recipes[recipeId] : undefined;
  const variants = recipe?.variants.filter((v) => v.length) ?? [];
  if (!variants.length) return;
  const layers = variants[Math.floor(Math.random() * variants.length)];
  ctx ??= new AudioContext({ latencyHint: 'interactive' });
  const ac = ctx;
  if (ac.state === 'suspended') await ac.resume().catch(() => undefined);
  // Load every layer first, then schedule them all against one base time so delays stay relative.
  const bufs = await Promise.all(layers.map((l) => bufferFor(ac, layerUrl(l))));
  const t0 = ac.currentTime + 0.005;
  layers.forEach((l, i) => {
    const buf = bufs[i];
    if (!buf) return;
    const src = ac.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = 2 ** ((l.pitchCents || 0) / 1200);
    const g = ac.createGain();
    g.gain.value = gain * 10 ** ((l.gainDb || 0) / 20);
    src.connect(g).connect(ac.destination);
    src.start(t0 + Math.max(0, l.delayMs || 0) / 1000);
  });
}

/** Fire-and-forget menu sound (rate-limited per kind). */
export function playUiSound(kind: UiSound): void {
  if (typeof AudioContext === 'undefined' || typeof fetch === 'undefined') return;
  const now = performance.now();
  if (now - last[kind] < MIN_GAP_MS[kind]) return;
  last[kind] = now;
  void play(kind).catch(() => undefined);
}
