/** PNG encode/write helpers (pngjs). */
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';

export function encodePng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, width * height * 4);
  return new Uint8Array(PNG.sync.write(png));
}

export function writePng(file: string, rgba: Uint8Array, width: number, height: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, encodePng(rgba, width, height));
}

export function decodePng(bytes: Uint8Array): { rgba: Uint8Array; width: number; height: number } {
  const p = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return {
    rgba: new Uint8Array(p.data.buffer, p.data.byteOffset, p.data.length),
    width: p.width,
    height: p.height,
  };
}
