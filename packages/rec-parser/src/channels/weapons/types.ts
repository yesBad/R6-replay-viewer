/**
 * Optional fields the weapons decoder adds to the shared replay contracts (interface augmentation;
 * additive only). Candidates for promotion into packages/shared/src/contracts/replay.ts.
 */
import type { U64 } from '@r6/shared';

/** Decoder diagnostics returned as `WeaponsResult.stats` (counts only, no names). */
export interface WeaponsStats {
  weapons: number;
  /** Gun rounds fired (sum of ShotEvent.count; primary + secondary slots). */
  shots: number;
  shotEvents: number;
  multiRoundEvents: number;
  reloads: number;
  switches: number;
  shotsByPlayer: number[];
  reloadsByPlayer: number[];
  /** Rounds by inventory slot ("2" primary, "3" secondary, "4"/"5" gadget, "0" unknown). */
  shotsBySlot: Record<string, number>;
  /** Ammo used from gadget slots (launchers, torch fuel …): tracked, but no shot / reload events. */
  gadgetRounds: number;
  unattributedShots: number;
  inconsistentSteps: number;
  /** Rounds gained without a reload (resupply / pickup). */
  resupplied: number;
  badRecords: number;
}

declare module '../../contracts' {
  interface WeaponsResult {
    stats?: WeaponsStats;
    /** Learned property-tree player entity → player index (PLAYER_ID), like MatchEventsResult's. */
    playerEntityToPlayer?: Record<string, number>;
  }
}

declare module '@r6/shared' {
  interface ShotEvent {
    /**
     * Estimated seconds between rounds when `count` > 1 (the weapon's burst cadence). `t` is the record
     * time of the LAST round; round k (0-based) was fired at about `t − (count − 1 − k) · interval`.
     */
    interval?: number;
    /** Inventory slot: 2 primary, 3 secondary, 4/5 gadget (launcher), 1 drone. */
    slot?: number;
    /** Item definition uid of the weapon (same value space as `KillEvent.weaponHash`). */
    weaponHash?: U64;
    /** Reserve rounds after the shot(s). */
    reserve?: number;
  }
  interface ReloadEvent {
    /** Time the old magazine was pulled out (tactical reloads), before `t`. */
    start?: number;
    /** Last shell inserted (shell-by-shell reloads merged into one event). */
    end?: number;
    /** Reserve after the reload. */
    reserve?: number;
    /** Rounds moved from reserve into the magazine. */
    rounds?: number;
    /** The magazine was not empty when the reload began. */
    tactical?: boolean;
    slot?: number;
    weaponHash?: U64;
    weaponName?: string;
  }
  interface WeaponSwitchEvent {
    /** Slot now in hand (2 primary, 3 secondary, 4/5 gadget, 1 drone). */
    slot?: number;
    fromSlot?: number;
    /** First item in hand this round (round start / attacker spawn); `from` is undefined. */
    initial?: boolean;
    /**
     * Start of the empty-hand span (held slot 0) this switch ends, i.e. when the previous item began to
     * holster; absent on direct switches and item re-creations.
     */
    holsterAt?: number;
  }
  interface WeaponTrack {
    /** Magazine capacity without the chambered round. */
    capacity?: number;
    /** Seconds per round inside bursts (auto-fire cadence), when measurable. */
    cadence?: number;
    /** Main ammo pool of the slot, or a secondary pool (some gadget launchers). */
    pool?: 'main' | 'alt';
    /** Property-tree slot object holding this weapon (stable across weapon re-creation). */
    slotEntity?: U64;
    /** Total shots fired from this weapon instance. */
    shots?: number;
  }
}
