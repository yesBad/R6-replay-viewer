/**
 * Materials & textures: Material 0x505A2021 → TextureMapSpec 0x87CE3D94 (role) → TextureMap 0x07CA0C90
 * (5 tier uids) → CompiledTextureMapData (BCn). OWNER: unit 11.
 * SCAFFOLD STUB.
 */
import type { MaterialDef, TextureData } from '../contracts';
import type { Forge } from '../core/forge';

export async function readMaterial(_forge: Forge, uid: bigint): Promise<MaterialDef | undefined> {
  void uid;
  return undefined;
}

/** Resolve a TextureMap uid to the best tier ≤ `tierCap` and return its raw payload + mips. */
export async function readTextureMap(
  _forge: Forge,
  uid: bigint,
  tierCap: number,
): Promise<TextureData | undefined> {
  void uid;
  void tierCap;
  return undefined;
}
