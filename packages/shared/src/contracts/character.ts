/**
 * FROZEN CharacterAsset format (written by @r6/forge `buildCharacter`, read by the renderer).
 * Directory: `<cacheDir>/characters/<heroName>/` with manifest.json + GLB files.
 *
 * GLBs are authored in the GAME MODEL FRAME: metres, Z up, +Y forward (not glTF's Y up).
 * The renderer applies `worldToThree` to the root. Skinned meshes use the standard glTF skin.
 */
import type { U64 } from './common';

export interface BoneInfo {
  /** CRC32 of the bone name (same hash family as replay IK targets, e.g. LeftFoot 0x58988870). */
  hash: number;
  name?: string; // Mixamo-style, e.g. "Hips", "LeftFoot"
  parent: number; // index into bones, -1 = root
  /** 16 floats, column-major (three.js Matrix4.elements order). */
  inverseBind: number[];
  /** Bind-pose world position (model frame). */
  bindPos?: [number, number, number];
}

export interface CharacterPart {
  url: string; // r6asset URL of a .glb
  bones?: number; // joint count
  triangles?: number;
  /** Additive (character LODs): the game's reduced meshes of this part, LOD 1…n. */
  lods?: CharacterPartLods;
}

/**
 * `<part>_lods.glb`: LOD 1…n of a skinned part's meshes (the levels the game's mesh resources carry after
 * LOD0). Same rig nodes and skin joints as the part's own GLB; each mesh node is `<lod0 node>_lod<k>` with
 * extras `{ r6lod: { level: k, node: <lod0 node> } }`. Its materials carry the LOD0 materials' names but no
 * textures: the renderer draws a level with the part's LOD0 materials. A mesh with fewer levels has no node
 * past its last one (its last level stands in).
 */
export interface CharacterPartLods {
  url: string;
  /** Triangles of the whole part at LOD 1…n (a mesh with fewer levels counts its last one). */
  triangles: number[];
}

export interface CharacterWeapon {
  slot: number; // operator slot (2 primary, 3 secondary, 12 melee…)
  itemUid: U64;
  name?: string;
  url: string; // r6asset URL of a .glb (rigid)
  lengthM?: number;
}

export interface CharacterAsset {
  format: 'r6-character';
  version: 1;
  heroName: U64;
  operatorKey?: string;
  name?: string;
  body?: CharacterPart;
  head?: CharacterPart;
  /** First-person arms/body (if found). */
  fpArms?: CharacterPart;
  weapons: CharacterWeapon[];
  skeleton: { bones: BoneInfo[] };
  sockets: { rightHand?: string; leftHand?: string; head?: string };
  heights?: { eye?: number; head?: number };
  builtAt: string;
}
