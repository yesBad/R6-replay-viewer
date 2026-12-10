/**
 * Unit 107: Settings › Graphics › Reduced texture memory (`render.reducedTextures`). Map textures upload
 * without their largest mip level: each level is a quarter of the one above, so the map's texture memory
 * drops to about a quarter and the upload and BCn decode work with it. The cached MapScene is unchanged (no
 * rebuild); only what goes to the GPU is smaller. Small textures keep every level.
 */

/** Map textures this small (longest side, px) or smaller keep their top level. */
export const MIP_SKIP_MIN = 128;

/** Levels to skip for the settings (0 or 1). */
export function mapMipSkip(reducedTextures: boolean | undefined): number {
  return reducedTextures === true ? 1 : 0;
}

/**
 * Drop up to `levels` top mip levels, never below `minSize` px on the longest side and never the last level.
 * Returns `t` itself when nothing is dropped.
 */
export function skipTopMips<
  T extends { width: number; height: number; mips: { width: number; height: number }[] },
>(t: T, levels: number, minSize = MIP_SKIP_MIN): T {
  let k = 0;
  while (
    k < levels &&
    k < t.mips.length - 1 &&
    Math.max(t.mips[k].width, t.mips[k].height) > minSize &&
    Math.max(t.mips[k + 1].width, t.mips[k + 1].height) >= minSize / 2
  )
    k++;
  if (k === 0) return t;
  const mips = t.mips.slice(k);
  return { ...t, mips, width: mips[0].width, height: mips[0].height };
}
