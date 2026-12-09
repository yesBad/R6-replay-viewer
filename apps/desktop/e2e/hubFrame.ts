/**
 * Registered hub-video frames (units 62 / 67 / 70) decoded in the page, full range.
 *
 * The hub videos (`<install>\videos\ui\*.webm`) are VP8 flagged full range, BT.601 (WebCodecs reports
 * `fullRange: true, matrix: bt470bg`; luma codes run from 2 to 246). Decoded as limited range, codes 16 … 235
 * are stretched to 0 … 255: the game frames then show about 1.5× their exposed log-contrast and dark regions
 * 1–2 EV too dark (docs/research/lighting.md § Contrast). This reads the decoder's raw planes (`VideoFrame.copyTo`)
 * and converts them with the full-range BT.601 matrix, so the frame does not depend on a tool's range default.
 */
import type { Page } from '@playwright/test';

/** Video and time of each registered frame (docs/units/62-interior-match.md, 67-reference-frames.md). */
export const HUB_VIDEOS: Record<string, { video: string; timeS: number }> = {
  'ch-garage': { video: 'y10s2_hub_core_playgo.webm', timeS: 5 },
  'kanal-control': { video: 'y10s4_hub_core_playgo.webm', timeS: 10 },
  'fortress-hammam': { video: 'y11s3_hub_core_playgo.webm', timeS: 10 },
  'calypso-court': { video: 'y11s2_hub_core_playgo.webm', timeS: 5 },
};

/** PNG bytes of the video frame at `timeS` (full-range BT.601 YCbCr → RGB, 8 bit), decoded in the page. */
export async function decodeHubFrame(page: Page, videoFile: string, timeS: number): Promise<Buffer> {
  const url = `file:///${videoFile.replaceAll('\\', '/')}`;
  const b64 = await page.evaluate(
    async ({ url, t }) => {
      const v = document.createElement('video');
      v.muted = true;
      v.preload = 'auto';
      v.src = url;
      await new Promise((res, rej) => {
        v.onloadeddata = res;
        v.onerror = () => rej(new Error(`video error ${v.error?.code}`));
      });
      v.currentTime = t;
      await new Promise((res) => {
        v.onseeked = res;
      });
      const vf = new VideoFrame(v);
      const fmt = vf.format;
      const buf = new Uint8Array(vf.allocationSize());
      const layout = await vf.copyTo(buf);
      vf.close();
      if (fmt !== 'I420' && fmt !== 'NV12') throw new Error(`unexpected frame format ${fmt}`);
      const nv12 = fmt === 'NV12';
      const [py, pu, pv] = layout;
      const cv = document.createElement('canvas');
      cv.width = v.videoWidth;
      cv.height = v.videoHeight;
      const ctx = cv.getContext('2d') as CanvasRenderingContext2D;
      const img = ctx.createImageData(cv.width, cv.height);
      for (let y = 0; y < cv.height; y++)
        for (let x = 0; x < cv.width; x++) {
          const c = (y >> 1) * pu.stride;
          const Y = buf[py.offset + y * py.stride + x];
          const U = (nv12 ? buf[pu.offset + c + (x >> 1) * 2] : buf[pu.offset + c + (x >> 1)]) - 128;
          const V =
            (nv12
              ? buf[pu.offset + c + (x >> 1) * 2 + 1]
              : buf[pv.offset + (y >> 1) * pv.stride + (x >> 1)]) - 128;
          const i = (y * cv.width + x) * 4;
          img.data[i] = Y + 1.402 * V;
          img.data[i + 1] = Y - 0.344136 * U - 0.714136 * V;
          img.data[i + 2] = Y + 1.772 * U;
          img.data[i + 3] = 255;
        }
      ctx.putImageData(img, 0, 0);
      return cv.toDataURL('image/png').split(',')[1];
    },
    { url, t: timeS },
  );
  return Buffer.from(b64, 'base64');
}
