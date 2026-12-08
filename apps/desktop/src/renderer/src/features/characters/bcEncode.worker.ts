/**
 * Memory unit: decodes an embedded GLB image (PNG / JPEG bytes) and encodes its BC1 / BC3 mip chain off
 * the main thread (bcEncode.ts). Request: { id, bytes, mime, srgb, maxEdge }; reply: { id, format, width,
 * height, levels } (level buffers transferred) or { id, error }.
 */
import { encodeMipChain } from './bcEncode';

interface Req {
  id: number;
  bytes: ArrayBuffer;
  mime: string;
  srgb: boolean;
  maxEdge: number;
}

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<Req>) => void) | null;
  postMessage(m: unknown, transfer?: Transferable[]): void;
};

ctx.onmessage = async (e) => {
  const { id, bytes, mime, srgb, maxEdge } = e.data;
  try {
    const bmp = await createImageBitmap(new Blob([bytes], { type: mime }), {
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
    const { width, height } = bmp;
    const canvas = new OffscreenCanvas(width, height);
    const g = canvas.getContext('2d', { willReadFrequently: true });
    if (!g) throw new Error('no 2d context');
    g.drawImage(bmp, 0, 0);
    bmp.close();
    const px = g.getImageData(0, 0, width, height).data;
    const r = encodeMipChain(new Uint8Array(px.buffer, px.byteOffset, px.byteLength), width, height, {
      srgb,
      maxEdge,
    });
    ctx.postMessage(
      { id, format: r.format, width, height, levels: r.levels },
      r.levels.map((l) => l.data.buffer as ArrayBuffer),
    );
  } catch (err) {
    ctx.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
  }
};
