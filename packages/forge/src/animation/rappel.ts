/**
 * Rappel clips for the animation library (unit 127; docs/research/animation.md "Rappel").
 *
 * The third-person rappel graph is the state machine 0x2BA06426E7 (datapc64.forge, 343 clip refs; variables
 * `IsRappel_V2`, `PawnRappel_State`, `PawnRappel_Stance`, `PawnRappel_FastDescent`, …). Its navigation states
 * name their clips (`Seated_Move_Up_Slow`, `RappelSeated_MoveRight`, `RappelAussie_Idle`, …), so the table
 * below was read off `anim graph 0x2BA06426E7` (post-order state groups); the build checks every clip still
 * decodes and counts how many the machine still references.
 *
 * The clips are authored in the PAWN frame on the rope, which the replay's body quaternion carries: +Y along
 * the wall (up when seated, down for the Aussie / head-down stance), +Z out of the wall, the feet on the wall
 * at z ≈ 0 and the Hips ≈ 0.8 m out. The entry, detach, breach and stance-change clips are left out: the
 * replay turns the pawn frame in ≈ 0.15 s (entry / detach) and ≈ 0.35 s (stance change), so their 1–4 s
 * root-frame timing can't be matched; the renderer blends the base poses instead.
 */
import type { AnimRappelRole, AnimRappelStance } from '@r6/shared';

export const RAPPEL_MACHINE = 0x2ba06426e7n;

export interface RappelEntry {
  uid: bigint;
  stance: AnimRappelStance;
  role: AnimRappelRole;
  /** The machine state the clip plays in. */
  state: string;
}

const R = (uid: bigint, stance: AnimRappelStance, role: AnimRappelRole, state: string): RappelEntry => ({
  uid,
  stance,
  role,
  state,
});

/** The rappel navigation clips (durations from `anim graph`). */
export const RAPPEL_TABLE: readonly RappelEntry[] = [
  R(0x243ca768fen, 'seated', 'idle', 'RappelSeated_BasePose'), // 2.33 s
  R(0x243ca768cdn, 'seated', 'upSlow', 'Seated_Move_Up_Slow'), // 2.67 s
  R(0x243ca768c6n, 'seated', 'upFast', 'Seated_Move_Up_Fast'), // 1.00 s
  R(0x243ca768e9n, 'seated', 'downSlow', 'Seated_Move_Down_Slow'), // 2.17 s
  R(0x243ca768e2n, 'seated', 'downFast', 'Seated_Move_Down_Fast'), // 1.00 s
  R(0x243ca768d4n, 'seated', 'right', 'RappelSeated_MoveRight'), // 0.97 s
  R(0x243ca768dbn, 'seated', 'left', 'RappelSeated_MoveLeft'), // 1.00 s
  R(0x2ba0659bbcn, 'seated', 'fastDescent', 'Fast_Descent'), // 1.33 s
  R(0x243ca7693dn, 'aussie', 'idle', 'RappelAussie_Idle'), // 2.33 s
  R(0x243ca76913n, 'aussie', 'upFast', 'Aussie_Move_Up1'), // 1.00 s
  R(0x243ca7692fn, 'aussie', 'downFast', 'Aussie_Move_Down'), // 1.00 s
  R(0x243ca7691an, 'aussie', 'right', 'Aussie_Move_Right'), // 0.90 s
  R(0x243ca76921n, 'aussie', 'left', 'Aussie_Move_Left'), // 0.73 s
  R(0x2ba0659bc5n, 'aussie', 'fastDescent', 'Fast_Descent'), // 0.67 s
];
