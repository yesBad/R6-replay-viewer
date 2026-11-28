/**
 * Code version of each asset kind the extract jobs build. The asset service stamps it on every
 * build and treats a cached asset with another version as stale, so a decoder change reaches
 * existing caches even when the install did not change. Bump the owning constant, not this file.
 */
import type { JobKind } from '@r6/shared';
import { ATTACHMENT_BUILD_VERSION } from './attachment/build';
import { CHARACTER_BUILD_VERSION, FP_ANIM_VERSION } from './character';
import { OPERATOR_CACHE_VERSION } from './extract';
import { GADGET_BUILD_VERSION } from './gadget/build';
import { MAPSCENE_BUILD_VERSION } from './mapscene/cache';
import { MAP_MATERIAL_VERSION } from './mapscene/materials';
import { FORGE_SOURCE_VERSION } from './mapscene/source';
import { MEDIA_INDEX_REVISION } from './sound/media';
import { SOUNDMAP_BUILD_VERSION } from './sound/soundmap';

/**
 * Version of the UI job's own output: curated icons and map art (`catalog/known-icons.json`) and GUI
 * decoding. 2: map art for clubhouse/oregon/close_quarter, house/yacht corrected, core strip decode.
 */
export const UI_BUILD_VERSION = 2;

/** `undefined` for kinds that track their own format (the forge index header). */
export function assetCodeVersion(kind: JobKind): string | undefined {
  switch (kind) {
    case 'ui':
      return `ui${UI_BUILD_VERSION}.op${OPERATOR_CACHE_VERSION}`;
    case 'mapScene':
      return `ms${MAPSCENE_BUILD_VERSION}.mm${MAP_MATERIAL_VERSION}.${FORGE_SOURCE_VERSION}`;
    case 'characters':
      // unit 54: fpanim.json has its own version; a change re-runs the (otherwise cached) character builds
      return `ch${CHARACTER_BUILD_VERSION}.fp${FP_ANIM_VERSION}`;
    case 'gadgets':
      return `gd${GADGET_BUILD_VERSION}`;
    case 'attachments':
      return `at${ATTACHMENT_BUILD_VERSION}`;
    case 'sound':
      return `media${MEDIA_INDEX_REVISION}.sm${SOUNDMAP_BUILD_VERSION}`;
    default:
      return undefined;
  }
}
