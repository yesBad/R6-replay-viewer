/**
 * Weapon attachments (phase 4, unit 55). Additive contract.
 *
 * The replay loadout names one record per attachment part of each weapon (`Loadout.attachments`,
 * `{ slot, part, uid }`, rec-parser `channels/loadout`). @r6/forge `buildAttachment` resolves each uid to the
 * game's own model and writes `<cacheDir>/attachments/<uid>/manifest.json` (AttachmentAsset) + `model.glb`.
 *
 * Frames (game model frame: metres, Z up, +Y forward along the barrel, X right):
 * - role `weapon`: the GLB and every socket are in the WEAPON frame (origin = weapon root bone, the frame
 *   the character weapon GLBs use).
 * - other roles: the GLB and `nodes` / `aim` / reticles are in the MOUNT frame, the frame of the weapon
 *   socket named by `mount`. Draw it at `sockets[mount]` of the weapon asset.
 *
 * Glass and reticle primitives are flagged in the GLB material extras (three: `material.userData.r6`):
 * `{ optic: 'glass' }` (lens / window, colour = the game material's colour) and
 * `{ optic: 'reticle', reticle: <index into AttachmentAsset.reticles> }`.
 */
import { type AssetBuildOptions, cacheUrl, type JobState } from './assets';
import type { U64, Vec3 } from './common';
import type { Box3 } from './mapscene';

/** Replay attachment part hash (hex, `Loadout.attachments[].part`) → role. */
export type AttachmentRole =
  | 'weapon'
  | 'sight'
  | 'barrel'
  | 'grip'
  | 'underBarrel'
  | 'magazine'
  | 'charm'
  | 'skin'
  | 'unknown';

/** Part hashes of `Loadout.attachments` (constant across every corpus weapon, see attachments.md). */
export const ATTACHMENT_PARTS: Readonly<Record<string, AttachmentRole>> = {
  '02302D3D': 'weapon',
  '486B73A0': 'sight',
  '9DCD3281': 'barrel',
  '94C8A274': 'grip',
  '6490DD28': 'underBarrel',
  CEFA4DB2: 'magazine',
  '40FCADEE': 'charm',
  '33E7DDEF': 'skin',
};

/** Sight category record (`2AD039C6`) of a sight item. */
export type SightCategory = 'magnifying' | 'nonMagnifying' | 'iron';

/** Node of a model: position + rotation (quaternion x, y, z, w) in the asset's frame. */
export interface AttachmentNode {
  p: Vec3;
  q: [number, number, number, number];
}

/** A reticle of a sight: drawn collimated (at infinity) along the sight axis +Y. */
export interface AttachmentReticle {
  /** Reticle colour (linear RGB) from the game material (`color`), e.g. red (1, 0, 0) or green. */
  color: Vec3;
  /** Alpha cutoff of the game material (0 = blended edge pass, ~0.99 = hard core pass). */
  alphaCutoff: number;
  /** Reticle mask texture (PNG, alpha = mask) in the cache. */
  textureUrl?: string;
  /** Centre of the reticle quad (mount frame). */
  center: Vec3;
  /** Quad size along X and Z (metres). */
  size: [number, number];
  /** Texture coordinate of the quad corner at (min x, min z) and the uv change per metre along X and Z. */
  uv: { origin: [number, number]; du: [number, number]; dv: [number, number] };
}

/** Lens of a sight (planar glass group facing ±Y). */
export interface AttachmentLens {
  /** `front` faces +Y (objective / front window), `rear` faces −Y (eyepiece / rear window). */
  side: 'front' | 'rear';
  /** Centre (mount frame) and aperture along X and Z (metres). */
  center: Vec3;
  size: [number, number];
  /** Game material colour (linear RGB). */
  color: Vec3;
}

export interface AttachmentAsset {
  format: 'r6-attachment';
  version: 1;
  /** The loadout record uid (decimal). */
  uid: U64;
  role: AttachmentRole;
  /** Record kind (hex), e.g. "F547EDC2" for sights. */
  kind: string;
  /** Game name of the item when the record names it ("EosHolo", "SCOPE 2.5x B [PLACEHOLDER]", "Suppressor" …). */
  name?: string;
  /** `REMOVE` items and items without a model: nothing to draw (`model` absent). */
  none?: boolean;
  sight?: {
    category?: SightCategory;
    /** Magnification from the item name ("2.5x" → 2.5); 1 for non-magnifying sights. */
    magnification?: number;
    /** Aim point `CF87BB02` (on the reticle), mount frame. */
    aim?: Vec3;
    reticles: AttachmentReticle[];
    lenses: AttachmentLens[];
  };
  /** Socket hash (hex) of the weapon skeleton the model mounts on (other roles). */
  mount?: string;
  /** Named nodes of the attachment (hash hex → node), mount frame: muzzle `092BA12D`, laser `48189745` … */
  nodes?: Record<string, AttachmentNode>;
  /**
   * Where the attachment's own skeleton puts its mount in the weapon frame (long-gun iron sights are
   * authored in the weapon frame); used when the weapon skeleton lacks the mount socket.
   */
  mountInWeapon?: AttachmentNode;
  /** The weapon itself (role `weapon`). */
  weapon?: {
    /** Weapon item uid (`0x1C5C0E2D` record). */
    itemUid: U64;
    /** Weapon skeleton sockets (hash hex → node), weapon frame. */
    sockets: Record<string, AttachmentNode>;
    /** Iron-sight aim point of pistols (second weapon skeleton), weapon frame. */
    ironAim?: Vec3;
    /** Muzzle socket `A0DF02C8`, weapon frame. */
    muzzle?: Vec3;
  };
  model?: {
    url: string;
    triangles: number;
    /** Primitives (≈ draw calls). */
    primitives: number;
    bounds: Box3;
    /** Default skin applied to the ID material slots (skin record uid). */
    skin?: U64;
  };
  /**
   * Unit 85: the replay's equipped weapon skin, on builds keyed `<uid>-<skin>` (`attachmentSkinKey`). The
   * default-skin build (`<uid>` key) has none.
   */
  equippedSkin?: {
    /** Loadout skin record (`33E7DDEF` part, kind `00FF18A8`). */
    record: U64;
    /** Attachments: the weapon skin (`0D94BADC`) of this role's slot in the record. */
    weaponSkin?: U64;
    /** What was applied: the item's child skin record, or the weapon part's appearance (role `weapon`). */
    applied?: U64;
    /** Extra skin meshes of the weapon part drawn on the weapon (role `weapon`). */
    dressing?: number;
    /**
     * Why the default look stays: `record` (unreadable), `slot` (no weapon skin for the role), `child` (the
     * item has no child skin for it in the install), `part` (version-0 weapon part: its appearance is not in
     * the install).
     */
    missing?: 'record' | 'slot' | 'child' | 'part';
  };
  error?: string;
  builtAt: string;
}

/**
 * Unit 85: cache key of an attachment built with the replay's equipped skin (`Loadout.attachments` part
 * `33E7DDEF`): `<uid>-<skin record uid>`. A plain `<uid>` key is the item's default skin (unit 55).
 */
export function attachmentSkinKey(uid: U64, skin?: U64): string {
  return skin && /^\d{1,20}$/.test(skin) && /[1-9]/.test(skin) ? `${uid}-${skin}` : uid;
}

/** True for an attachment cache key: `<uid>` or `<uid>-<skin>` (decimal, no zero uid). */
export function isAttachmentKey(s: unknown): s is string {
  return typeof s === 'string' && /^\d{1,20}(-\d{1,20})?$/.test(s) && /[1-9]/.test(s.split('-')[0]);
}

export interface AttachmentRef {
  uid: U64;
  manifestUrl: string;
}

/** URL of an attachment file (`attachments/<uid>/<file>` in the asset cache). */
export function attachmentUrl(uid: U64, file = 'manifest.json'): string {
  return cacheUrl(`attachments/${uid}/${file}`);
}

declare module './ipc' {
  interface IpcInvokeMap {
    /** Resolves when attachment models for the given loadout uids are available (null = none). */
    'assets:ensureAttachments': {
      args: [U64[], AssetBuildOptions?];
      result: Record<U64, AttachmentRef | null>;
    };
  }
}

declare module './assets' {
  interface AssetStatus {
    /** Attachment model builds per loadout uid. */
    attachments?: Record<U64, JobState>;
  }
}
